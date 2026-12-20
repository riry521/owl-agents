import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { test } from "node:test";

import { createAgentRunner } from "../../packages/agent-runtime/dist/index.js";
import { createUlid } from "../../packages/db/dist/index.js";
import { createTestCore, command } from "../helpers/core.mjs";
import { withNecessity, necessityFor, criteriaFor } from "../helpers/necessity.mjs";
import { waitFor } from "../helpers/wait.mjs";

// A Manager replan names the failed Tasks each new Task replaces, may be
// empty, and is validated against the Work before any write. A rejected
// answer gets one repair attempt with the reasons; a second bad answer, or
// a failure while applying a valid plan, becomes an Owner Decision that
// carries the real cause and the Owner's answer, never a repeating tick
// error.

function commandEnvelope(payload, suffix, expectedVersion = 0) {
  return command(payload, `test:${suffix}:${createUlid()}`, expectedVersion);
}

/** A gate a fake Worker waits on; released before Core stops so no call hangs. */
function workerGate() {
  let release;
  const promise = new Promise((resolvePromise) => {
    release = resolvePromise;
  });
  return { promise, release: () => release() };
}

async function openCore(t, agentRunnerFor, dispatcher = {}) {
  const gate = workerGate();
  t.after(gate.release);
  return createTestCore(t, {
    agentRunner: withNecessity(agentRunnerFor({ gate })),
    max_parallel: 4,
    dispatcher: { tick_interval_ms: 25, manager_retry_delay_ms: 1, ...dispatcher },
  }, { prefix: "owl-replan-apply-" });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Run a Core call without awaiting it: once a replan applies, Core dispatches
 * the new Tasks and the dispatch waits on the gated Worker, so the call only
 * settles when the test ends. The test waits on the outcome it checks.
 */
function inBackground(promise) {
  const outcome = { settled: false, error: null };
  promise.then(
    () => { outcome.settled = true; },
    (error) => { outcome.settled = true; outcome.error = error; },
  );
  return outcome;
}

/** Tick the Work twice in the background and report any tick error. */
async function tickTwice(core, workId) {
  const first = inBackground(core.tick(workId));
  await sleep(150);
  const second = inBackground(core.tick(workId));
  await sleep(150);
  return [first.error, second.error].filter((error) => error !== null);
}

/**
 * A real agent runner (so the role contract validates every answer) whose
 * provider answers each prompt with `handler(prompt)`. Workers wait on the
 * gate: nothing a replan adds runs during the test.
 */
function gatedRunner(handler, prompts, gate) {
  const agent = createAgentRunner({
    adapter: "claude-cli/v1",
    outputLogDir: null,
    provider: {
      execute: async (request) => {
        const prompt = String(request.prompt ?? request.input ?? JSON.stringify(request));
        prompts.push(prompt);
        const out = handler(prompt, request);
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
  return {
    ...agent,
    runWorker: async () => {
      await gate.promise;
      return { outcome: "failed", failure_class: "transient", error_key: "x", retry_allowed: true, message: "x" };
    },
  };
}

function managerInput(prompt) {
  const body = prompt.split("### Manager input\n")[1];
  assert.ok(body, "prompt has a Manager input section");
  return JSON.parse(body.trim());
}

const isReplan = (prompt) => prompt.includes("This is a REPLAN");

const task = (id, { dependsOn = [], replaces = [], title = `${id} title` } = {}) => ({
  id,
  title,
  type: "code",
  necessity: necessityFor(), acceptance_criteria: criteriaFor("Done; verified by the test."),
  depends_on: dependsOn,
  context: "",
  notes: "",
  review: null,
  required_sections: [], required_tests: [], wait_for: null, base_sync_only: null,
  replaces,
});

/** A Task as the engine registers it: Core derives `acceptance` from the criteria, so a provider answer must not carry it. */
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

function insertReport(tx, workId, taskId) {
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
    createUlid(), run, JSON.stringify({ kind: "report", result: "success", work_done: `did ${taskId}` }), "0".repeat(64), now,
  );
}

/** Start Core without the driver ticking the seeded Work (a paused Work is not registered at start). */
async function startWithoutDriving(core, db, workId) {
  await db.createWriteLane().transact((tx) => tx.run("UPDATE works SET state = 'paused' WHERE id = ?", workId));
  await core.start();
  await db.createWriteLane().transact((tx) => tx.run("UPDATE works SET state = 'running' WHERE id = ?", workId));
}

/**
 * The mgr/repro2 Work: T1 completed, T2 failed (the only root failure), T3
 * cancelled (superseded earlier).
 */
async function seedRepro2(core, db) {
  const created = await core.createWork(commandEnvelope({ title: "W", summary: "x", size: "normal", project_id: null }, "create"));
  const workId = created.data.work_id;
  const ids = { t1: createUlid(), t2: createUlid(), t3: createUlid() };
  await db.createWriteLane().transact((tx) => {
    insertTask(tx, workId, { id: ids.t1, status: "completed", managerTaskId: "T1", title: "done one" });
    insertTask(tx, workId, { id: ids.t2, status: "failed", managerTaskId: "T2", title: "failed one" });
    insertTask(tx, workId, { id: ids.t3, status: "cancelled", managerTaskId: "T3", title: "old superseded" });
    insertReport(tx, workId, ids.t1);
    tx.run("UPDATE works SET state = 'running' WHERE id = ?", workId);
    return null;
  });
  return { workId, ...ids };
}

function writeState(db, workId) {
  return {
    plan_revision: db.get("SELECT plan_revision AS n FROM works WHERE id = ?", workId).n,
    tasks: db.get("SELECT COUNT(*) AS n FROM tasks WHERE work_id = ?", workId).n,
    replanned: db.get("SELECT COUNT(*) AS n FROM events WHERE work_id = ? AND type = 'task.replanned'", workId).n,
    statuses: db.all("SELECT manager_task_id AS m, status AS s FROM tasks WHERE work_id = ? ORDER BY manager_task_id", workId),
  };
}

function openDecisions(db, workId) {
  return db.all(
    "SELECT id, scope, issuer_role, blocked_task_ids_json AS blocked, reason, tried FROM decisions WHERE work_id = ? AND status = 'open'",
    workId,
  );
}

function tickFailureAlerts(db, workId) {
  return db.get(
    "SELECT COUNT(*) AS n FROM events WHERE work_id = ? AND type = 'system.alert' AND json_extract(payload_json, '$.kind') = 'workflow_tick_failed'",
    workId,
  ).n;
}

const managerTaskRow = (db, workId, managerTaskId) =>
  db.get("SELECT id, status FROM tasks WHERE work_id = ? AND manager_task_id = ?", workId, managerTaskId);

// The first (bad) answer of every mgr/repro2 scenario, in the new protocol,
// and the rule each one breaks.
const badReplans = {
  cancelledDep: { answer: { tasks: [task("N1", { dependsOn: ["T3"], required_sections: [], required_tests: [], replaces: ["T2"] })] }, error: /N1 depends on T3, which is cancelled/ },
  dupIds: {
    answer: { tasks: [task("N1", { required_sections: [], required_tests: [], replaces: ["T2"] }), task("N1", { title: "new2", required_sections: [], required_tests: [], replaces: ["T2"] })] },
    error: /Task id N1 appears more than once/,
  },
  cycle: {
    answer: { tasks: [task("N1", { dependsOn: ["N2"], required_sections: [], required_tests: [], replaces: ["T2"] }), task("N2", { dependsOn: ["N1"] })] },
    error: /dependency cycle: N\d -> N\d -> N\d/,
  },
  reuseCancelledId: {
    answer: { tasks: [task("T3", { title: "redo T3 fresh", required_sections: [], required_tests: [], replaces: ["T2"] }), task("N2", { dependsOn: ["T3"] })] },
    error: /T3 reuses the id of cancelled Task T3/,
  },
  retryCompleted: { answer: { tasks: [task("T1", { title: "T1 again revised" })] }, error: /T1 reuses the id of completed Task T1/ },
};

// A corrected answer: replace T2 with a new Task that builds on T1.
const correctedReplan = { tasks: [task("N9", { dependsOn: ["T1"], required_sections: [], required_tests: [], replaces: ["T2"] })] };

for (const [scenario, { answer, error }] of Object.entries(badReplans)) {
  test(`a bad replan answer (${scenario.replace(/([A-Z])/g, " $1").toLowerCase()}) is rejected before any write and the corrected answer applies`, async (t) => {
    const prompts = [];
    let replanCalls = 0;
    let stateAtRepair = null;
    let baseline = null;
    let workIdRef = null;
    const { db, core } = await openCore(t, ({ gate }) =>
      gatedRunner((prompt) => {
        if (!isReplan(prompt)) return "not json";
        replanCalls += 1;
        if (replanCalls === 1) return answer;
        stateAtRepair = writeState(db, workIdRef);
        return correctedReplan;
      }, prompts, gate),
    );
    const { workId, t2 } = await seedRepro2(core, db);
    workIdRef = workId;
    await startWithoutDriving(core, db, workId);
    baseline = writeState(db, workId);

    const replan = inBackground(core.triggerManagerReplan(workId, [t2], { kind: "queued_failed_tasks" }));
    await waitFor(() => managerTaskRow(db, workId, "T2").status === "cancelled" || replan.settled);
    assert.equal(replan.error, null);

    assert.equal(replanCalls, 2, "one repair attempt");
    assert.deepEqual(stateAtRepair, baseline, "nothing was written for the rejected answer");
    const replanPrompts = prompts.filter(isReplan);
    const replanInput = managerInput(replanPrompts[1]);
    assert.equal(replanInput.context.previous_output_feedback.kind, "plan_rejected");
    assert.match(replanInput.context.previous_output_feedback.errors.join(" "), error);
    assert.deepEqual(replanInput.trigger, { kind: "queued_failed_tasks" }, "the original trigger is not joined with the rejection");

    const n9 = managerTaskRow(db, workId, "N9");
    assert.ok(n9, "the corrected plan was registered");
    assert.equal(managerTaskRow(db, workId, "T2").status, "cancelled", "T2 was replaced");
    assert.deepEqual(openDecisions(db, workId), []);
    assert.deepEqual(await tickTwice(core, workId), []);
    assert.equal(tickFailureAlerts(db, workId), 0);
  });
}

test("a second bad replan answer opens one Decision listing the errors and blocking only the root failed Task", async (t) => {
  const prompts = [];
  const { db, core } = await openCore(t, ({ gate }) =>
    gatedRunner((prompt) => (isReplan(prompt) ? badReplans.cancelledDep.answer : "not json"), prompts, gate),
  );
  const { workId, t2 } = await seedRepro2(core, db);
  await startWithoutDriving(core, db, workId);
  const baseline = writeState(db, workId);

  // A plan_rejected final answer is recovered automatically twice (default limit); the third round opens the Decision.
  await core.triggerManagerReplan(workId, [t2], { kind: "queued_failed_tasks" });
  assert.equal(openDecisions(db, workId).length, 0, "no Decision on the first final rejection");
  await core.triggerManagerReplan(workId, [t2], { kind: "queued_failed_tasks" });
  await core.triggerManagerReplan(workId, [t2], { kind: "queued_failed_tasks" });

  assert.equal(prompts.filter(isReplan).length, 9);
  const decisions = openDecisions(db, workId);
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].issuer_role, "manager");
  assert.equal(decisions[0].scope, "task");
  assert.deepEqual(JSON.parse(decisions[0].blocked), [t2]);
  // The English validation message stays in the logs; the Owner reads the fact and the count, in every field.
  const shown = db.get("SELECT reason, question, current_state, tried, options_json FROM decisions WHERE id = ?", decisions[0].id);
  const everything = Object.values(shown).join("\n");
  assert.doesNotMatch(everything, /rejected twice|depends on T3|auto_recovery|criteria_relaxations/);
  assert.match(shown.tried, /検証ではじかれ/);
  assert.match(shown.tried, /3回/);
  assert.match(shown.reason, /failed one/, "the reason names the failed Task");
  const after = writeState(db, workId);
  assert.equal(after.plan_revision, baseline.plan_revision);
  assert.equal(after.tasks, baseline.tasks);
  assert.equal(after.replanned, baseline.replanned);
  assert.equal(managerTaskRow(db, workId, "T2").status, "judgement_waiting");
  assert.deepEqual(await tickTwice(core, workId), []);
  assert.equal(tickFailureAlerts(db, workId), 0, "never a tick error");
});


test("a reopened Work with an empty replan completes after the final check without a Decision", async (t) => {
  const prompts = [];
  const { db, core } = await openCore(t, ({ gate }) =>
    gatedRunner(
      (prompt) => (isReplan(prompt)
        ? { tasks: [] }
        : { verdict: { verdict: "complete", summary: "ok", missing: [], lessons: [] } }),
      prompts,
      gate,
    ),
  );
  const created = await core.createWork(commandEnvelope({ title: "W", summary: "x", size: "normal", project_id: null }, "create"));
  const workId = created.data.work_id;
  const t1 = createUlid();
  await db.createWriteLane().transact((tx) => {
    insertTask(tx, workId, { id: t1, status: "completed", managerTaskId: "T1", title: "done one" });
    insertReport(tx, workId, t1);
    tx.run("UPDATE works SET state = 'completed' WHERE id = ?", workId);
    return null;
  });
  await core.start();
  const version = db.get("SELECT state_version FROM works WHERE id = ?", workId).state_version;
  const reason = "\n  Double-check;\n  if nothing is missing just finish.\n";
  await core.reopenWork(workId, commandEnvelope({ reason }, "reopen", version));

  const state = await waitFor(() => db.get("SELECT state FROM works WHERE id = ? AND state = 'completed'", workId)?.state);
  assert.equal(state, "completed", `Work state: ${db.get("SELECT state FROM works WHERE id = ?", workId).state}`);
  const replanPrompt = prompts.find(isReplan);
  assert.ok(replanPrompt, "the reopen ran a Manager replan");
  assert.deepEqual(managerInput(replanPrompt).trigger, { kind: "owner_request", owner_replan_kind: "reopen", automatic: false, situation: "other" });
  assert.equal(managerInput(replanPrompt).context.owner_requests[0].text, reason, "the Owner's reopen reason reaches the Manager verbatim");
  assert.equal(replanPrompt.includes("minItems"), false);
  assert.equal(prompts.filter(isReplan).length, 1, "the empty answer was accepted the first time");
  assert.equal(db.get("SELECT COUNT(*) AS n FROM decisions WHERE work_id = ?", workId).n, 0);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM tasks WHERE work_id = ?", workId).n, 1, "the empty replan wrote no Task");
});

test("a failure while applying a valid replan becomes a Decision with the real cause and the Owner's answer", async (t) => {
  const prompts = [];
  const { db, core } = await openCore(t, ({ gate }) =>
    gatedRunner((prompt) => (isReplan(prompt) ? correctedReplan : "not json"), prompts, gate),
  );
  const { workId, t2 } = await seedRepro2(core, db);
  const decisionId = createUlid();
  await db.createWriteLane().transact((tx) => {
    tx.run("UPDATE works SET state = 'judgement_waiting' WHERE id = ?", workId);
    tx.run(
      `INSERT INTO decisions (id, work_id, scope, status, blocked_task_ids_json, reason, tried, current_state, options_json, recommended, allow_free_text, issuer_role, state_version, created_at)
       VALUES (?, ?, 'work', 'open', '[]', 'One or more tasks failed.', 'Core', 'judgement_waiting', '[]', NULL, 1, 'core', 0, ?)`,
      decisionId, workId, new Date().toISOString(),
    );
    return null;
  });
  core.workflowEngine().applyReplan = async () => {
    throw new Error("REGISTER-FAILURE-MARKER");
  };
  await core.start();
  await core.answerDecision(
    decisionId,
    commandEnvelope({ answer: "owner-answer-marker: replace T2", option_key: null, source_message_id: null }, "answer"),
  );

  const decision = await waitFor(() => openDecisions(db, workId).find((row) => row.issuer_role === "manager"));
  assert.ok(decision, "the apply failure opened a Manager Decision");
  assert.match(decision.tried, /REGISTER-FAILURE-MARKER/);
  assert.match(decision.tried, /owner-answer-marker: replace T2/, "the Owner's answer is not lost");
  assert.deepEqual(JSON.parse(decision.blocked), [t2]);
  assert.equal(managerInput(prompts.find(isReplan)).context.owner_requests[0].text, "owner-answer-marker: replace T2");
  await sleep(200);
  assert.equal(tickFailureAlerts(db, workId), 0, "no workflow_tick_failed alert");
  assert.equal(openDecisions(db, workId).length, 1);
});


/** Retry one failed Task with a revision that changes its type or designation, and read back its designer state. */
// Automatic recovery of a Manager call: a final quality rejection and a temporary provider error each get
// a counted wait first, and only after the limit become a Decision.

const recoveryRecords = (db, workId) =>
  db.all("SELECT payload_json FROM events WHERE work_id = ? AND type = 'recovery.started' ORDER BY sequence", workId).map((row) => JSON.parse(row.payload_json));

/** A Core whose Manager is `manage(request, callNo)`; the Work driver is not running. */
async function openStubManagerCore(t, manage) {
  const calls = [];
  const workers = [];
  const agentRunner = {
    runManagerPlan: async (request) => {
      calls.push(request);
      return manage(request, calls.length);
    },
    runWorker: async (request) => {
      workers.push(request);
      return { outcome: "failed", failure_class: "transient", error_key: "x", retry_allowed: true, message: "x" };
    },
    runReviewer: async () => ({ outcome: "failed" }),
    runAdvisor: async () => ({ reply: "" }),
  };
  const opened = await createTestCore(t, { agentRunner, max_parallel: 4, dispatcher: { tick_interval_ms: 60_000, manager_retry_delay_ms: 1 } }, { prefix: "owl-replan-recovery-" });
  return { ...opened, calls, workers };
}

const stubAnswer = (tasks) => ({ outcome: "success", report_valid: true, report: { event: "task.replanned", tasks: tasks.map((entry) => ({ ...entry, review: false })) } });
const RULE = { criterion_id: "AC1", rule: "Only changed files are checked", applies: true, reason: "AC1 is about changed files." };
const RELAX = { criterion_id: "AC1", reason: "too wide to prove", keeps: "the sample still holds" };
const loosenedPlan = (extra = {}) => ({ ...task("T2", { title: "failed one" }), acceptance: "Loosened", acceptance_criteria: criteriaFor("Loosened: verified by a lighter test."), ...extra });

// Each case: a plan with the omission, the plan that fixes it, and the text the feedback must contain.
const omissionCases = {
  "criteria_relaxations missing": {
    defect: true,
    bad: loosenedPlan(),
    good: loosenedPlan({ auto_recovery: { criteria_relaxations: [RELAX] } }),
    field: /criteria_relaxations|no entry/,
  },
  "rewrite reason (keeps) empty in criteria_relaxations": {
    defect: true,
    bad: loosenedPlan({ auto_recovery: { criteria_relaxations: [{ ...RELAX, keeps: "" }] } }),
    good: loosenedPlan({ auto_recovery: { criteria_relaxations: [RELAX] } }),
    field: /keeps/,
  },
  "reason omitted in criteria_relaxations": {
    defect: true,
    bad: loosenedPlan({ auto_recovery: { criteria_relaxations: [{ criterion_id: "AC1", keeps: RELAX.keeps }] } }),
    good: loosenedPlan({ auto_recovery: { criteria_relaxations: [RELAX] } }),
    field: /reason/,
  },
  "reason blank in criteria_relaxations": {
    defect: true,
    bad: loosenedPlan({ auto_recovery: { criteria_relaxations: [{ ...RELAX, reason: "  " }] } }),
    good: loosenedPlan({ auto_recovery: { criteria_relaxations: [RELAX] } }),
    field: /reason/,
  },
  "criteria_relaxations not a list": {
    defect: true,
    bad: loosenedPlan({ auto_recovery: { criteria_relaxations: "AC1 is loosened" } }),
    good: loosenedPlan({ auto_recovery: { criteria_relaxations: [RELAX] } }),
    field: /Task T2: .*criteria_relaxations must be a list of criterion_id, reason and keeps/,
  },
  "criterion_id missing in criteria_relaxations": {
    defect: true,
    bad: loosenedPlan({ auto_recovery: { criteria_relaxations: [{ reason: RELAX.reason, keeps: RELAX.keeps }] } }),
    good: loosenedPlan({ auto_recovery: { criteria_relaxations: [RELAX] } }),
    field: /Task T2: .*criteria_relaxations must be a list of criterion_id, reason and keeps/,
  },
  "rule_applicability empty": {
    trigger: (t2) => ({ kind: "task_failed", tasks: [{ kind: "partial_repeated", task_id: t2 }] }),
    bad: { ...task("T2", { title: "failed one" }), acceptance: "Done; verified by the test.", auto_recovery: { criteria_relaxations: [], criterion_checks: [], rule_applicability: [] } },
    good: { ...task("T2", { title: "failed one" }), acceptance: "Done; verified by the test.", auto_recovery: { criteria_relaxations: [], criterion_checks: [], rule_applicability: [RULE] } },
    field: /rule_applicability/,
  },
};

async function seedOmission(core, db, { defect }) {
  const seeded = await seedRepro2(core, db);
  await db.createWriteLane().transact((tx) => {
    tx.run("UPDATE tasks SET acceptance_criteria_json = ? WHERE id = ?", JSON.stringify(criteriaFor("Done; verified by the test.")), seeded.t2);
    if (defect) {
      const sequence = tx.get("SELECT COALESCE(MAX(sequence), 0) + 1 AS n FROM events").n;
      tx.run(
        `INSERT INTO events (id, sequence, idempotency_key, type, work_id, task_id, agent_run_id, payload_json, status, attempt_no, created_at)
         VALUES (?, ?, ?, 'task.acceptance_defect_reported', ?, ?, NULL, '{"defects":[],"reason":"cannot check the layout"}', 'handled', 0, ?)`,
        createUlid(), sequence, `defect:${createUlid()}`, seeded.workId, seeded.t2, new Date().toISOString(),
      );
    }
    return null;
  });
  return seeded;
}

for (const [name, spec] of Object.entries(omissionCases)) {
  test(`a plan with ${name} goes back to the Manager with the field named, opens no Decision before the limit and is applied once fixed`, async (t) => {
    const { db, core, calls } = await openStubManagerCore(t, (_request, n) => stubAnswer([n < 3 ? spec.bad : spec.good]));
    const { workId, t2 } = await seedOmission(core, db, spec);
    await startWithoutDriving(core, db, workId);
    const before = writeState(db, workId);

    const replan = inBackground(core.triggerManagerReplan(workId, [t2], spec.trigger?.(t2) ?? { kind: "queued_failed_tasks" }));
    await waitFor(() => calls.length >= 3 || replan.settled);

    assert.equal(calls.length, 3, "the default allows three Manager calls");
    assert.ok(!calls[0].context.previous_output_feedback);
    for (const call of calls.slice(1, 3)) {
      const feedback = call.context.previous_output_feedback;
      assert.match(JSON.stringify(feedback), spec.field, "the feedback names the missing item");
    }
    assert.deepEqual(openDecisions(db, workId), []);
    assert.equal(recoveryRecords(db, workId).length, 0, "no recovery was started before the limit");
    await waitFor(() => writeState(db, workId).plan_revision > before.plan_revision || replan.settled);
    assert.ok(writeState(db, workId).plan_revision > before.plan_revision, "only the fixed third answer was applied");
  });
}

// Regression: taskFromOutput dropped auto_recovery, so every partial_repeated recovery was sent back as having no rule_applicability.
test("the auto_recovery a provider answers reaches Core, so a partial_repeated recovery is applied on the first answer", async (t) => {
  const prompts = [];
  const agentRunner = createAgentRunner({
    adapter: "claude-cli/v1",
    outputLogDir: null,
    provider: {
      execute: async (request) => {
        const prompt = String(request.prompt);
        const replan = isReplan(prompt);
        if (replan) prompts.push(prompt);
        const stdout = replan ? JSON.stringify({ tasks: [{ ...task("T2", { title: "failed one" }), auto_recovery: { criteria_relaxations: [], criterion_checks: [], rule_applicability: [RULE] } }] }) : "not json";
        return { adapter: request.adapter, stdout, stderr: "", exit_code: 0, signal: null, format: "plain-text" };
      },
    },
  });
  const { db, core } = await createTestCore(t, { agentRunner, max_parallel: 4, dispatcher: { tick_interval_ms: 60_000, manager_retry_delay_ms: 1 } }, { prefix: "owl-replan-auto-recovery-" });
  const { workId, t2 } = await seedOmission(core, db, { defect: false });
  await startWithoutDriving(core, db, workId);
  const before = writeState(db, workId);

  const replan = inBackground(core.triggerManagerReplan(workId, [t2], { kind: "task_failed", tasks: [{ kind: "partial_repeated", task_id: t2 }] }));
  await waitFor(() => writeState(db, workId).plan_revision > before.plan_revision || prompts.length > 1 || replan.settled);

  assert.equal(replan.error, null);
  assert.equal(prompts.length, 1, "the first answer was not sent back");
  assert.ok(writeState(db, workId).plan_revision > before.plan_revision, "the plan was applied");
});

// An Owner criterion that cannot be proven inside its Task: the Manager repairs the plan first, and only a repair
// that keeps the Owner's wish is applied. Only provider.execute is fake; Core, the plan checks, the DB and git are real.

const WISH = "Every service can write and delete a representative item.";
const WHY = "Deleting needs the shared API that another Task builds.";
const WHOLE = "Each service writes and deletes a representative item through its own command.";
const NARROW = "Each service writes a representative item through its own command.";
const REST = "Each service deletes a representative item through its own command.";
const MANAGER_ORIGIN = { kind: "manager", source: null, quote: "" };
const OWNER_ORIGIN = { kind: "owner", source: "summary", quote: WISH };
const wishCriterion = (id, text, extra = {}) => ({
  id, text, check: "node --test tests/commands.test.mjs", serves: "the request", if_omitted: "the request is not met",
  check_weight: "light", weight_reason: "", outside_state: "", kind: "work_check", requirement: "required", origin: OWNER_ORIGIN, ...extra,
});
const wishTask = (id, criteria, { dependsOn = [], relaxations = [] } = {}) => ({
  ...task(id, { dependsOn }),
  review: false,
  acceptance_criteria: criteria,
  auto_recovery: { criteria_relaxations: relaxations, criterion_checks: [], rule_applicability: [] },
});

const workerAnswer = (invocationId, unverifiable) => ({
  kind: "report", schema_version: "1.1.0", invocation_id: invocationId,
  result: unverifiable ? "partial" : "success",
  work_done: "Implemented.",
  delegation: { decomposition: "kept together", delegated: [], own_subagents_used: false, tool_subagents: [], retained: [] },
  changes: [],
  verification: {
    status: unverifiable ? "blocked" : "passed",
    method: "Ran the tests.",
    acceptance: [{ criterion_id: "AC1", status: unverifiable ? "unverifiable" : "passed", evidence: "node --test", unverifiable_reason: unverifiable ? WHY : null, shortfall_reason: null }],
    checks: [{ name: "test-run: node --test tests/commands.test.mjs", status: "passed", evidence: "passed" }],
    integration_check: null,
  },
  remaining_issues: [], next_action: "none", needs_replanning: false, question_for_manager: null,
  skills_used: [], skill_proposals: [], pending_process: null, external_blocker: null,
});

/**
 * A Core whose provider plans `tasks`, answers the n-th replan with `replans[n]` and lets every Worker pass
 * except where `unverifiable(managerTaskId, runNo)` says so; `beforeReport` holds a Worker's answer back.
 */
async function openWishCore(t, { tasks, replans, unverifiable, beforeReport = async () => {} }) {
  const seen = { prompts: [], runs: [], db: null };
  const answer = async (request) => {
    const prompt = String(request.prompt);
    if (request.role === "worker") {
      const row = seen.db.get("SELECT manager_task_id AS m FROM tasks WHERE id = ?", basename(request.cwd));
      const runNo = seen.runs.filter((run) => run.task === row.m).length + 1;
      seen.runs.push({ task: row.m, statuses: Object.fromEntries(seen.db.all("SELECT manager_task_id AS m, status AS s FROM tasks").map((r) => [r.m, r.s])) });
      await beforeReport(row.m, runNo);
      await writeFile(join(request.cwd, `${row.m}-${runNo}.txt`), "done\n");
      return workerAnswer(request.invocation_id, unverifiable(row.m, runNo));
    }
    if (isReplan(prompt)) {
      seen.prompts.push(prompt);
      const next = replans[Math.min(seen.prompts.length, replans.length) - 1];
      return typeof next === "function" ? next() : next;
    }
    if (seen.runs.length === 0) return { tasks };
    return { verdict: { verdict: "complete", summary: "ok", missing: [], lessons: [] } };
  };
  const agentRunner = createAgentRunner({
    adapter: "claude-cli/v1",
    outputLogDir: null,
    provider: {
      execute: async (request) => ({ adapter: request.adapter, stdout: JSON.stringify(await answer(request)), stderr: "", exit_code: 0, signal: null, format: "plain-text" }),
    },
  });
  const { db, core } = await createTestCore(t, { agentRunner, max_parallel: 4, dispatcher: { tick_interval_ms: 25, manager_retry_delay_ms: 1 } }, { prefix: "owl-wish-", start: true });
  seen.db = db;
  const created = await core.createWork(commandEnvelope({ title: "W", summary: `依頼: Build the service commands.\n\n受け入れ条件:\n- ${WISH}`, size: "normal", project_id: null }, "wish-create"));
  const workId = created.data.work_id;
  await core.startWork(workId, commandEnvelope({ mode: "normal" }, "wish-start", created.version));
  return { db, core, workId, seen };
}

const wishState = (db, workId) => JSON.stringify({
  work: db.get("SELECT state FROM works WHERE id = ?", workId),
  tasks: db.all("SELECT manager_task_id AS m, status AS s FROM tasks WHERE work_id = ?", workId),
  decisions: db.all("SELECT reason, tried FROM decisions WHERE work_id = ?", workId),
  events: db.all("SELECT type, payload_json FROM events WHERE work_id = ? AND type IN ('system.alert', 'manager.plan_rejected', 'recovery.started')", workId),
});
const storedCriteria = (db, workId, managerTaskId) =>
  JSON.parse(db.get("SELECT acceptance_criteria_json AS j FROM tasks WHERE work_id = ? AND manager_task_id = ?", workId, managerTaskId).j);
const countOf = (db, workId, type) => db.get("SELECT COUNT(*) AS n FROM events WHERE work_id = ? AND type = ?", workId, type).n;
const taskDecisionCount = (db, workId) =>
  db.get("SELECT COUNT(*) AS n FROM decisions WHERE work_id = ? AND status = 'open' AND blocked_task_ids_json != '[]'", workId).n;
/** Wait without throwing, so the assertion that follows can print the state it found. */
const settle = (read) => waitFor(read, { timeoutMs: 30_000 }).catch(() => null);

test("an unverifiable Owner criterion is repaired by moving the unprovable part to a later Task, with no Decision", async (t) => {
  const repair = {
    tasks: [
      // The Manager marks both halves as its own; Core must give them the Owner's origin back.
      wishTask("T7", [wishCriterion("AC1", NARROW, { origin: MANAGER_ORIGIN })], {
        relaxations: [{ criterion_id: "AC1", reason: WHY, keeps: "Writing is checked here and deleting in the later Task.", moved_to: [{ task_id: "T8", criterion_id: "AC1" }] }],
      }),
      wishTask("T8", [wishCriterion("AC1", REST, { origin: MANAGER_ORIGIN })], { dependsOn: ["T7", "T6"] }),
    ],
  };
  const { db, workId, seen } = await openWishCore(t, {
    tasks: [wishTask("T6", [wishCriterion("AC1", "The shared API command exists.", { origin: MANAGER_ORIGIN })]), wishTask("T7", [wishCriterion("AC1", WHOLE)])],
    replans: [repair],
    unverifiable: (id, runNo) => id === "T7" && runNo === 1,
  });

  await settle(() => db.get("SELECT state FROM works WHERE id = ?", workId).state === "completed");
  assert.equal(db.get("SELECT state FROM works WHERE id = ?", workId).state, "completed", wishState(db, workId));
  assert.equal(db.get("SELECT COUNT(*) AS n FROM decisions WHERE work_id = ?", workId).n, 0);
  assert.equal(countOf(db, workId, "recovery.started"), 1);
  const [narrowed] = storedCriteria(db, workId, "T7");
  assert.deepEqual([narrowed.text, narrowed.origin], [NARROW, OWNER_ORIGIN]);
  const [moved] = storedCriteria(db, workId, "T8");
  assert.deepEqual([moved.text, moved.kind, moved.requirement, moved.origin], [REST, "work_check", "required", OWNER_ORIGIN]);
  const dependsOn = db.all(
    `SELECT d.manager_task_id AS m FROM task_dependencies e JOIN tasks t ON t.id = e.task_id JOIN tasks d ON d.id = e.depends_on_task_id
      WHERE t.work_id = ? AND t.manager_task_id = 'T8' ORDER BY m`, workId).map((row) => row.m);
  assert.deepEqual(dependsOn, ["T6", "T7"]);
  const later = seen.runs.find((run) => run.task === "T8");
  assert.deepEqual([later.statuses.T6, later.statuses.T7], ["completed", "completed"]);
  const relaxed = JSON.parse(db.get("SELECT payload_json FROM events WHERE work_id = ? AND type = 'criteria.relaxed'", workId).payload_json);
  const laterId = db.get("SELECT id FROM tasks WHERE work_id = ? AND manager_task_id = 'T8'", workId).id;
  assert.deepEqual([relaxed.method, relaxed.owner_criterion, relaxed.moved_to], ["later_task", true, [{ task_id: laterId, criterion_id: "AC1" }]]);
});

// A Manager that first lowers the Owner's required criterion to a goal, then asks the Owner instead.
const DETAIL = "Deleting cannot be checked without dropping it from what you asked.";
const lowered = {
  tasks: [wishTask("T1", [wishCriterion("AC1", WHOLE, { requirement: "goal" })], { relaxations: [{ criterion_id: "AC1", reason: WHY, keeps: "It is still wanted." }] })],
};
const askOwner = { tasks: [], task_actions: [], owner_needed: [{ task_id: "T1", criterion_id: "AC1", cause: "wish_lost", detail: DETAIL, owner_quote: "" }] };

function assertOwnerAsked(db, workId, seen) {
  assert.equal(taskDecisionCount(db, workId), 1, wishState(db, workId));
  const decision = db.get("SELECT blocked_task_ids_json AS blocked, reason, current_state, explanation_json FROM decisions WHERE work_id = ? AND blocked_task_ids_json != '[]'", workId);
  const row = db.get("SELECT id, status FROM tasks WHERE work_id = ? AND manager_task_id = 'T1'", workId);
  assert.equal(row.status, "judgement_waiting");
  assert.deepEqual(JSON.parse(decision.blocked), [row.id]);
  assert.equal(JSON.parse(decision.explanation_json).kind, "criteria_unverifiable");
  const text = `${decision.reason}\n${decision.current_state}`;
  assert.ok(text.includes(WISH) && text.includes(DETAIL), text);
  const [kept] = storedCriteria(db, workId, "T1");
  assert.deepEqual([kept.text, kept.requirement, kept.origin], [WHOLE, "required", OWNER_ORIGIN]);
  assert.equal(countOf(db, workId, "criteria.relaxed"), 0);
  assert.equal(seen.prompts.length, 2, "the lowered answer was sent back");
}

test("a repair that lowers the Owner's required criterion is not applied, and the Owner is asked with their own words", async (t) => {
  const { db, workId, seen } = await openWishCore(t, {
    tasks: [wishTask("T1", [wishCriterion("AC1", WHOLE)])],
    replans: [lowered, askOwner],
    unverifiable: () => true,
  });
  await settle(() => taskDecisionCount(db, workId) > 0);
  assertOwnerAsked(db, workId, seen);
});

test("an answer about another Task does not let the replan lower the Owner's criterion of a Task with a defect", async (t) => {
  const gate = workerGate();
  t.after(gate.release);
  const { db, core, workId, seen } = await openWishCore(t, {
    tasks: [wishTask("T1", [wishCriterion("AC1", WHOLE)])],
    replans: [lowered, askOwner],
    unverifiable: () => true,
    beforeReport: () => gate.promise,
  });
  await waitFor(() => seen.runs.length === 1);
  const other = await core.openDecision(commandEnvelope({
    work_id: workId, scope: "work", blocked_task_ids: [], reason: "Another Task needs a word.", question: "Go on?",
    current_state: "x", tried: "x", options: [{ key: "go", label: "Go", description: "Go on." }, { key: "stop", label: "Stop", description: "Stop." }],
    recommended: "go", allow_free_text: true, issuer_role: "core", blocks_work: true,
  }, "other-open"));
  gate.release();
  await waitFor(() => db.get("SELECT status FROM tasks WHERE work_id = ? AND manager_task_id = 'T1'", workId).status === "failed");
  assert.equal(seen.prompts.length, 0, "the Work waits for the Owner");
  inBackground(core.answerDecision(other.data.decision_id, commandEnvelope({ answer: "Rename the output file of the other Task.", option_key: null, source_message_id: null }, "other-answer", other.version)));

  await settle(() => taskDecisionCount(db, workId) > 0);
  assertOwnerAsked(db, workId, seen);
});

test("a later Owner instruction cannot narrow a moved criterion unless the Owner's own words drop it", async (t) => {
  const gate = workerGate();
  t.after(gate.release);
  const DROP = "Stop checking deletion.";
  const HELP = "Each command prints its help.";
  const repair = {
    tasks: [
      wishTask("T7", [wishCriterion("AC1", NARROW)], {
        relaxations: [{ criterion_id: "AC1", reason: WHY, keeps: "Writing here, deleting later.", moved_to: [{ task_id: "T8", criterion_id: "AC1" }] }],
      }),
      wishTask("T8", [wishCriterion("AC1", REST)], { dependsOn: ["T7"] }),
    ],
  };
  const revisedT8 = (text, extra) => wishTask("T8", [wishCriterion("AC1", text, extra)], { dependsOn: ["T7"] });
  let state = null;
  let afterRejection = null;
  const { db, core, workId, seen } = await openWishCore(t, {
    tasks: [wishTask("T7", [wishCriterion("AC1", WHOLE)])],
    replans: [
      repair,
      { tasks: [revisedT8("One service deletes a representative item through its own command.")] },
      () => {
        afterRejection = storedCriteria(state.db, state.workId, "T8");
        return {
          tasks: [revisedT8(HELP, { origin: MANAGER_ORIGIN })],
          owner_needed: [{ task_id: "T8", criterion_id: "AC1", cause: "wish_lost", detail: "The Owner dropped it.", owner_quote: DROP }],
        };
      },
    ],
    unverifiable: (id, runNo) => id === "T7" && runNo === 1,
    beforeReport: (id, runNo) => (id === "T8" && runNo === 1 ? gate.promise : undefined),
  });
  state = { db, workId };
  await waitFor(() => seen.runs.some((run) => run.task === "T8"), { timeoutMs: 30_000 });
  const { state_version: version } = db.get("SELECT state_version FROM works WHERE id = ?", workId);
  inBackground(core.postWorkInstruction(workId, commandEnvelope({ body: `${DROP} Print help instead.` }, "wish-instruction", version)));

  // The stub provider ignores the stop, so the interrupted Worker has to answer before the replan can start.
  await waitFor(() => countOf(db, workId, "task.interrupted") === 1);
  gate.release();

  const dropped = () => db.all("SELECT payload_json AS j FROM events WHERE work_id = ? AND type = 'criteria.relaxed'", workId)
    .map((row) => JSON.parse(row.j)).filter((payload) => payload.method === "dropped_by_owner");
  await settle(() => dropped().length > 0);
  assert.deepEqual(afterRejection?.map((c) => [c.text, c.requirement, c.origin]), [[REST, "required", OWNER_ORIGIN]], wishState(db, workId));
  assert.deepEqual(dropped().map((p) => [p.original.text, p.owner_quote]), [[REST, DROP]], wishState(db, workId));
  assert.equal(storedCriteria(db, workId, "T8")[0].text, HELP);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM decisions WHERE work_id = ?", workId).n, 0);
});

/** One automatic replan whose stub Manager answers `first`, then `fixed`; `seen` is the state each Manager call found. */
// A whole-suite criterion is Core's job at the end of the Work: a replan's Tasks reach the DB and the Worker without it.

