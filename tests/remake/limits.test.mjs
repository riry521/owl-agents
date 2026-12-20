import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { createUlid } from "../../packages/db/dist/index.js";
import { DEFAULT_REMAKE_LIMIT_SETTINGS } from "../../packages/shared/dist/remake-limit-settings.js";
import { createTestCore } from "../helpers/core.mjs";
import { withNecessity } from "../helpers/necessity.mjs";
import { waitFor } from "../helpers/wait.mjs";

// A replan that replaces a failed Task records a lineage; Reviewer verdicts
// and Worker launches are totalled across it, and a lineage that used up a
// limit (or kept remaking without touching functional code) stops with the
// Work waiting for the Owner instead of creating another Task.

const envelope = (payload, suffix, expectedVersion = 0) => ({
  request_id: createUlid(),
  idempotency_key: `test:${suffix}:${createUlid()}`,
  expected_version: expectedVersion,
  payload,
});

const settingsWith = (overrides) => ({ ...DEFAULT_REMAKE_LIMIT_SETTINGS, ...overrides });

// The older tests check how a lineage stops, so automatic recovery is off unless a test asks for it.
async function openCore(t, agentRunner, { settings, autoRecovery = 0 } = {}) {
  const { root, db, core } = await createTestCore(t, { agentRunner: withNecessity(agentRunner), dispatcher: { tick_interval_ms: 25 } }, { prefix: "owl-remake-limits-", start: true });
  if (settings) await core.setRemakeLimitSettings(settings);
  await core.setAutoRecoverySettings({ limit: autoRecovery });
  return { db, core, root };
}

async function startWork(core, suffix) {
  const created = await core.createWork(envelope({ title: suffix, summary: "Exercise the remake limits.", size: "normal", project_id: null }, `${suffix}-create`));
  await core.startWork(created.data.work_id, envelope({ mode: "normal" }, `${suffix}-start`, created.version));
  return created.data.work_id;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const workerReport = (invocationId) => ({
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
});

const planTask = (overrides = {}) => ({ id: "T1", title: "A", type: "code", acceptance: "Done; verified by the test.", depends_on: [], required_sections: [], required_tests: [], replaces: [], review: true, ...overrides });

// A new file each call: findings on the same spot twice would go back to the Manager early (review_same_spot_repeated).
let rejectedFiles = 0;
const reviewFailed = () => reviewFailedOn(`a${rejectedFiles += 1}.txt`);
const reviewFailedOn = (file) => ({
  outcome: "failed",
  report_valid: true,
  report: { verdict: "fix_required", summary: "One correction remains.", findings: [{ severity: "major", subject: "other", file, problem: "Wrong value.", fix: "Use the right value." }], tests: { ran: false, command: "none", passed: 0, failed: 0 } },
  review: { verdict: "fix_required", summary: "One correction remains.", findings: [{ severity: "major", subject: "other", file, problem: "Wrong value.", fix: "Use the right value." }], tests: { ran: false, command: "none", passed: 0, failed: 0 } },
});

/**
 * A Manager that plans T1 and answers every replan with one new Task that
 * replaces the Task that just failed (T1, then R1, R2, ...).
 */
function lineageRunner({ workerWrites, onReplan }) {
  const state = { replans: 0, workerCalls: 0, reviewerCalls: 0 };
  return {
    state,
    runManagerPlan: async (request) => {
      const mode = request.mode ?? request.context?.mode;
      if (mode === "plan") return { outcome: "success", report_valid: true, report: { event: "work.planned", tasks: [planTask()] } };
      if (mode === "replan") {
        const failedId = state.replans === 0 ? "T1" : `R${state.replans}`;
        state.replans += 1;
        onReplan?.(state.replans);
        return { outcome: "success", report_valid: true, report: { event: "task.replanned", tasks: [planTask({ id: `R${state.replans}`, title: `A remake ${state.replans}`, replaces: [failedId] })] } };
      }
      return { outcome: "failed", message: `unexpected manager ${mode}` };
    },
    runWorker: async (request) => {
      state.workerCalls += 1;
      await workerWrites(request.context.worktree, state.workerCalls, request);
      return { outcome: "success", report_valid: true, report: workerReport(request.invocation_id) };
    },
    runReviewer: async () => {
      state.reviewerCalls += 1;
      return reviewFailed();
    },
    runAdvisor: async () => ({ reply: "" }),
  };
}

const writeFileIn = async (root, path, body) => {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), body);
};

const workState = (db, workId) => db.get("SELECT state FROM works WHERE id = ?", workId)?.state;
const lineageTasks = (db, workId) => db.all("SELECT id, manager_task_id, status, lineage_root_task_id, lineage_generation, replaces_task_ids_json FROM tasks WHERE work_id = ? ORDER BY created_at, id", workId);

test("a lineage that used up its review attempts creates no new Task and the Work waits for the Owner", async (t) => {
  // Every review fails: T1 fails after 3 verdicts; R1's first verdict makes
  // the lineage total 4 >= 4, so R1 stops without another replan.
  const runner = lineageRunner({
    workerWrites: (root, n) => writeFileIn(root, "src/feature.mjs", `export const n = ${n};\n`),
  });
  const { db, core } = await openCore(t, runner, {
    settings: settingsWith({ lineage_review_attempts: 4, lineage_worker_runs: 1000 }),
  });
  const workId = await startWork(core, "lineage-review-limit");

  assert.ok(await waitFor(() => workState(db, workId) === "judgement_waiting"), `the Work waits (state=${workState(db, workId)})`);
  await sleep(300); // a regression would keep replanning
  const tasks = lineageTasks(db, workId);
  assert.equal(runner.state.replans, 1, "the Manager replanned once, not twice");
  assert.equal(tasks.length, 2, "no third Task was created");
  assert.equal(tasks[1].status, "judgement_waiting");
  assert.equal(tasks.reduce((sum, row) => sum + db.get("SELECT total_review_attempts AS n FROM tasks WHERE id = ?", row.id).n, 0), 4, "verdicts are totalled across the lineage");

  const decision = db.get("SELECT * FROM decisions WHERE work_id = ? AND status = 'open'", workId);
  assert.ok(decision, "the reason is recorded as an open Decision for the Owner");
  assert.match(JSON.stringify(decision), /4/, "the Decision states the numbers");
});

test("a lineage that used up its Worker launches is stopped at replan time", async (t) => {
  // Per Task, three failed reviews end it; with a limit of 4 Worker runs the
  // second generation is not created after T1's 4 runs (3 reviews + Worker
  // fix rounds), or the gate stops it after the first remake.
  const runner = lineageRunner({
    workerWrites: (root, n) => writeFileIn(root, "src/feature.mjs", `export const n = ${n};\n`),
  });
  const { db, core } = await openCore(t, runner, {
    settings: settingsWith({ lineage_review_attempts: 1000, lineage_worker_runs: 3 }),
  });
  const workId = await startWork(core, "lineage-worker-limit");

  assert.ok(await waitFor(() => workState(db, workId) === "judgement_waiting"), `the Work waits (state=${workState(db, workId)})`);
  await sleep(300);
  assert.equal(runner.state.replans, 0, "the Manager was never asked to replan");
  assert.equal(lineageTasks(db, workId).length, 1, "no new Task was created");
  const decision = db.get("SELECT * FROM decisions WHERE work_id = ? AND status = 'open'", workId);
  assert.ok(decision, "the reason is recorded for the Owner");
});

test("changing the settings changes the limits, and they persist across a Core restart", async (t) => {
  const runner = lineageRunner({ workerWrites: (root, n) => writeFileIn(root, "src/feature.mjs", `export const n = ${n};\n`) });
  const { db, core, root } = await openCore(t, runner);
  assert.deepEqual(await core.getRemakeLimitSettings(), DEFAULT_REMAKE_LIMIT_SETTINGS, "no stored row means the design defaults");

  const changed = settingsWith({ lineage_review_attempts: 5, lineage_worker_runs: 6, checked_task_types: ["code"], verification_paths: ["**/spec/**"] });
  assert.deepEqual(await core.setRemakeLimitSettings(changed), changed);
  assert.deepEqual(await core.getRemakeLimitSettings(), changed);

  await core.stop({ force: true });
  const { core: reopened } = await createTestCore(t, { db, owlRoot: root, agentRunner: withNecessity(runner), dispatcher: { tick_interval_ms: 25 } }, { start: true });
  assert.deepEqual(await reopened.getRemakeLimitSettings(), changed, "the saved limits survive a restart");

  await assert.rejects(() => reopened.setRemakeLimitSettings({ ...changed, lineage_review_attempts: 0 }), /lineage_review_attempts/);
  assert.deepEqual(await reopened.getRemakeLimitSettings(), changed, "a rejected save changes nothing");
  await reopened.stop({ force: true });
});

// ---- base-sync-only generations: counted in the main totals, no limits of their own ----

test("a remake gate whose transaction fails skips the replan, tells the Owner once, and the next tick after recovery stops the lineage", async (t) => {
  const runner = lineageRunner({ workerWrites: (root, n) => writeFileIn(root, "src/feature.mjs", `export const n = ${n};\n`) });
  const { db, core } = await openCore(t, runner, { settings: settingsWith({ lineage_review_attempts: 1000, lineage_worker_runs: 3 }) });
  const warnings = [];
  const warn = console.warn;
  console.warn = (...args) => warnings.push(args.map(String).join(" "));
  const lane = core.writeLane;
  const transact = lane.transact.bind(lane);
  let broken = true;
  lane.transact = (fn) => transact((transaction) => {
    const run = transaction.run.bind(transaction);
    transaction.run = (sql, ...params) => {
      if (broken && String(sql).includes("UPDATE manager_replan_triggers")) throw new Error("gate write failed");
      return run(sql, ...params);
    };
    return fn(transaction);
  });
  t.after(() => { console.warn = warn; lane.transact = transact; });
  const workId = await startWork(core, "remake-gate-failure");
  const events = () => db.all("SELECT payload_json FROM events WHERE work_id = ? AND type = 'work.loop_gate_failed'", workId);
  const openDecision = () => db.get("SELECT * FROM decisions WHERE work_id = ? AND status = 'open'", workId);

  assert.ok(await waitFor(() => events().length === 1), "the Owner-visible event is recorded");
  await sleep(300); // several ticks keep failing the same way
  assert.equal(events().length, 1, "the same failure is not recorded again");
  assert.equal(runner.state.replans, 0, "no replan without the gate");
  assert.ok(!openDecision(), "the limit is not decided while the gate is down");
  assert.ok(JSON.parse(events()[0].payload_json).message.includes("gate write failed"));
  assert.ok(warnings.some((line) => line.includes("gate write failed")), "the error is logged");

  broken = false;
  assert.ok(await waitFor(() => openDecision()), "the kept trigger is evaluated again and the limit opens the Owner Decision");
  assert.equal(runner.state.replans, 0, "still no replan");
});

test("the remake gate hands the first Worker-launch stop to the Manager as budget_exhausted instead of opening a Decision", async (t) => {
  const triggers = [];
  const runner = lineageRunner({
    workerWrites: (root, n) => writeFileIn(root, "src/feature.mjs", `export const n = ${n};\n`),
  });
  const run = runner.runManagerPlan;
  runner.runManagerPlan = async (request) => {
    if ((request.mode ?? request.context?.mode) === "replan") triggers.push(request.trigger);
    return run(request);
  };
  const { db, core } = await openCore(t, runner, {
    autoRecovery: 2,
    settings: settingsWith({ lineage_review_attempts: 1000, lineage_worker_runs: 3 }),
  });
  const workId = await startWork(core, "gate-recovery");

  assert.ok(await waitFor(() => triggers.length >= 1), "the Manager was asked instead of the Owner");
  const t1 = db.get("SELECT id FROM tasks WHERE work_id = ? AND manager_task_id = 'T1'", workId);
  assert.deepEqual(triggers[0], { kind: "task_failed", tasks: [{ kind: "budget_exhausted", task_id: t1.id, require_different_approach: true }] });
  const first = db.all("SELECT payload_json FROM events WHERE work_id = ? AND type = 'recovery.started'", workId).map((row) => JSON.parse(row.payload_json));
  assert.equal(first[0].kind, "budget_exhausted");
  assert.equal(first[0].action, "replan_different_approach");
});

test("the first budget stop goes to the Manager as budget_exhausted, a same-approach retry is rejected, the budget is restored once, and the 3rd stop opens one Decision", async (t) => {
  const triggers = [];
  const feedbacks = [];
  let replans = 0;
  const runner = {
    runManagerPlan: async (request) => {
      const mode = request.mode ?? request.context?.mode;
      if (mode === "plan") return { outcome: "success", report_valid: true, report: { event: "work.planned", tasks: [planTask()] } };
      if (mode !== "replan") return { outcome: "failed", message: `unexpected manager ${mode}` };
      triggers.push(request.trigger);
      feedbacks.push(request.context?.previous_output_feedback ?? null);
      replans += 1;
      // The first answer retries T1 exactly as it was planned; every later one changes the context.
      const tasks = replans === 1 ? [planTask()] : [planTask({ context: `Another approach ${replans}.` })];
      return { outcome: "success", report_valid: true, report: { event: "task.replanned", tasks } };
    },
    runWorker: async (request) => {
      await writeFileIn(request.context.worktree, "src/feature.mjs", "export const f = 1;\n");
      return { outcome: "success", report_valid: true, report: workerReport(request.invocation_id) };
    },
    runReviewer: async () => reviewFailed(),
    runAdvisor: async () => ({ reply: "" }),
  };
  const { db, core } = await openCore(t, runner, {
    autoRecovery: 2,
    settings: settingsWith({ lineage_review_attempts: 3, lineage_worker_runs: 1000 }),
  });
  const workId = await startWork(core, "budget-recovery");
  const decisions = () => db.all("SELECT reason, tried FROM decisions WHERE work_id = ? AND status = 'open'", workId);
  const recoveries = () => db.all("SELECT payload_json FROM events WHERE work_id = ? AND type = 'recovery.started' ORDER BY sequence", workId).map((row) => JSON.parse(row.payload_json));

  assert.ok(await waitFor(() => replans >= 1), "the first budget stop reached the Manager");
  assert.equal(decisions().length, 0, "no Decision at the first stop");
  const t1 = db.get("SELECT id FROM tasks WHERE work_id = ? AND manager_task_id = 'T1'", workId);
  assert.deepEqual(triggers[0], { kind: "task_failed", tasks: [{ kind: "budget_exhausted", task_id: t1.id, require_different_approach: true }] });
  assert.ok(await waitFor(() => replans >= 2), "the Manager is asked again after the rejection");
  assert.equal(feedbacks[1]?.kind, "plan_rejected");
  assert.match(JSON.stringify(feedbacks[1]), /前と同じやり方です。やり方を変えてください。/u);
  assert.deepEqual(triggers[1], triggers[0], "the retry keeps the budget_exhausted trigger");

  assert.ok(await waitFor(() => decisions().length === 1), "the 3rd stop opens the Decision");
  await sleep(300);
  assert.equal(decisions().length, 1, "exactly one Decision");
  assert.match(decisions()[0].tried.split("\n")[0], /^自動で試したこと: 2回/u);
  assert.deepEqual(recoveries().filter((r) => r.kind === "budget_exhausted").map((r) => r.action), ["replan_different_approach", "replan_different_approach"]);
  const reset = JSON.parse(db.get("SELECT lineage_reset_json FROM tasks WHERE id = ?", t1.id).lineage_reset_json);
  assert.ok(reset, "the budget was given back when a replan was applied");
});

