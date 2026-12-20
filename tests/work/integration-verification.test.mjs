import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { GitWorktreeGateway } from "../../packages/core/dist/git-gateway.js";
import { createUlid } from "../../packages/db/dist/index.js";
import { createTestCore, command } from "../helpers/core.mjs";
import { git } from "../helpers/git.mjs";
import { tempDir } from "../helpers/temp.mjs";

// ---- Real git: each Task passes alone, the combination fails the Project check ----

const CHECK_PLAN = [{
  command_id: "check", argv: ["node", "check.mjs"], cwd: ".", env_allowlist: [], timeout_seconds: 60,
  stdout_limit: 10_000, stderr_limit: 10_000, expected_exit_codes: [0], executor: "core",
}];

async function gitFixture(t, verificationPlan, allowedRoots) {
  const parent = await tempDir(t, "owl-work-integration-");
  const project = join(parent, "repo");
  await mkdir(project, { recursive: true });
  git(project, "init", "--initial-branch=main");
  git(project, "config", "user.name", "Test");
  git(project, "config", "user.email", "test@example.invalid");
  // check.mjs fails only when both flag files exist.
  await writeFile(
    join(project, "check.mjs"),
    'import { existsSync } from "node:fs";\nprocess.exit(existsSync("a.flag") && existsSync("b.flag") ? 1 : 0);\n',
  );
  git(project, "add", ".");
  git(project, "commit", "-m", "initial");
  const db = {
    get(sql) {
      if (sql.includes("SELECT project_id FROM works")) return { project_id: "project-1" };
      if (sql.includes("FROM projects")) {
        return {
          canonical_path: project,
          base_branch: "main",
          allowed_roots_json: JSON.stringify(allowedRoots ?? [parent]),
          verification_plan_json: JSON.stringify(verificationPlan),
        };
      }
      return undefined;
    },
  };
  return { gateway: new GitWorktreeGateway(db, join(parent, "owl")) };
}

async function integrateFlag(gateway, taskId, file) {
  const task = await gateway.prepareWorktree({ work_id: "W", task_id: taskId });
  assert.equal(task.ok, true, task.message);
  await writeFile(join(task.worktree_path, file), "x\n");
  const integrated = await gateway.integrateTask({ work_id: "W", task_id: taskId, worktree_path: task.worktree_path });
  assert.equal(integrated.merged, true, integrated.message);
}

test("Work branch verification fails for a combination of Tasks that each pass alone", async (t) => {
  const { gateway } = await gitFixture(t, CHECK_PLAN);
  await integrateFlag(gateway, "T1", "a.flag");
  const alone = await gateway.verifyWorkBranch({ work_id: "W" });
  assert.equal(alone.status, "passed", alone.message ?? "");
  assert.match(alone.work_commit, /^[0-9a-f]{40}$/u);

  await integrateFlag(gateway, "T2", "b.flag");
  const combined = await gateway.verifyWorkBranch({ work_id: "W" });
  assert.equal(combined.status, "failed");
  assert.equal(combined.reason, "verification_failed");
  assert.equal(combined.failed_command_id, "check");
  assert.equal(combined.commands[0].exit_code, 1);
  assert.notEqual(combined.work_commit, alone.work_commit);
});

// ---- Core: the verification gates the Final Manager and Work completion ----

function commandEnvelope(payload, suffix) {
  return command(payload, `test:${suffix}:${createUlid()}`, 0);
}

const merged = {
  kind: "merged", ok: true, exit_code: 0, recorded: false, message: "merged",
  worktree_path: "/tmp/integration", base_branch: "main", work_branch: "owl/work/test/work",
  old_base_commit: "a".repeat(40), new_base_commit: "b".repeat(40), merge_commit: "b".repeat(40),
  verification_commands_run: [],
};

function passed() {
  return { status: "passed", reason: null, work_commit: "c".repeat(40), commands: [{ command_id: "check", argv: ["node", "check.mjs"], passed: true, exit_code: 0, timed_out: false, duration_ms: 1, stdout_tail: "", stderr_tail: "" }], failed_command_id: null, message: null };
}

function failed() {
  return {
    status: "failed", reason: "verification_failed", work_commit: "c".repeat(40),
    commands: [{ command_id: "check", argv: ["node", "check.mjs"], passed: false, exit_code: 1, timed_out: false, duration_ms: 1, stdout_tail: "", stderr_tail: "boom" }],
    failed_command_id: "check", message: "Verification command check failed (exit 1).",
  };
}

async function openCore(t, verifyWorkBranch, { runWorkReview, withWorkCheckout, dispatcher } = {}) {
  const calls = [];
  const gitStub = {
    async abortIntegrationMerge() { return { ok: true, message: "none" }; },
    async mergeWorkIntoBase(request) { calls.push(["mergeWorkIntoBase", request.work_id]); return { ...merged }; },
    async deleteMergedWorkBranches() { return { ok: true, message: "ok", deleted_branches: {} }; },
    async removeIntegrationWorktree() { return { ok: true, message: "ok" }; },
    async removeMergedIntegrationWorktree() { return { ok: true, message: "ok" }; },
    async listWorkspaces() { return []; },
    async discardTaskWorktree() { return { ok: true, message: "ok" }; },
    async discardMergedWorktree() { return { ok: true, message: "ok" }; },
    async removeWorktree() { return { ok: true, message: "ok" }; },
  };
  if (verifyWorkBranch) {
    gitStub.verifyWorkBranch = async (request) => { calls.push(["verifyWorkBranch", request.work_id]); return verifyWorkBranch(); };
  }
  if (withWorkCheckout) gitStub.withWorkCheckout = withWorkCheckout;
  const managerRequests = [];
  const agentRunner = {
    runManagerPlan: async (request) => (managerRequests.push(request), {
      outcome: "success",
      report_valid: true,
      report: {
        tasks: [],
        event: request.mode === "replan" ? "task.replanned" : null,
        verdict: { verdict: "complete", summary: "done", missing: [], lessons: [] },
      },
    }),
    runWorker: async () => ({ outcome: "failed", message: "unexpected worker call" }),
    runReviewer: async () => ({ outcome: "failed", message: "unexpected reviewer call" }),
    runAdvisor: async () => ({ reply: "" }),
  };
  if (runWorkReview) agentRunner.runWorkReview = runWorkReview;
  const { db, core } = await createTestCore(t, { git: gitStub, agentRunner, dispatcher: { tick_interval_ms: 60_000, manager_retry_delay_ms: 1, ...dispatcher } }, { prefix: "owl-work-integration-core-", start: true });
  return { db, core, calls, managerRequests };
}

async function seedFinishedWork(core, db, withProject, { tasks = [{ type: "code", status: "completed" }], size = "normal", changes = [] } = {}) {
  if (withProject) {
    await core.createProject(commandEnvelope({
      name: "Integration project",
      canonical_path: join(tmpdir(), `owl-project-${createUlid()}`),
      base_branch: "main",
      allowed_roots: [tmpdir()],
      verification_plan: [],
    }, "project"));
  }
  const projectId = withProject ? db.get("SELECT id FROM projects ORDER BY created_at DESC LIMIT 1").id : null;
  const created = await core.createWork(commandEnvelope({ title: "Integration", summary: "Combined checks.", size: "normal", project_id: projectId }, "work"));
  const workId = created.data.work_id;
  const now = new Date().toISOString();
  let n = 0;
  await db.createWriteLane().transact((tx) => {
    for (const spec of tasks) {
      n += 1;
      const taskId = createUlid();
      const stamp = new Date(Date.parse(now) + n).toISOString();
      tx.run(
        `INSERT INTO tasks
           (id, work_id, title, type, status, priority, context, acceptance,
            state_version, failure_count, same_error_count, review_round, worker_generation,
            created_at, updated_at, retry_no, manager_task_id, superseded_at)
         VALUES (?, ?, ?, ?, ?, 'normal', '', 'Done.', 0, 0, 0, 0, 0, ?, ?, 0, ?, ?)`,
        taskId, workId, `Task ${n}`, spec.type, spec.status, stamp, stamp, `T${n}`, spec.superseded ? stamp : null,
      );
      const runId = createUlid();
      tx.run(
        `INSERT INTO agent_runs (id, work_id, task_id, role, provider, model, status, created_at, updated_at)
         VALUES (?, ?, ?, 'worker', 'test', 'test', 'completed', ?, ?)`,
        runId, workId, taskId, stamp, stamp,
      );
      tx.run(
        `INSERT INTO reports (id, agent_run_id, schema_version, result, payload_json, raw_response_sha256, raw_response_bytes, created_at)
         VALUES (?, ?, '1', 'success', ?, ?, 0, ?)`,
        createUlid(), runId, JSON.stringify({ kind: "report", result: "success", work_done: "Done.", changes: changes.map((file) => ({ file: `${taskId}/${file}`, summary: "x" })) }), "0".repeat(64), stamp,
      );
    }
    tx.run("UPDATE works SET state = 'running', size = ? WHERE id = ?", size, workId);
    return null;
  });
  return workId;
}

const finalizeRequests = (requests) => requests.filter((request) => request.mode === "finalize");
const workState = (db, workId) => db.get("SELECT state FROM works WHERE id = ?", workId).state;
const integrationEvents = (db, workId) => db.all(
  "SELECT payload_json FROM events WHERE work_id = ? AND type = 'work.integration_verification_completed' ORDER BY sequence ASC",
  workId,
).map((row) => JSON.parse(row.payload_json));

test("a failing integration verification keeps the Work from completing and goes to a Manager replan, and repeated failures end in an Owner Decision", async (t) => {
  const { db, core, calls, managerRequests } = await openCore(t, failed);
  const workId = await seedFinishedWork(core, db, true);

  await core.tick(workId);

  assert.notEqual(workState(db, workId), "completed");
  assert.equal(finalizeRequests(managerRequests).length, 0);
  assert.equal(calls.some(([name]) => name === "mergeWorkIntoBase"), false);
  const replan = managerRequests.find((request) => request.mode === "replan");
  assert.ok(replan, "the Manager is asked to replan");
  assert.equal(replan.context.work_verification.failed_command_id, "check");
  assert.equal(replan.context.work_verification.commands[0].stderr_tail, "boom");
  const [event] = integrationEvents(db, workId);
  assert.equal(event.status, "failed");
  assert.equal(event.routed_to, "manager");
  assert.equal(event.failed_command_id, "check");

  // Repeated failures end in an Owner Decision, not completion.
  for (let i = 0; i < 3; i += 1) await core.tick(workId);

  assert.equal(workState(db, workId), "judgement_waiting");
  assert.deepEqual(integrationEvents(db, workId).map((event) => event.routed_to), ["manager", "manager", "owner"]);
  assert.equal(managerRequests.filter((request) => request.mode === "replan").length, 2);
  assert.equal(finalizeRequests(managerRequests).length, 0);
  const alert = JSON.parse(db.get("SELECT payload_json FROM events WHERE work_id = ? AND type = 'system.alert'", workId).payload_json);
  assert.equal(alert.kind, "work_integration_verification_failed");
  assert.equal(alert.failed_command_id, "check");
  assert.ok(db.get("SELECT id FROM decisions WHERE work_id = ? AND status = 'open'", workId));
});

test("a passing integration verification reaches the Final Manager and completes the Work as before", async (t) => {
  const { db, core, calls, managerRequests } = await openCore(t, passed);
  const workId = await seedFinishedWork(core, db, true);

  await core.tick(workId);

  assert.equal(workState(db, workId), "completed");
  assert.deepEqual(calls.map(([name]) => name).slice(0, 2), ["verifyWorkBranch", "mergeWorkIntoBase"]);
  const [finalize] = finalizeRequests(managerRequests);
  assert.equal(finalize.context.work_verification.status, "passed");
  assert.equal(finalize.context.work_verification.commands[0].command_id, "check");
  assert.equal(integrationEvents(db, workId)[0].routed_to, "final_manager");
});

test("a Work with a Project is not completed when the Git gateway cannot verify the Work branch", async (t) => {
  const { db, core, managerRequests } = await openCore(t, null);
  const workId = await seedFinishedWork(core, db, true);

  await core.tick(workId);

  assert.notEqual(workState(db, workId), "completed");
  assert.equal(finalizeRequests(managerRequests).length, 0);
  const [event] = integrationEvents(db, workId);
  assert.equal(event.status, "error");
  assert.equal(event.routed_to, "manager");
});

const COMMIT = (n) => String(n).repeat(40).slice(0, 40);

function gap(overrides = {}) {
  return { kind: "missing_link", from_task_id: "T1", to_task_id: "T2", file: "src/a.mjs", line: 3, problem: "not called", fix: "call it", evidence: "grep shows no caller", ...overrides };
}

function reviewStub(answer = []) {
  const requests = [];
  const runWorkReview = async (request) => {
    requests.push(request);
    return typeof answer === "function" ? answer(request) : { outcome: "success", report_valid: true, report: { summary: "reviewed", findings: answer } };
  };
  return { requests, runWorkReview };
}

function checkoutStub(state = { commit: COMMIT(1) }) {
  return {
    state,
    withWorkCheckout: async (_request, fn) => fn({ path: tmpdir(), commit: state.commit, base_commit: COMMIT(0), repo: tmpdir() }),
  };
}

const reviewEvents = (db, workId, type) => db.all(
  "SELECT payload_json, idempotency_key FROM events WHERE work_id = ? AND type = ? ORDER BY sequence ASC",
  workId, type,
).map((row) => ({ ...JSON.parse(row.payload_json), idempotency_key: row.idempotency_key }));

const replanRequests = (requests) => requests.filter((request) => request.mode === "replan");

async function reviewCore(t, answer, options = {}) {
  const stub = reviewStub(answer);
  const checkout = checkoutStub();
  const opened = await openCore(t, async () => passed(), { runWorkReview: stub.runWorkReview, withWorkCheckout: checkout.withWorkCheckout, ...options });
  return { ...opened, ...stub, checkout };
}

const CODE = { type: "code", status: "completed" };

test("review gaps go back to the Manager as a work_review_gaps replan instead of the Final Manager, and the same Work commit is not reviewed again", async (t) => {
  const findings = [gap()];
  const { db, core, requests, managerRequests } = await reviewCore(t, findings);
  const workId = await seedFinishedWork(core, db, true, { tasks: [CODE, CODE] });

  await core.tick(workId);

  assert.equal(requests.length, 1);
  assert.equal(finalizeRequests(managerRequests).length, 0);
  const [replan] = replanRequests(managerRequests);
  assert.ok(replan, "the Manager is asked to replan");
  assert.equal(replan.trigger.kind, "work_review_gaps");
  assert.deepEqual(replan.context.work_review.findings[0], findings[0]);
  const onDisk = JSON.parse(await readFile(replan.context.work_review.findings_path, "utf8"));
  assert.deepEqual(onDisk.findings, findings);
  const [completed] = reviewEvents(db, workId, "work.review_completed");
  assert.equal(completed.routed_to, "manager");
  assert.equal(completed.status, "gaps");
  assert.equal(reviewEvents(db, workId, "work.review_handed").length, 1);
  const run = db.get("SELECT status, role, task_id FROM agent_runs WHERE id = ?", completed.agent_run_id);
  assert.deepEqual({ ...run }, { status: "completed", role: "reviewer", task_id: null });

  // The same Work commit is not reviewed again after the gaps were handed to the Manager.
  await db.createWriteLane().transact((tx) => { tx.run("UPDATE works SET state = 'running' WHERE id = ?", workId); return null; });

  await core.tick(workId);

  assert.equal(requests.length, 1);
  assert.equal(reviewEvents(db, workId, "work.review_completed").length, 1);
  assert.equal(replanRequests(managerRequests).length, 1);
  const [finalize] = finalizeRequests(managerRequests);
  assert.deepEqual(finalize.context.work_review.findings[0], findings[0]);
});
