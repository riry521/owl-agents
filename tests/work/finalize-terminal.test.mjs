import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { createUlid } from "../../packages/db/dist/index.js";
import { createAgentRunner } from "../../packages/agent-runtime/dist/index.js";
import { command as commandEnvelope, createTestCore } from "../helpers/core.mjs";
import { withNecessity } from "../helpers/necessity.mjs";
import { waitFor } from "../helpers/wait.mjs";

// One terminal-Task predicate (a superseded Task counts as terminal)
// and a hardened final-check path (task_id on reports, bounded retry, a
// final_manager_failed Decision that reruns the check instead of replanning).

/** The runner needs the db and root that createTestCore creates, so the Core gets an empty runner object that is filled in right after. */
async function openCore(t, agentRunnerFor, dispatcher = {}) {
  const agentRunner = {};
  const { root, db, core } = await createTestCore(t, { agentRunner, dispatcher: { tick_interval_ms: 25, manager_retry_delay_ms: 1, ...dispatcher } }, { prefix: "owl-finalize-" });
  Object.assign(agentRunner, withNecessity(agentRunnerFor({ db, root })));
  return { db, core, root };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const FINAL_REVIEW_MARKER = "performing the final review";

/** A real agent runner whose provider answers each prompt with `handler(prompt)`. */
function providerRunner(handler, prompts, extra = {}) {
  return createAgentRunner({
    adapter: "claude-cli/v1",
    ...extra,
    provider: {
      execute: async (request) => {
        const prompt = String(request.prompt ?? request.input ?? JSON.stringify(request));
        prompts.push(prompt);
        const out = await handler(prompt, request);
        return {
          adapter: request.adapter,
          stdout: typeof out === "string" ? out : JSON.stringify(out),
          stderr: "",
          exit_code: 0,
          signal: null,
          format: "plain-text",
        };
      },
    },
  });
}

function insertTask(tx, workId, { id, status, managerTaskId, title }) {
  const now = new Date().toISOString();
  tx.run(
    `INSERT INTO tasks
       (id, work_id, title, type, status, priority, context, acceptance,
        state_version, failure_count, same_error_count, review_round, worker_generation,
        created_at, updated_at, retry_no, manager_task_id)
     VALUES (?, ?, ?, 'code', ?, 'normal', '', 'Done.', 0, 0, 0, 0, 0, ?, ?, 0, ?)`,
    id, workId, title, status, now, now, managerTaskId,
  );
}

function insertReport(tx, workId, taskId, payload = { kind: "report", result: "success", work_done: `did ${taskId}` }) {
  const now = new Date().toISOString();
  const run = createUlid();
  tx.run(
    `INSERT INTO agent_runs (id, work_id, task_id, role, provider, model, status, created_at, updated_at)
     VALUES (?, ?, ?, 'worker', 'anthropic', 'm', 'completed', ?, ?)`,
    run, workId, taskId, now, now,
  );
  tx.run(
    `INSERT INTO reports (id, agent_run_id, schema_version, result, payload_json, raw_response_sha256, raw_response_bytes, created_at)
     VALUES (?, ?, '1', 'success', ?, ?, 0, ?)`,
    createUlid(), run, JSON.stringify(payload), "0".repeat(64), now,
  );
}

/** A running Work whose Tasks are already terminal, driven only by the final check. */
async function seedFinishedWork(core, db, tasks) {
  const created = await core.createWork(commandEnvelope({ title: "W", summary: "x", size: "normal", project_id: null }, "create"));
  const workId = created.data.work_id;
  await db.createWriteLane().transact((tx) => {
    for (const task of tasks) {
      insertTask(tx, workId, task);
      if (task.withReport) insertReport(tx, workId, task.id);
    }
    tx.run("UPDATE works SET state = 'running' WHERE id = ?", workId);
    return null;
  });
  return workId;
}

function workerReport(invocationId) {
  return {
    kind: "report",
    schema_version: "1.1.0",
    invocation_id: invocationId,
    result: "success",
    work_done: "Done.",
    changes: [],
    verification: { status: "passed", acceptance: [{ criterion_id: "AC1", criterion: "c", status: "passed", evidence: "ok" }], checks: [], method: "Checked.", integration_check: null },
    remaining_issues: [],
    next_action: "none",
    needs_replanning: false,
    question_for_manager: null,
  };
}

const completeVerdict = { verdict: { verdict: "complete", summary: "done", missing: [], lessons: [] } };

test("a Work with a superseded (cancelled) Task completes on a complete final verdict", async (t) => {
  let finalizeCalls = 0;
  let replanCalls = 0;
  const { db, core } = await openCore(t, ({ db }) => ({
    runManagerPlan: async (request) => {
      if (request.mode === "finalize") {
        finalizeCalls += 1;
        return {
          outcome: "success",
          report_valid: true,
          report: { tasks: request.tasks ?? [], event: null, verdict: completeVerdict.verdict },
        };
      }
      if (request.mode === "replan") {
        replanCalls += 1;
        return {
          outcome: "success",
          report_valid: true,
          report: { event: "task.replanned", tasks: [{ id: "T9", title: "Replacement", type: "research", acceptance: "Done.", depends_on: [], required_sections: [], required_tests: [], replaces: ["T1"], review: false }] },
        };
      }
      return {
        outcome: "success",
        report_valid: true,
        report: { event: "work.planned", tasks: [{ id: "T1", title: "Original", type: "research", acceptance: "Done.", depends_on: [], required_sections: [], required_tests: [], replaces: [], review: false }] },
      };
    },
    runWorker: async (request) => {
      const row = db.get("SELECT manager_task_id FROM tasks WHERE id = ?", request.task_id ?? request.context?.task_id ?? request.task?.id);
      if (row?.manager_task_id === "T1") {
        return { outcome: "failed", failure_class: "deterministic", error_key: "same_err", retry_allowed: true, message: "broken" };
      }
      return { outcome: "success", report_valid: true, report: workerReport(request.invocation_id) };
    },
    runReviewer: async () => ({ outcome: "failed" }),
    runAdvisor: async () => ({ reply: "" }),
  }));
  await core.start();
  const created = await core.createWork(commandEnvelope({ title: "Supersede", summary: "x", size: "normal", project_id: null }, "create"));
  const workId = created.data.work_id;
  await core.startWork(workId, commandEnvelope({ mode: "normal" }, "start", created.version));

  const state = await waitFor(() => db.get("SELECT state FROM works WHERE id = ?", workId).state === "completed" && "completed", { timeoutMs: 8_000 });
  assert.equal(state, "completed", `Work state: ${db.get("SELECT state FROM works WHERE id = ?", workId).state}`);
  const tasks = db.all("SELECT manager_task_id, status FROM tasks WHERE work_id = ? ORDER BY manager_task_id", workId);
  assert.deepEqual(tasks, [
    { manager_task_id: "T1", status: "cancelled" },
    { manager_task_id: "T9", status: "completed" },
  ]);
  assert.equal(replanCalls, 1);
  // The driver stops after completion: no final check loop.
  await sleep(300);
  assert.equal(finalizeCalls, 1);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM decisions WHERE work_id = ? AND status = 'open'", workId).n, 0);
});

test("a malformed final answer is retried once, then opens a final_manager_failed Decision; answering retry reruns the final check without a replan", async (t) => {
  const prompts = [];
  let finalCalls = 0;
  const { db, core, root } = await openCore(t, ({ root }) => providerRunner(
    (prompt) => {
      if (!prompt.includes(FINAL_REVIEW_MARKER)) return { tasks: [] };
      finalCalls += 1;
      return finalCalls <= 2 ? "Sorry, rate limited" : completeVerdict;
    },
    prompts,
    { outputLogDir: join(root, "agent-output") },
  ));
  const done = createUlid();
  const workId = await seedFinishedWork(core, db, [
    { id: done, status: "completed", managerTaskId: "T1", title: "done", withReport: true },
  ]);
  await core.start();
  await core.tick(workId);

  // Attempt 1 and its single retry both broke the contract.
  assert.equal(finalCalls, 2);
  const work = db.get("SELECT state FROM works WHERE id = ?", workId);
  assert.equal(work.state, "judgement_waiting");
  const alert = db.get(
    "SELECT payload_json FROM events WHERE work_id = ? AND type = 'system.alert' ORDER BY sequence DESC LIMIT 1",
    workId,
  );
  assert.equal(JSON.parse(alert.payload_json).kind, "final_manager_failed");
  const decision = db.get("SELECT id, question, reason, options_json, recommended FROM decisions WHERE work_id = ? AND status = 'open'", workId);
  assert.ok(decision, "an open Decision");
  assert.equal(decision.question, "最終チェックに失敗しました。もう一度実行しますか？");
  assert.equal(decision.reason.includes("未完了と判定"), false, "the reason must not claim an incomplete verdict");
  assert.deepEqual(JSON.parse(decision.options_json).map((option) => option.key), ["retry", "cancel"]);
  assert.equal(decision.recommended, "retry");
  // The role-shaped runner path keeps the broken answers for the operator.
  const logs = await readdir(join(root, "agent-output"));
  assert.equal(logs.length, 2);
  assert.match(await readFile(join(root, "agent-output", logs[0]), "utf8"), /role: manager/);

  await core.answerDecision(decision.id, commandEnvelope({ answer: "最終チェックをやり直す", option_key: "retry", source_message_id: null }, "answer"));
  const completed = await waitFor(() => db.get("SELECT state FROM works WHERE id = ?", workId).state === "completed", { timeoutMs: 5_000 });
  assert.ok(completed, `Work state: ${db.get("SELECT state FROM works WHERE id = ?", workId).state}`);
  assert.equal(finalCalls, 3);
  assert.equal(prompts.some((prompt) => prompt.includes("This is a REPLAN")), false, "no Manager replan");
  assert.equal(prompts.some((prompt) => prompt.includes("final review judged the Work incomplete")), false);
});

async function seedAndTick(core, db, limit) {
  const workId = await seedFinishedWork(core, db, [
    { id: createUlid(), status: "completed", managerTaskId: "T1", title: "done", withReport: true },
  ]);
  await db.createWriteLane().transact((tx) => {
    tx.run(
      "INSERT INTO settings (key, owner_id, schema_version, value_json, updated_at) VALUES ('final_auto_continue_limit', 'owner:default', '1.0.0', ?, ?)",
      JSON.stringify(limit),
      new Date().toISOString(),
    );
    return null;
  });
  await core.start();
  await core.tick(workId);
  return workId;
}

test("an incomplete final verdict with fixes creates an extra Task and keeps the Work running", async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const replans = [];
  const workerTasks = [];
  const { db, core } = await openCore(t, ({ db }) => ({
    runManagerPlan: async (request) => {
      if (request.mode === "replan") {
        replans.push(JSON.stringify(request));
        return { outcome: "success", report_valid: true, report: { event: "task.replanned", tasks: [{ id: "T9", title: "Write docs", type: "research", acceptance: "Done.", depends_on: [], required_sections: [], required_tests: [], replaces: [], review: false }] } };
      }
      if (request.mode !== "finalize") return { outcome: "failed", message: "unexpected" };
      return { outcome: "success", report_valid: true, report: { tasks: request.tasks ?? [], event: null, verdict: { verdict: "incomplete", summary: "Docs missing.", missing: [{ item: "docs", reason: "not written", fix: "write them" }], lessons: [] } } };
    },
    runWorker: async (request) => {
      workerTasks.push(db.get("SELECT manager_task_id FROM tasks WHERE id = ?", request.task_id ?? request.context?.task_id ?? request.task?.id)?.manager_task_id);
      await gate;
      return { outcome: "failed" };
    },
    runReviewer: async () => ({ outcome: "failed" }),
    runAdvisor: async () => ({ reply: "" }),
  }));
  const workId = await seedAndTick(core, db, 1);

  assert.ok(await waitFor(() => db.get("SELECT id FROM tasks WHERE work_id = ? AND manager_task_id = 'T9'", workId)), "the extra Task was created");
  assert.equal(replans.length, 1);
  assert.match(replans[0], /write them/, "the verdict reached the Manager as final_verdict");
  assert.ok(await waitFor(() => workerTasks.includes("T9")), "the extra Task was started");
  assert.equal(db.get("SELECT state FROM works WHERE id = ?", workId).state, "running");
  assert.equal(db.get("SELECT COUNT(*) AS n FROM decisions WHERE work_id = ?", workId).n, 0);
});

