import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Core } from "../../../packages/core/dist/index.js";
import { createUlid, openDatabase } from "../../../packages/db/dist/index.js";
import { ExternalCoreAdapter } from "../dist/core.js";
import { createOwlHttpServer } from "../dist/http.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

const envelope = (payload, suffix, expected_version = 0) => ({
  request_id: createUlid(), idempotency_key: `child-http:${suffix}:${createUlid()}`, expected_version, payload,
});

async function waitFor(read, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return null;
}

test("an adapter-wrapped Core dispatches through HTTP from its public Worker run once per key, denies other tokens, and lists records by Task", { skip: process.platform === "win32" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "owl-child-run-http-core-"));
  const bin = join(root, "bin");
  const records = join(root, "records");
  const guards = join(root, "guards");
  await Promise.all([mkdir(bin), mkdir(records), mkdir(guards)]);
  const fakeCli = [
    "#!/usr/bin/env node",
    "const { writeFileSync } = require('node:fs');",
    "const { join } = require('node:path');",
    "let prompt = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (chunk) => { prompt += chunk; });",
    "process.stdin.on('end', () => setTimeout(() => {",
    "  const provider = process.argv[1].endsWith('/codex') ? 'codex' : 'claude';",
    "  const report = '```owl-child-report\\n' + JSON.stringify({ result: 'succeeded', summary: provider + ' completed', changed_files: ['src/' + provider + '.ts'], checks: [], remaining_issues: [] }) + '\\n```';",
    "  writeFileSync(join(process.env.OWL_TEST_RECORD_DIR, process.env.OWL_AGENT_RUN_ID + '.json'), JSON.stringify({ provider, prompt }));",
    "  if (provider === 'codex') process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: report } }) + '\\n');",
    "  else process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: report }) + '\\n');",
    "}, Number(process.env.OWL_TEST_DELAY_MS || 0)));",
  ].join("\n");
  const claude = join(bin, "claude");
  const codex = join(bin, "codex");
  await Promise.all([writeFile(claude, fakeCli), writeFile(codex, fakeCli)]);
  await Promise.all([chmod(claude, 0o755), chmod(codex, 0o755)]);

  const db = openDatabase(join(root, "owl.db"));
  db.migrate(join(repoRoot, "packages/db/migrations"));
  let activeWorkerId = null;
  let base = null;
  let releaseWorker;
  const workerGate = new Promise((resolve) => { releaseWorker = resolve; });
  let observeWorker;
  const workerObserved = new Promise((resolve) => { observeWorker = resolve; });
  const call = (path, payload, key, token = "http-worker-token") => fetch(`${base}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ request_id: key, idempotency_key: key, expected_version: 0, payload }),
  });
  const agentRunner = {
    runManagerPlan: async () => { throw new Error("Small Work must start its Worker directly."); },
    runWorker: async (request) => {
      activeWorkerId = request.invocation_id;
      const rejected = await call("/agent/child-runs", {
        title: "Disallowed child", instruction: "Must be rejected", write_paths: ["src/no.ts"], provider: "codex", model: "gpt-5.6-luna",
      }, "model-denied");
      const rejectedBody = await rejected.json();
      const dispatched = await call("/agent/child-runs", {
        title: "HTTP child", instruction: "Run through the fake provider", write_paths: ["src/http-child.ts"],
      }, "dispatch-child");
      const dispatchedBody = await dispatched.json();
      const child = dispatchedBody.data;
      const retried = await (await call("/agent/child-runs", {
        title: "HTTP child", instruction: "Run through the fake provider", write_paths: ["src/http-child.ts"],
      }, "dispatch-child")).json();
      const denied = [];
      for (const token of ["http-owner-token", "invalid-token", "http-executor-token"]) {
        const response = await call("/agent/child-runs", {
          title: "Denied child", instruction: "Must be rejected", write_paths: ["src/no.ts"],
        }, `denied-${token}`, token);
        denied.push([response.status, (await response.json()).error?.code]);
      }
      const waited = await call("/agent/child-runs/wait", {
        child_ids: [child.child_id], return_when: "any", timeout_seconds: 1,
      }, "wait-child");
      const waitedBody = await waited.json();
      observeWorker({
        agentRunId: request.invocation_id,
        taskId: request.task_id,
        rejectedStatus: rejected.status,
        rejected: rejectedBody,
        dispatchedStatus: dispatched.status,
        child,
        retriedChildId: retried.data?.child_id,
        denied,
        waitedStatus: waited.status,
        waited: waitedBody.data,
      });
      await workerGate;
      return {
        outcome: "success", report_valid: true,
        report: {
          kind: "report", schema_version: "1.0.0", invocation_id: request.invocation_id,
          result: "success", work_done: "Dispatched and waited for a child.", changes: [],
          verification: { passed: true, method: "Observed the child run through HTTP." },
          remaining_issues: [], next_action: "none", needs_replanning: false, question_for_manager: null,
        },
      };
    },
    runReviewer: async () => { throw new Error("Reviewer should not run."); },
    runAdvisor: async () => ({ reply: "" }),
  };
  const core = new Core({
    db, agentRunner, version: "child-run-http-test", owlRoot: root,
    dispatcher: { tick_interval_ms: 10 },
    executorRuntime: () => ({
      owlRoot: repoRoot,
      env: {
        PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: root,
        OWL_TEST_RECORD_DIR: records, OWL_TEST_DELAY_MS: "5000",
      },
      executables: { claude, codex },
      guardToken: ({ agent_run_id }) => ({ file: join(guards, agent_run_id), release() {} }),
    }),
  });
  const adapter = new ExternalCoreAdapter(core, db, root, join(root, "data"));
  const previousToken = process.env.OWL_API_TOKEN;
  process.env.OWL_API_TOKEN = "http-owner-token";
  const http = createOwlHttpServer({
    core: adapter, webOut: root, bind: "127.0.0.1", port: 0,
    contract: { contract_version: "1.0.0" }, owlRoot: root,
    guardTokens: {
      verify: (token) => {
        if (token === "http-executor-token") return { agent_run_id: createUlid(), role: "executor" };
        return token === "http-worker-token" && activeWorkerId ? { agent_run_id: activeWorkerId, role: "worker" } : null;
      },
    },
  });
  t.after(async () => {
    releaseWorker();
    await http.close().catch(() => {});
    if (previousToken === undefined) delete process.env.OWL_API_TOKEN;
    else process.env.OWL_API_TOKEN = previousToken;
    await core.stop({ force: true, timeoutMs: 1000 }).catch(() => {});
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  try {
    await http.listen();
  } catch (error) {
    if (error?.code === "EPERM" || error?.code === "EACCES") { t.skip("listen not permitted"); return; }
    throw error;
  }
  base = `http://127.0.0.1:${http.server.address().port}/api/v1`;

  await core.start();
  const created = await core.createWork(envelope({
    title: "HTTP child run", summary: "Exercise the child run API.", size: "small", project_id: null,
  }, "create-work"));
  await core.startWork(created.data.work_id, envelope({ mode: "small" }, "start-work", created.version));
  const observed = await waitFor(() => workerObserved);
  assert.ok(observed, "Worker did not dispatch and wait for its child");
  assert.equal(observed.rejectedStatus, 400);
  assert.equal(observed.rejected.error.code, "validation_error");
  assert.equal(observed.dispatchedStatus, 200);
  assert.equal(observed.child.status === "queued" || observed.child.status === "running", true);
  assert.ok(observed.child.child_id);
  assert.equal(observed.retriedChildId, observed.child.child_id, "the same idempotency key returns the same child");
  assert.deepEqual(observed.denied, [[403, "agent_scope_denied"], [403, "agent_scope_denied"], [409, "parent_not_active"]]);
  assert.equal(observed.child.provider, "codex");
  assert.equal(observed.child.model, "gpt-5.6-luna");
  assert.equal(observed.child.effort, "medium");
  assert.equal(observed.waitedStatus, 200);
  assert.equal(observed.waited.done, false);
  assert.equal(observed.waited.children[0].status, "running");

  const recordsResponse = await fetch(`${base}/child-runs?task_id=${observed.taskId}`, { headers: { authorization: "Bearer http-owner-token" } });
  assert.equal(recordsResponse.status, 200);
  const recordsBody = await recordsResponse.json();
  assert.equal(recordsBody.data.length, 1);
  assert.equal(recordsBody.data[0].id, observed.child.child_id);
  assert.equal(recordsBody.data[0].parent_agent_run_id, observed.agentRunId);
  assert.equal(recordsBody.data[0].provider, "codex");
  assert.equal(recordsBody.data[0].task_id, observed.taskId);
  const childAgent = db.get("SELECT provider, parent_agent_id FROM agent_runs WHERE child_run_id = ?", observed.child.child_id);
  assert.deepEqual(childAgent, { provider: "codex", parent_agent_id: observed.agentRunId });
  const recordFile = await waitFor(async () => {
    const run = db.get("SELECT id FROM agent_runs WHERE child_run_id = ?", observed.child.child_id);
    if (!run) return null;
    return readFile(join(records, `${run.id}.json`), "utf8").catch(() => null);
  });
  assert.equal(JSON.parse(recordFile).provider, "codex");
});
