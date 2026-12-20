import assert from "node:assert/strict";
import { test } from "node:test";

import { createAgentRunner } from "../../packages/agent-runtime/dist/index.js";
import { createUlid } from "../../packages/db/dist/index.js";
import { createTestCore, command } from "../helpers/core.mjs";
import { withNecessity, necessityFor, criteriaFor } from "../helpers/necessity.mjs";
import { waitFor } from "../helpers/wait.mjs";
import { queueManagerTrigger, readManagerTrigger,setManagerTriggerStatus } from "../../packages/core/dist/replan-queue-store.js";

// A validated Manager replan is applied in ONE WriteLane
// transaction that re-checks the Work state, the plan revision and every
// root Task's status after the (minutes-long) Manager call. A pause, cancel
// or plan change in the meantime writes nothing and requeues the replan; a
// failure half-way through the apply writes nothing and becomes a Decision
// with the real cause. A retried Task's depends_on replaces its dependencies
// and is validated like a new Task's.

function commandEnvelope(payload, suffix, expectedVersion = 0) {
  return command(payload, `test:${suffix}:${createUlid()}`, expectedVersion);
}

function deferred() {
  let resolveIt;
  const promise = new Promise((r) => {
    resolveIt = r;
  });
  return { promise, resolve: () => resolveIt() };
}

function inBackground(promise) {
  const outcome = { settled: false, error: null };
  promise.then(
    () => { outcome.settled = true; },
    (error) => { outcome.settled = true; outcome.error = error; },
  );
  return outcome;
}

/**
 * Core with a real agent runner (so the role contract validates every
 * answer) whose provider answers each prompt with `await handler(prompt)`.
 * Workers wait on a gate released at teardown: nothing a replan adds runs.
 */
async function openCore(t, handler) {
  const gate = deferred();
  t.after(() => gate.resolve());
  const prompts = [];
  const agent = createAgentRunner({
    adapter: "claude-cli/v1",
    outputLogDir: null,
    provider: {
      execute: async (request) => {
        const prompt = String(request.prompt ?? request.input ?? JSON.stringify(request));
        prompts.push(prompt);
        const out = await handler(prompt);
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
  const agentRunner = {
    ...agent,
    runWorker: async () => {
      await gate.promise;
      return { outcome: "failed", failure_class: "transient", error_key: "x", retry_allowed: true, message: "x" };
    },
  };
  const { db, core } = await createTestCore(t, {
    agentRunner: withNecessity(agentRunner),
    max_parallel: 4,
    dispatcher: { tick_interval_ms: 25, manager_retry_delay_ms: 1 },
  }, { prefix: "owl-replan-atomic-" });
  return { db, core, prompts };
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

function insertTask(tx, workId, { id, status, managerTaskId, failedBy = null }) {
  const now = new Date().toISOString();
  tx.run(
    `INSERT INTO tasks
       (id, work_id, title, type, status, priority, context, acceptance,
        state_version, failure_count, same_error_count, review_round, worker_generation,
        created_at, updated_at, retry_no, manager_task_id, failed_by_dependency_task_id)
     VALUES (?, ?, ?, 'code', ?, 'normal', '', 'Done.', 0, 0, 0, 0, 0, ?, ?, 0, ?, ?)`,
    id, workId, `${managerTaskId} title`, status, now, now, managerTaskId, failedBy,
  );
}

function insertTrigger(tx, taskId, status = "queued") {
  const now = new Date().toISOString();
  queueManagerTrigger(tx, taskId, { question: null, question_only: false }, now);
  if (status !== "queued") setManagerTriggerStatus(tx, taskId, status, now);
}

const markerStatus = (db, taskId) =>
  readManagerTrigger(db, taskId)?.status ?? null;

/**
 * T1 completed, T5 completed, T2 failed (the only root failure, depends on
 * T1), T3 cascade-failed because of T2 (depends on T2). T2 has a queued
 * Manager trigger.
 */
async function seedWork(core, db) {
  const created = await core.createWork(commandEnvelope({ title: "W", summary: "x", size: "normal", project_id: null }, "create"));
  const workId = created.data.work_id;
  const ids = { t1: createUlid(), t2: createUlid(), t3: createUlid(), t5: createUlid() };
  await db.createWriteLane().transact((tx) => {
    insertTask(tx, workId, { id: ids.t1, status: "completed", managerTaskId: "T1" });
    insertTask(tx, workId, { id: ids.t5, status: "completed", managerTaskId: "T5" });
    insertTask(tx, workId, { id: ids.t2, status: "failed", managerTaskId: "T2" });
    insertTask(tx, workId, { id: ids.t3, status: "failed", managerTaskId: "T3", failedBy: ids.t2 });
    tx.run("INSERT INTO task_dependencies (task_id, depends_on_task_id) VALUES (?, ?)", ids.t2, ids.t1);
    tx.run("INSERT INTO task_dependencies (task_id, depends_on_task_id) VALUES (?, ?)", ids.t3, ids.t2);
    insertTrigger(tx, ids.t2);
    tx.run("UPDATE works SET state = 'running' WHERE id = ?", workId);
    return null;
  });
  return { workId, ...ids };
}

/** Start Core without the driver ticking the seeded Work. */
async function startWithoutDriving(core, db, workId) {
  await db.createWriteLane().transact((tx) => tx.run("UPDATE works SET state = 'paused' WHERE id = ?", workId));
  await core.start();
  await db.createWriteLane().transact((tx) => tx.run("UPDATE works SET state = 'running' WHERE id = ?", workId));
}

function writeState(db, workId) {
  return {
    plan_revision: db.get("SELECT plan_revision AS n FROM works WHERE id = ?", workId).n,
    tasks: db.all("SELECT id, status, title FROM tasks WHERE work_id = ? ORDER BY id", workId),
    edges: db.all(
      "SELECT task_id, depends_on_task_id FROM task_dependencies WHERE task_id IN (SELECT id FROM tasks WHERE work_id = ?) ORDER BY 1, 2",
      workId,
    ),
    replan_events: db.get(
      "SELECT COUNT(*) AS n FROM events WHERE work_id = ? AND type IN ('task.replanned', 'task.superseded', 'task.dependency_restored')",
      workId,
    ).n,
  };
}

const workVersion = (db, workId) => db.get("SELECT state_version FROM works WHERE id = ?", workId).state_version;
const managerTaskRow = (db, workId, managerTaskId) =>
  db.get("SELECT id, status FROM tasks WHERE work_id = ? AND manager_task_id = ?", workId, managerTaskId);
const managerDecisions = (db, workId) =>
  db.all("SELECT id, blocked_task_ids_json AS blocked, tried FROM decisions WHERE work_id = ? AND status = 'open' AND issuer_role = 'manager'", workId);

// Replace T2 with N9 (builds on T1).
const replaceT2 = { tasks: [task("N9", { dependsOn: ["T1"], required_sections: [], required_tests: [], replaces: ["T2"] })] };

test("a pause during the Manager replan call applies nothing, requeues the trigger, and the replan runs again after resume", async (t) => {
  const entered = deferred();
  const release = deferred();
  let replanCalls = 0;
  const { db, core } = await openCore(t, async (prompt) => {
    if (!isReplan(prompt)) return "not json";
    replanCalls += 1;
    if (replanCalls === 1) {
      entered.resolve();
      await release.promise;
    }
    return replaceT2;
  });
  const { workId, t2 } = await seedWork(core, db);
  await startWithoutDriving(core, db, workId);
  const baseline = writeState(db, workId);

  const replan = inBackground(core.triggerManagerReplan(workId, [t2], { kind: "queued_failed_tasks" }));
  await entered.promise;
  assert.equal(markerStatus(db, t2), "attempted");
  await core.pauseWork(workId, commandEnvelope({ reason: "break" }, "pause", workVersion(db, workId)));
  const paused = writeState(db, workId);
  release.resolve();
  await waitFor(() => replan.settled);
  assert.equal(replan.error, null);

  assert.deepEqual(writeState(db, workId), paused, "nothing was applied after the pause");
  assert.equal(managerTaskRow(db, workId, "N9"), undefined);
  assert.equal(paused.plan_revision, baseline.plan_revision);
  assert.equal(markerStatus(db, t2), "queued", "the trigger is back to queued");
  assert.deepEqual(managerDecisions(db, workId), [], "no Decision");

  await core.resumeWork(workId, commandEnvelope({}, "resume", workVersion(db, workId)));
  await waitFor(() => managerTaskRow(db, workId, "N9") && managerTaskRow(db, workId, "T2").status === "cancelled");
  assert.equal(replanCalls, 2, "the Manager was asked again after resume");
  assert.ok(managerTaskRow(db, workId, "N9"), "the second replan applied");
  assert.equal(managerTaskRow(db, workId, "T2").status, "cancelled");
  assert.equal(db.get("SELECT plan_revision AS n FROM works WHERE id = ?", workId).n, baseline.plan_revision + 1, "one plan_revision bump");
  assert.equal(markerStatus(db, t2), "attempted");
  assert.deepEqual(managerDecisions(db, workId), []);
});

test("a root Task whose status changed during the Manager call aborts the apply as stale and requeues it", async (t) => {
  const { db, core } = await openCore(t, (prompt) => (isReplan(prompt) ? replaceT2 : "not json"));
  const { workId, t2 } = await seedWork(core, db);
  await startWithoutDriving(core, db, workId);
  const engine = core.workflowEngine();
  const original = engine.applyReplan.bind(engine);
  const abortCodes = [];
  let before = null;
  engine.applyReplan = async (...args) => {
    await db.createWriteLane().transact((tx) => tx.run("UPDATE tasks SET status = 'judgement_waiting' WHERE id = ?", t2));
    before = writeState(db, workId);
    try {
      return await original(...args);
    } catch (error) {
      abortCodes.push(error.code);
      throw error;
    }
  };

  await core.triggerManagerReplan(workId, [t2], { kind: "queued_failed_tasks" });

  assert.deepEqual(abortCodes, ["replan_plan_stale"]);
  assert.deepEqual(writeState(db, workId), before, "the apply wrote nothing");
  assert.deepEqual(managerDecisions(db, workId), []);
  assert.equal(markerStatus(db, t2), "queued", "requeued; the tick replays it only while T2 is still failed");
});

test("a failure half-way through the apply leaves no partial writes and opens a Decision with the real cause", async (t) => {
  const { db, core } = await openCore(t, (prompt) => (isReplan(prompt) ? replaceT2 : "not json"));
  const { workId, t2 } = await seedWork(core, db);
  await startWithoutDriving(core, db, workId);
  const baseline = writeState(db, workId);
  // The supersession step (after the new Task rows are inserted) throws.
  const lane = db.createWriteLane();
  await lane.transact((tx) => tx.run(`CREATE TRIGGER wp8_fail_supersede BEFORE UPDATE OF status ON tasks
    WHEN NEW.status = 'cancelled' AND NEW.id = '${t2}'
    BEGIN SELECT RAISE(ABORT, 'SUPERSEDE-FAILURE-MARKER'); END`));

  await core.triggerManagerReplan(workId, [t2], { kind: "queued_failed_tasks" });
  await lane.transact((tx) => tx.run("DROP TRIGGER wp8_fail_supersede"));

  const after = writeState(db, workId);
  assert.equal(managerTaskRow(db, workId, "N9"), undefined, "no new Task row");
  assert.equal(after.tasks.length, baseline.tasks.length);
  assert.equal(after.plan_revision, baseline.plan_revision, "plan_revision unchanged");
  assert.deepEqual(after.edges, baseline.edges);
  assert.equal(after.replan_events, baseline.replan_events, "no replan events");
  const decisions = managerDecisions(db, workId);
  assert.equal(decisions.length, 1, "the apply error became a Decision");
  assert.match(decisions[0].tried, /SUPERSEDE-FAILURE-MARKER/);
  assert.deepEqual(JSON.parse(decisions[0].blocked), [t2]);
  assert.equal(managerTaskRow(db, workId, "T2").status, "judgement_waiting");
  assert.equal(managerTaskRow(db, workId, "T3").status, "failed", "the cascaded dependent was not restored");
});
