import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { evaluateRemakeGate } from "../../packages/core/dist/remake-gate.js";
import { lineageUsage } from "../../packages/core/dist/task-lineage.js";
import { command, createTestCore } from "../helpers/core.mjs";
import { disablePlanQuality } from "../helpers/plan-quality.mjs";
import { waitFor } from "../helpers/wait.mjs";
import { DEFAULT_PROGRESS_GUARD_SETTINGS,    } from "../../packages/shared/dist/progress-guard-settings.js";
import { DEFAULT_REMAKE_LIMIT_SETTINGS } from "../../packages/shared/dist/remake-limit-settings.js";

const pending = (extra = {}) => ({
  description: "dry-run of the migration",
  command: "node scripts/dry-run.mjs",
  log_path: "tmp/run.log",
  done_path: "tmp/done",
  pid: null,
  expected_minutes: 45,
  ...extra,
});

const workerReport = (invocationId, result, extra = {}) => ({
  kind: "report",
  schema_version: "1.1.0",
  invocation_id: invocationId,
  result,
  work_done: "Done.",
  changes: [],
  verification: result === "success"
    ? { status: "passed", acceptance: [{ criterion_id: "AC1", criterion: "c", status: "passed", evidence: "ok" }], checks: [], method: "Checked.", integration_check: null }
    : { status: "blocked", acceptance: [{ criterion_id: "AC1", criterion: "c", status: "blocked", evidence: "not run yet" }], checks: [], method: "Not checked.", integration_check: null },
  remaining_issues: [],
  next_action: "none",
  needs_replanning: false,
  question_for_manager: null,
  ...extra,
});

/** `script` gives, per Worker launch (the last repeats), "pending", "pending-off" (a pending report in the runner's failure form, for a wait that is off), "partial" or "success". */
function runnerWith(script) {
  const state = { calls: 0, replans: 0, requests: [], worktree: null };
  return {
    state,
    runManagerPlan: async (request) => {
      const mode = request.mode ?? request.context?.mode;
      if (mode === "plan") {
        const task = { id: "T1", title: "A", type: "code", acceptance: "Done; verified by the test.", depends_on: [], required_sections: [], required_tests: [], replaces: [], review: false };
        return { outcome: "success", report_valid: true, report: { event: "work.planned", tasks: [task] } };
      }
      if (mode === "replan") state.replans += 1;
      return { outcome: "failed", message: `unexpected manager ${mode}` };
    },
    runWorker: async (request) => {
      const kind = script[Math.min(state.calls, script.length - 1)];
      state.calls += 1;
      state.requests.push(request);
      state.worktree = request.context.worktree;
      await mkdir(join(request.context.worktree, "src"), { recursive: true });
      await writeFile(join(request.context.worktree, "src/feature.mjs"), "export const f = 1;\n");
      const report = kind === "pending" || kind === "pending-off"
        ? workerReport(request.invocation_id, "partial", { pending_process: pending() })
        : workerReport(request.invocation_id, kind);
      // agent-runtime marks a partial report without a pending process as a deterministic failure (report_result:partial).
      if (kind === "partial" || kind === "pending-off") return { outcome: "partial", report_valid: true, report, failure_class: "deterministic", error_key: "report_result:partial", retry_allowed: true };
      return { outcome: "success", report_valid: true, report };
    },
    runReviewer: async () => {
      const review = { verdict: "pass", summary: "Looks right.", findings: [], tests: { ran: false, command: "none", passed: 0, failed: 0 } };
      return { outcome: "success", report_valid: true, report: review, review };
    },
    runAdvisor: async () => ({ reply: "" }),
  };
}

async function openCore(t, runner, settings = {}) {
  const { db, core } = await createTestCore(t, { agentRunner: runner, dispatcher: { tick_interval_ms: 25 } }, { prefix: "owl-long-wait-", start: true });
  await disablePlanQuality(db);
  await core.setProgressGuardSettings({ ...DEFAULT_PROGRESS_GUARD_SETTINGS, ...settings });
  return { db, core };
}

async function startWork(core) {
  const created = await core.createWork(command({ title: "long wait", summary: "Exercise a process wait.", size: "normal", project_id: null }, "test:create"));
  await core.startWork(created.data.work_id, command({ mode: "normal" }, "test:start", created.version));
  return created.data.work_id;
}

const task = (db, workId) => db.get("SELECT id, status, failure_count, no_progress_count, prerequisite_json FROM tasks WHERE work_id = ?", workId);
const eventCount = (db, workId, type) => db.get("SELECT COUNT(*) AS n FROM events WHERE work_id = ? AND type = ?", workId, type).n;

/** Make the next Core check of the Work's waits run now (the per-Task interval is at least 10 seconds). */
async function checkNow(core, workId) {
  core.manager.prerequisiteRecheck.add(workId);
  await core.manager.checkPrerequisites(workId);
}

const waitsFor = (db, workId) => waitFor(() => task(db, workId)?.status === "waiting" && task(db, workId));

test("a pending_process report holds the Task in waiting without using failure, no-progress or Manager budgets; the done file relaunches the Worker", async (t) => {
  const runner = runnerWith(["pending", "success"]);
  const { db, core } = await openCore(t, runner, { no_progress_limit: 1 });
  const workId = await startWork(core);
  const waiting = await waitsFor(db, workId);
  assert.ok(waiting, `the Task waits (status=${task(db, workId)?.status})`);

  const spec = JSON.parse(waiting.prerequisite_json);
  assert.equal(spec.source, "worker");
  assert.equal(spec.conditions[0].kind, "process");
  assert.equal(spec.conditions[0].done_path, "tmp/done");
  assert.equal(waiting.failure_count, 0);
  assert.equal(waiting.no_progress_count, 0, "(a) the wait is not a no-progress result, even with no_progress_limit 1");
  assert.equal(eventCount(db, workId, "task.process_wait_started"), 1);
  assert.equal(eventCount(db, workId, "task.failure.classified"), 0);
  assert.equal(eventCount(db, workId, "task.replan_requested"), 0);
  assert.equal(runner.state.replans, 0);
  const view = (await core.listTasks(workId, {})).data.find((item) => item.id === waiting.id);
  assert.equal(view.prerequisite.source, "worker");
  assert.equal(view.prerequisite.conditions[0].target, "tmp/done");
  const run = db.get("SELECT status, outcome FROM agent_runs WHERE work_id = ? AND role = 'worker'", workId);
  assert.deepEqual({ ...run }, { status: "completed", outcome: "partial" });

  // The process is still running (no done file): the Task keeps waiting and its worktree is protected from the sweeper.
  await checkNow(core, workId);
  assert.equal(task(db, workId).status, "waiting");
  assert.equal(runner.state.calls, 1);
  const activity = core.workspaceActivity();
  assert.ok([...activity.tasks].some((key) => key.endsWith(`/${waiting.id}`)), "workspaceActivity keeps the waiting Task's worktree");

  await mkdir(join(runner.state.worktree, "tmp"), { recursive: true });
  await writeFile(join(runner.state.worktree, "tmp/done"), "");
  await checkNow(core, workId);
  assert.ok(await waitFor(() => task(db, workId)?.status === "completed"), `the Task completes (status=${task(db, workId)?.status})`);
  assert.equal(runner.state.calls, 2);
  const second = runner.state.requests[1].context;
  assert.equal(second.process_wait.log_path, "tmp/run.log");
  assert.equal(second.process_wait.done_path, "tmp/done");
  assert.ok(second.previous_report, "the relaunched Worker gets the previous report");
  assert.equal(task(db, workId).no_progress_count, 0);
  assert.equal(runner.state.replans, 0);

  // (a) the waiting launch is not a Worker launch for the lineage limits.
  const usage = lineageUsage(db, waiting.id, DEFAULT_REMAKE_LIMIT_SETTINGS);
  assert.equal(usage.worker_runs, 1, "2 launches, 1 of them only waited");
  assert.deepEqual(evaluateRemakeGate(usage, { ...DEFAULT_REMAKE_LIMIT_SETTINGS, lineage_worker_runs: 2 }), { blocked: false });
});

test("process_wait_max_count ends the waits: the report after the last allowed wait opens an Owner Decision, no relaunch", async (t) => {
  const runner = runnerWith(["pending"]);
  const { db, core } = await openCore(t, runner, { process_wait_max_count: 1 });
  const workId = await startWork(core);
  assert.ok(await waitsFor(db, workId));
  await mkdir(join(runner.state.worktree, "tmp"), { recursive: true });
  await writeFile(join(runner.state.worktree, "tmp/done"), "");
  await checkNow(core, workId);
  assert.ok(await waitFor(() => runner.state.calls >= 2), "the Worker was relaunched once");
  assert.ok(await waitFor(() => task(db, workId)?.status === "judgement_waiting"), `the Task goes to the Owner (status=${task(db, workId)?.status})`);
  assert.equal(db.get("SELECT state FROM works WHERE id = ?", workId).state, "judgement_waiting");
  assert.equal(db.get("SELECT COUNT(*) AS n FROM decisions WHERE work_id = ?", workId).n, 1, "one Decision is open");
  assert.equal(eventCount(db, workId, "task.failure.classified"), 0, "(c) the wait is not a failure");
  assert.equal(task(db, workId).failure_count, 0);
  assert.equal(task(db, workId).no_progress_count, 0);
  assert.equal(eventCount(db, workId, "task.replan_requested"), 0);
  await checkNow(core, workId);
  assert.equal(runner.state.calls, 2, "no further launch");
});


