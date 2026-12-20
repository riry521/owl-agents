import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { createUlid } from "../../packages/db/dist/index.js";
import { ACCEPTANCE_DEFECT_EVENT, workerAcceptanceDefects } from "../../packages/shared/dist/acceptance-defect.js";
import {    normalizeWorkerResponseWithFeedback } from "../../packages/agent-runtime/dist/worker.js";
import { DEFAULT_ATTEMPT_POLICY_CONFIG } from "../../packages/core/dist/attempt-policy.js";
import { createTestCore, command } from "../helpers/core.mjs";
import { disablePlanQuality } from "../helpers/plan-quality.mjs";
import { waitFor } from "../helpers/wait.mjs";

// A Worker that reports a criterion as "unverifiable" must not be restarted and
// its Task must not be replaced: Core asks the Manager to rewrite the criterion
// on the same Task, and the Task then runs again with the rewritten acceptance.

const BAD_CRITERION = "The live server data directory is unchanged before and after the run.";
const REASON = "The live server is outside the Task, so no command the Task runs can compare it.";
const GOOD_ACCEPTANCE = "A copy of the data directory made inside the Task is unchanged; verified by node --test tests/copy.test.mjs.";

const envelope = (payload, suffix, expectedVersion = 0) => command(payload, `test:${suffix}:${createUlid()}`, expectedVersion);

const unverifiableReport = (invocationId) => ({
  kind: "report",
  schema_version: "1.1.0",
  invocation_id: invocationId,
  result: "partial",
  work_done: "Implemented; one criterion cannot be proven.",
  delegation: { decomposition: "kept together", delegated: [], retained: [] },
  changes: [],
  verification: {
    status: "blocked",
    method: "Ran the tests.",
    acceptance: [
      { criterion_id: "AC1", criterion: BAD_CRITERION, status: "unverifiable", evidence: "n/a", unverifiable_reason: REASON },
      { criterion_id: "AC2", criterion: "The feature file exists.", status: "passed", evidence: "ls shows it" },
    ],
    checks: [],
    integration_check: null,
  },
  remaining_issues: [],
  next_action: "none",
  needs_replanning: false,
  question_for_manager: null,
});

const passedReport = (invocationId) => ({
  ...unverifiableReport(invocationId),
  result: "success",
  verification: {
    status: "passed",
    method: "Ran the tests.",
    acceptance: [{ criterion_id: "AC1", criterion: GOOD_ACCEPTANCE, status: "passed", evidence: "node --test passed" }],
    checks: [],
    integration_check: null,
  },
});

const MANAGER = { kind: "manager", source: null, quote: "" };
const OWNER = { kind: "owner", source: "summary", quote: "Exercise unverifiable reports" };

/** A Task whose only criterion is AC1 with the given origin; every answer carries the loosening record, which Core reads only when the text changed. */
const planTask = (text, origin = MANAGER) => ({
  id: "T1", title: "A", type: "code",
  necessity: { serves: "test fixture", if_omitted: "test fixture" },
  acceptance_criteria: [{ id: "AC1", text, check: "node --test tests/x.test.mjs", serves: "test fixture", if_omitted: "test fixture", check_weight: "light", weight_reason: "", kind: "work_check", ...(origin ? { origin } : {}) }],
  auto_recovery: { criteria_relaxations: [{ criterion_id: "AC1", reason: REASON, keeps: "A copy made inside the Task is unchanged." }] },
  depends_on: [], required_sections: [], required_tests: [], replaces: [], review: false,
});

/** The first Worker run reports BAD_CRITERION unverifiable (every run with alwaysUnverifiable); the Manager answers each replan with `answers[i]`. */
function runnerWith(answers, { origin = MANAGER, alwaysUnverifiable = false } = {}) {
  const state = { workerCalls: 0, replanRequests: [] };
  return {
    state,
    runManagerPlan: async (request) => {
      const mode = request.mode ?? request.context?.mode;
      if (mode === "plan") return { outcome: "success", report_valid: true, report: { event: "work.planned", tasks: [planTask(BAD_CRITERION, origin)] } };
      if (mode === "replan") {
        state.replanRequests.push(request);
        const tasks = answers[Math.min(state.replanRequests.length - 1, answers.length - 1)](request);
        return { outcome: "success", report_valid: true, report: { event: "task.replanned", tasks } };
      }
      return { outcome: "failed", message: `unexpected manager ${mode}` };
    },
    runWorker: async (request) => {
      state.workerCalls += 1;
      if (alwaysUnverifiable || state.workerCalls === 1) return { outcome: "success", report_valid: true, report: unverifiableReport(request.invocation_id) };
      await mkdir(join(request.context.worktree, "src"), { recursive: true });
      await writeFile(join(request.context.worktree, "src/feature.mjs"), "export const f = 1;\n");
      return { outcome: "success", report_valid: true, report: passedReport(request.invocation_id) };
    },
    runReviewer: async () => {
      const review = { verdict: "pass", summary: "Looks right.", findings: [], tests: { ran: false, command: "none", passed: 0, failed: 0 } };
      return { outcome: "success", report_valid: true, report: review, review };
    },
    runAdvisor: async () => ({ reply: "" }),
  };
}

async function openCore(t, runner, configure) {
  const { db, core, root } = await createTestCore(t, { agentRunner: runner, dispatcher: { tick_interval_ms: 25 } }, { prefix: "owl-unverifiable-", start: true });
  // The plan quality gate would reject the unprovable starting criterion before the path under test runs.
  await disablePlanQuality(db);
  if (configure) await configure(core);
  return { db, core, root };
}

async function startWork(core, suffix) {
  const created = await core.createWork(envelope({ title: suffix, summary: "Exercise unverifiable reports.", size: "normal", project_id: null }, `${suffix}-create`));
  await core.startWork(created.data.work_id, envelope({ mode: "normal" }, `${suffix}-start`, created.version));
  return created.data.work_id;
}

const tasksOf = (db, workId) => db.all("SELECT id, status, acceptance, no_progress_count FROM tasks WHERE work_id = ? ORDER BY created_at", workId);

test("an unverifiable required criterion still reaches the defect path, an unverifiable goal does not", () => {
  const stored = (requirement) => ({ id: "AC1", text: BAD_CRITERION, check: "c", serves: "s", if_omitted: "i", check_weight: "light", weight_reason: "", ...(requirement ? { requirement } : {}) });
  const task = (requirement) => ({ acceptance: "a", acceptance_criteria: [stored(requirement), { ...stored(), id: "AC2", text: "The feature file exists." }] });
  const base = unverifiableReport("i");
  const acceptance = base.verification.acceptance.map(({ criterion: _text, ...item }) => item);
  const stdout = JSON.stringify({ ...base, verification: { ...base.verification, acceptance }, pending_process: null, external_blocker: null });
  const run = (requirement) => normalizeWorkerResponseWithFeedback({ adapter: "claude-cli/v1", stdout, format: "plain-text" }, "i", false, task(requirement)).report;
  assert.deepEqual(workerAcceptanceDefects(run(undefined)).map((d) => d.criterion_id), ["AC1"]);
  assert.deepEqual(workerAcceptanceDefects(run("required")).map((d) => d.criterion_id), ["AC1"]);
  const goal = run("goal");
  assert.deepEqual(workerAcceptanceDefects(goal), []);
  assert.deepEqual([goal.verification.acceptance[0].status, goal.verification.acceptance[0].shortfall_reason], ["goal_unmet", REASON]);
});

test("an unverifiable report goes to the Manager on the same Task, which then runs with the rewritten acceptance", async (t) => {
  const runner = runnerWith([() => [planTask(GOOD_ACCEPTANCE)]]);
  const { db, core } = await openCore(t, runner);
  const workId = await startWork(core, "rewrite");

  assert.ok(await waitFor(() => tasksOf(db, workId)[0]?.status === "completed"), `the Task completes (${JSON.stringify(tasksOf(db, workId))})`);
  const tasks = tasksOf(db, workId);
  assert.equal(tasks.length, 1, "no replacement Task was created");
  assert.match(tasks[0].acceptance, new RegExp(GOOD_ACCEPTANCE.slice(0, 30)), "the Manager's rewritten acceptance is stored");
  assert.equal(runner.state.workerCalls, 2, "one Worker run per acceptance version");
  assert.equal(runner.state.replanRequests.length, 1);

  const request = runner.state.replanRequests[0];
  const brief = request.context.failed_tasks[0];
  assert.equal(request.trigger.kind, "task_failed");
  assert.equal(request.trigger.tasks[0].task_id, tasks[0].id);
  assert.equal(brief.failure.kind, "acceptance_defect");
  assert.equal(brief.acceptance_defects[0].criterion, BAD_CRITERION, "the defect names the criterion");
  assert.equal(brief.acceptance_defects[0].reason, REASON, "the defect carries the Worker's reason");
  assert.equal(brief.failure.reason, REASON, "the failure shown on the Decision carries the defects' own reason");

  const event = db.get("SELECT payload_json FROM events WHERE work_id = ? AND type = ?", workId, ACCEPTANCE_DEFECT_EVENT);
  assert.ok(event, "task.acceptance_defect_reported was recorded");
  assert.equal(JSON.parse(event.payload_json).source, "worker");
  assert.equal(db.get("SELECT COUNT(*) AS n FROM decisions WHERE work_id = ? AND scope = 'task'", workId).n, 0, "no Task Decision (remake or no-progress limit) was opened");
  assert.equal(db.get("SELECT COUNT(*) AS n FROM events WHERE work_id = ? AND type = 'task.no_progress_limited'", workId).n, 0);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM events WHERE work_id = ? AND type = 'task.superseded'", workId).n, 0);
  // A partial report with an unverifiable criterion is the same kind 7 recovery as a Reviewer's defect.
  assert.equal(db.get("SELECT COUNT(*) AS n FROM events WHERE work_id = ? AND type = 'recovery.started' AND json_extract(payload_json, '$.kind') = 'criteria_too_strict'", workId).n, 1);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM events WHERE work_id = ? AND type = 'criteria.relaxed'", workId).n, 1);
});

// A criterion moved to a later Task must not start its own count: repairs would then never reach the Owner and cost money without end.
test("a Task that received a moved criterion shares the source Task's repair limit, then it is a goal shortfall", async (t) => {
  const moved = () => ({ ...planTask("The rest is compared inside this Task.", OWNER), id: "T2", title: "B", depends_on: ["T1"], auto_recovery: { criteria_relaxations: [] } });
  const narrowed = planTask(GOOD_ACCEPTANCE, OWNER);
  narrowed.auto_recovery.criteria_relaxations[0].moved_to = [{ task_id: "T2", criterion_id: "AC1" }];
  const retried = moved();
  retried.acceptance_criteria = [{ ...retried.acceptance_criteria[0], check: "node --test tests/y.test.mjs" }];
  retried.auto_recovery = { criteria_relaxations: [{ criterion_id: "AC1", reason: REASON, keeps: "The same point is checked another way." }] };
  const answers = [[narrowed, moved()], [retried]];
  const state = { replans: 0, runs: [], db: null };
  const runner = {
    ...runnerWith([]),
    runManagerPlan: async (request) => {
      const mode = request.mode ?? request.context?.mode;
      if (mode === "plan") return { outcome: "success", report_valid: true, report: { event: "work.planned", tasks: [planTask(BAD_CRITERION, OWNER)] } };
      if (mode !== "replan") return { outcome: "failed", message: `unexpected manager ${mode}` };
      const tasks = answers[Math.min(state.replans, answers.length - 1)];
      state.replans += 1;
      return { outcome: "success", report_valid: true, report: { event: "task.replanned", tasks } };
    },
    runWorker: async (request) => {
      const managerId = state.db.get("SELECT manager_task_id AS m FROM tasks WHERE id = ?", request.task_id ?? request.context?.task_id ?? request.task?.id).m;
      state.runs.push(managerId);
      if (managerId === "T2") { await mkdir(join(request.context.worktree, "src"), { recursive: true }); await writeFile(join(request.context.worktree, "src/t2-" + state.runs.length + ".mjs"), "export const f = 1;\n"); }
      if (managerId === "T2" || state.runs.length === 1) return { outcome: "success", report_valid: true, report: unverifiableReport(request.invocation_id) };
      await mkdir(join(request.context.worktree, "src"), { recursive: true });
      await writeFile(join(request.context.worktree, "src/feature.mjs"), "export const f = 1;\n");
      return { outcome: "success", report_valid: true, report: passedReport(request.invocation_id) };
    },
  };
  const { db, core } = await openCore(t, runner);
  state.db = db;
  const workId = await startWork(core, "moved-limit");

  await waitFor(() => db.get("SELECT status FROM tasks WHERE work_id = ? AND manager_task_id = 'T2'", workId)?.status === "completed").catch(() => null);
  const seen = JSON.stringify({ runs: state.runs, replans: state.replans, tasks: db.all("SELECT manager_task_id, status FROM tasks WHERE work_id = ?", workId), decisions: db.all("SELECT reason, tried FROM decisions WHERE work_id = ?", workId) });
  assert.equal(db.get("SELECT COUNT(*) AS n FROM decisions WHERE work_id = ? AND scope = 'task'", workId).n, 0, seen);
  assert.deepEqual([state.replans, state.runs], [2, ["T1", "T1", "T2", "T2"]], seen);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM events WHERE work_id = ? AND type = 'recovery.started' AND json_extract(payload_json, '$.kind') = 'criteria_too_strict'", workId).n, 2);
  assert.equal(db.get("SELECT status FROM tasks WHERE work_id = ? AND manager_task_id = 'T2'", workId).status, "completed", seen);
});

// The shape runner.ts gives a partial report after the Worker used a side-effect tool (reportAsCoreResult, then afterSideEffect).
function partialAfterSideEffect(report) {
  return { outcome: "partial", failure_class: "deterministic", error_key: "side_effect_failure:report_result:partial", retry_allowed: false, report_valid: true, report: { ...report, result: "partial", pending_process: null } };
}

/** Worker runs of T1 follow `script` (each entry maps the request to a result, or undefined to succeed); every FIX Task succeeds. Each replan adds a new FIX Task and retries T1 behind it. */
function blockerRunner(script) {
  const state = { t1Calls: 0, replanRequests: [], db: null };
  const t1 = () => planTask(GOOD_ACCEPTANCE);
  return {
    state,
    runManagerPlan: async (request) => {
      const mode = request.mode ?? request.context?.mode;
      if (mode === "plan") return { outcome: "success", report_valid: true, report: { event: "work.planned", tasks: [t1()] } };
      if (mode === "replan") {
        state.replanRequests.push(request);
        const fix = { ...planTask("The base test passes; verified by node --test tests/base.test.mjs."), id: `FIX${state.replanRequests.length}`, title: "FIX" };
        return { outcome: "success", report_valid: true, report: { event: "task.replanned", tasks: [fix, { ...t1(), depends_on: [fix.id] }] } };
      }
      return { outcome: "failed", message: `unexpected manager ${mode}` };
    },
    runWorker: async (request) => {
      const succeed = async (unique) => {
        await mkdir(join(request.context.worktree, "src"), { recursive: true });
        await writeFile(join(request.context.worktree, `src/${unique}.mjs`), "export const f = 1;\n");
        return { outcome: "success", report_valid: true, report: { ...passedReport(request.invocation_id), external_blocker: null, pending_process: null } };
      };
      const managerId = state.db.get("SELECT manager_task_id FROM tasks WHERE id = ?", request.task_id ?? request.context?.task_id ?? request.task?.id)?.manager_task_id;
      if (managerId !== "T1") return succeed(`fix-${createUlid()}`);
      const step = script[state.t1Calls];
      state.t1Calls += 1;
      return (step && (await step(request))) || succeed(`t1-${state.t1Calls}`);
    },
    runReviewer: async () => {
      const review = { verdict: "pass", summary: "Looks right.", findings: [], tests: { ran: false, command: "none", passed: 0, failed: 0 } };
      return { outcome: "success", report_valid: true, report: review, review };
    },
    runAdvisor: async () => ({ reply: "" }),
  };
}
const openDecisions = (db, workId) => db.get("SELECT COUNT(*) AS n FROM decisions WHERE work_id = ? AND status = 'open' AND blocked_task_ids_json != '[]'", workId).n;
const t1Of = (db, workId) => db.get("SELECT id, status FROM tasks WHERE work_id = ? AND manager_task_id = 'T1'", workId);
const decidedReasons = (db, workId) => db.all("SELECT payload_json FROM events WHERE work_id = ? AND type = 'task.attempt_decided'", workId).map((row) => JSON.parse(row.payload_json).reason);

// A partial after a side effect with nothing for the Manager or the Owner (no pending_process, external_blocker,
// unverifiable criterion or needs_replanning) only needs another run: Core retries it within the deterministic limits.
const resumable = (seen) => (request) => {
  seen?.push(request.context?.previous_report ?? null);
  return partialAfterSideEffect({ ...passedReport(request.invocation_id), work_done: "Half done; continue from here.", external_blocker: null });
};

test("resumable partials up to partial_limit are retried as completed/partial runs, then the Owner decides without a failure count", async (t) => {
  const limit = DEFAULT_ATTEMPT_POLICY_CONFIG.partialLimit;
  const runner = blockerRunner(Array.from({ length: limit + 1 }, () => resumable()));
  const { db, core } = await openCore(t, runner);
  runner.state.db = db;
  const workId = await startWork(core, "resumable-partial-limit");

  assert.ok(await waitFor(() => t1Of(db, workId)?.status === "judgement_waiting"), `T1 waits for the Owner (${JSON.stringify(tasksOf(db, workId))})`);
  assert.ok(await waitFor(() => openDecisions(db, workId) === 1));
  assert.equal(runner.state.t1Calls, limit + 1);
  const reasons = decidedReasons(db, workId);
  assert.deepEqual([reasons.filter((r) => r === "resumable_partial").length, reasons.at(-1)], [limit, "partial_limit"]);
  const t1 = db.get("SELECT id, failure_count, same_error_count, last_error_key FROM tasks WHERE id = ?", t1Of(db, workId).id);
  assert.deepEqual([t1.failure_count, t1.same_error_count, t1.last_error_key], [0, 0, null]);
  const runs = db.all("SELECT status, outcome FROM agent_runs WHERE task_id = ? AND role = 'worker'", t1.id);
  assert.equal(runs.length, limit + 1);
  assert.ok(runs.every((run) => run.status === "completed" && run.outcome === "partial"), JSON.stringify(runs));
});


// A condition no Task can prove, still reported unverifiable after the Manager's repairs are used up, is a goal shortfall: no Decision, the Work finishes.
test("an unverifiable criterion left after the repair limit becomes a goal shortfall and the Work completes without a Decision", async (t) => {
  const runner = runnerWith([() => [planTask(GOOD_ACCEPTANCE)]], { alwaysUnverifiable: true });
  const work = runner.runWorker;
  runner.runWorker = async (request) => {
    await mkdir(join(request.context.worktree, "src"), { recursive: true });
    await writeFile(join(request.context.worktree, "src/feature.mjs"), "export const f = 1;\n");
    return work(request);
  };
  const plan = runner.runManagerPlan;
  runner.runManagerPlan = async (request) => (request.mode ?? request.context?.mode) === "finalize"
    ? { outcome: "success", report_valid: true, report: { tasks: [], event: null, verdict: { verdict: "complete", summary: "Done.", missing: [], lessons: [] } } }
    : plan(request);
  const { db, core } = await openCore(t, runner, (c) => c.setAutoRecoverySettings({ limit: 1 }));
  const workId = await startWork(core, "lift-exhausted");
  await waitFor(() => db.get("SELECT state FROM works WHERE id = ?", workId)?.state === "completed").catch(() => null);
  assert.ok(await waitFor(() => db.get("SELECT state FROM works WHERE id = ?", workId)?.state === "completed"), "Work completes " + JSON.stringify({ tasks: tasksOf(db, workId), state: db.get("SELECT state FROM works WHERE id = ?", workId) }));
  assert.equal(db.get("SELECT COUNT(*) AS n FROM decisions WHERE work_id = ?", workId).n, 0, "no Decision was opened");
  assert.equal(runner.state.replanRequests.length, 1, "the Manager repaired once, up to the limit");
  const shortfalls = JSON.parse(db.get("SELECT goal_shortfalls_json AS j FROM tasks WHERE work_id = ?", workId).j);
  assert.deepEqual(shortfalls.map((s) => [s.criterion_id, s.reason, s.source]), [["AC1", REASON, "worker"]]);
  assert.equal(tasksOf(db, workId)[0].status, "completed");
});

// Core's lowering of a required criterion to a goal must reach the Reviewer, or it returns fix_required for a condition no Task can prove.
test("the Reviewer sees a criterion Core lifted to a goal as a goal and may name it in goal_shortfalls", async (t) => {
  const runner = runnerWith([() => [{ ...planTask(GOOD_ACCEPTANCE), review: true }]], { alwaysUnverifiable: true });
  const work = runner.runWorker;
  runner.runWorker = async (request) => {
    await mkdir(join(request.context.worktree, "src"), { recursive: true });
    await writeFile(join(request.context.worktree, "src/feature.mjs"), "export const f = 1;\n");
    return work(request);
  };
  const plan = runner.runManagerPlan;
  runner.runManagerPlan = async (request) => (request.mode ?? request.context?.mode) === "finalize" ? finalizeComplete : plan(request);
  const review = runner.runReviewer;
  const seen = [];
  runner.runReviewer = async (request) => {
    seen.push(request.context.task);
    const result = await review(request);
    const goal_shortfalls = [{ criterion_id: "AC1", reason: REASON }];
    return { ...result, report: { ...result.report, goal_shortfalls }, review: { ...result.review, goal_shortfalls } };
  };
  const { db, core } = await openCore(t, runner, (c) => c.setAutoRecoverySettings({ limit: 1 }));
  const workId = await startWork(core, "reviewer-sees-lift");
  assert.ok(await waitFor(() => seen.length > 0), JSON.stringify(tasksOf(db, workId)));
  assert.equal(seen[0].acceptance_criteria[0].requirement, "goal");
  assert.deepEqual(seen[0].goals_lowered_by_core, [{ criterion_id: "AC1", reason: REASON }]);
  assert.ok(await waitFor(() => db.get("SELECT state FROM works WHERE id = ?", workId)?.state === "completed"), JSON.stringify(tasksOf(db, workId)));
  assert.equal(JSON.parse(db.get("SELECT acceptance_criteria_json AS j FROM tasks WHERE work_id = ?", workId).j)[0].requirement ?? "required", "required", "the stored criterion stays required");
});

// Repair switched off means the Owner chose to be asked: the Decision stays.
test("an unverifiable criterion still opens a Decision when automatic repair is off", async (t) => {
  const runner = runnerWith([() => [planTask(GOOD_ACCEPTANCE)]], { alwaysUnverifiable: true });
  const { db, core } = await openCore(t, runner, (c) => c.setAutoRecoverySettings({ limit: 0 }));
  const workId = await startWork(core, "keep-decision");

  assert.ok(await waitFor(() => openDecisions(db, workId) === 1), JSON.stringify(tasksOf(db, workId)));
  assert.notEqual(db.get("SELECT state FROM works WHERE id = ?", workId).state, "completed");
});

const finalizeComplete = { outcome: "success", report_valid: true, report: { tasks: [], event: null, verdict: { verdict: "complete", summary: "Done.", missing: [], lessons: [] } } };

// A Reviewer's acceptance_defect after the repair limit is a shortfall too, not a Decision.
test("a Reviewer acceptance_defect after the repair limit becomes a goal shortfall without a Decision", async (t) => {
  const reviewed = () => [{ ...planTask(GOOD_ACCEPTANCE), review: true }];
  const runner = runnerWith([reviewed]);
  const plan = runner.runManagerPlan;
  runner.runManagerPlan = async (request) => (request.mode ?? request.context?.mode) === "finalize" ? finalizeComplete : plan(request);
  runner.runReviewer = async () => {
    const review = { verdict: "acceptance_defect", summary: "Cannot be proven.", findings: [], tests: { ran: false, command: "none", passed: 0, failed: 0 }, acceptance_defects: [{ criterion_id: "AC1", criterion: GOOD_ACCEPTANCE, reason: REASON, suggestion: "drop it" }] };
    return { outcome: "failed", report_valid: true, report: review, review };
  };
  const { db, core } = await openCore(t, runner, (c) => c.setAutoRecoverySettings({ limit: 1 }));
  const workId = await startWork(core, "reviewer-exhausted");
  assert.ok(await waitFor(() => db.get("SELECT state FROM works WHERE id = ?", workId)?.state === "completed"), JSON.stringify(tasksOf(db, workId)));
  assert.equal(db.get("SELECT COUNT(*) AS n FROM decisions WHERE work_id = ?", workId).n, 0);
  const shortfalls = JSON.parse(db.get("SELECT goal_shortfalls_json AS j FROM tasks WHERE work_id = ?", workId).j);
  assert.deepEqual(shortfalls.map((s) => [s.criterion_id, s.source]), [["AC1", "reviewer"]]);
});

// Money or irreversible harm keeps the Owner's Decision, even for a condition reported unverifiable.
test("an owner_needed cost from the Manager's repair still opens a Decision", async (t) => {
  const costly = { tasks: [], task_actions: [], owner_needed: [{ task_id: "T1", criterion_id: "AC1", cause: "cost", detail: "Proving it would spend paid credits.", owner_quote: "" }] };
  const runner = runnerWith([() => costly], { alwaysUnverifiable: true });
  const { db, core } = await openCore(t, runner, (c) => c.setAutoRecoverySettings({ limit: 1 }));
  const workId = await startWork(core, "cost-decision");
  assert.ok(await waitFor(() => openDecisions(db, workId) === 1), JSON.stringify(tasksOf(db, workId)));
  assert.notEqual(db.get("SELECT state FROM works WHERE id = ?", workId).state, "completed");
  assert.notEqual(tasksOf(db, workId)[0].status, "completed");
});
