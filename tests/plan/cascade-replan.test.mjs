import assert from "node:assert/strict";
import { copyFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { necessityFor, criteriaFor } from "../helpers/necessity.mjs";

import { openDatabase, createUlid } from "../../packages/db/dist/index.js";
import { createTestCore, command } from "../helpers/core.mjs";
import { assertOpenedOnceAfterExplanation, createExplainer } from "../helpers/decision-explanation.mjs";
import { migrationsDir } from "../helpers/paths.mjs";
import { tempDir } from "../helpers/temp.mjs";

// A Task that failed only because its dependency
// failed carries tasks.failed_by_dependency_task_id. Core hands the Manager
// and Decisions only root failures; the cascaded Task returns to waiting on
// its own once the dependency is retried or replaced, a retried Task whose
// dependency is not completed waits instead of starting, a Decision answer
// never fails on a Task with an incomplete dependency, and a second Task
// halted for the same reason joins the open Decision.

function commandEnvelope(payload, suffix, expectedVersion = 0) {
  return command(payload, `test:${suffix}:${createUlid()}`, expectedVersion);
}

async function openCore(t, agentRunnerFor, { oldMigrationsDir = null } = {}) {
  const coreOptions = {
    agentRunner: agentRunnerFor(),
    max_parallel: 4,
    dispatcher: { tick_interval_ms: 25, manager_retry_delay_ms: 1 },
  };
  if (oldMigrationsDir === null) return createTestCore(t, coreOptions, { prefix: "owl-cascade-" });
  const root = await tempDir(t, "owl-cascade-");
  const db = openDatabase(join(root, "owl.db")); // helpers-exempt: the test needs a DB migrated only up to an older schema
  db.migrate(oldMigrationsDir);
  const { core } = await createTestCore(t, { ...coreOptions, db, owlRoot: root });
  t.after(() => db.close());
  return { db, core, root };
}

const managerTask = (id, dependsOn = [], replaces = []) => ({
  id,
  title: `${id} title`,
  type: "research",
  acceptance: "Done.", necessity: necessityFor(), acceptance_criteria: criteriaFor("Done."),
  depends_on: dependsOn,
  required_sections: [], required_tests: [], wait_for: null, base_sync_only: null,
  replaces,
  context: "",
  notes: "",
  review: false,
});

function taskState(db, taskId) {
  return db.get("SELECT status, failed_by_dependency_task_id AS marker FROM tasks WHERE id = ?", taskId);
}

/** Copies the migrations older than `below` (e.g. "011") into a fresh directory. */
async function migrationsBelow(t, below) {
  const dir = await tempDir(t, "owl-cascade-migrations-");
  for (const name of (await readdir(migrationsDir)).filter((file) => file.endsWith(".sql") && file < below)) {
    await copyFile(join(migrationsDir, name), join(dir, name));
  }
  return dir;
}

async function insertLegacyWork(db, title) {
  const workId = createUlid();
  const now = new Date().toISOString();
  await db.createWriteLane().transact((tx) => {
    tx.run("INSERT OR IGNORE INTO owners (id, display_name, created_at, updated_at) VALUES ('owner:default', 'owner:default', ?, ?)", now, now);
    tx.run(
      `INSERT INTO works
         (id, owner_id, project_id, title, summary, size, state, state_version, plan_revision,
          rules_json, related_work_ids_json, created_at, updated_at)
       VALUES (?, 'owner:default', NULL, ?, 'x', 'normal', 'memo', 0, 0, ?, '[]', ?, ?)`,
      workId, title, JSON.stringify({ schema_version: "1.0.0", rules: [] }), now, now,
    );
    return null;
  });
  return workId;
}

/** Returns pre-011 cascade rows and the marker each one should carry after 012. */
async function insertBackfillRows(db) {
  const workId = await insertLegacyWork(db, "Backfill");
  const ids = {
    root: createUlid(), // root failure: latest failure event is its own classification
    marked011: createUlid(), // failed, latest event is the cascade: 011 already marks it
    paused: createUlid(), // cascaded and paused from failed: 011 skipped it (status)
    laterEvent: createUlid(), // cascaded, then an unrelated Task event: 011 skipped it (latest event)
    refailed: createUlid(), // cascaded, restored, then failed on its own: a root failure
    pausedReady: createUlid(), // paused from ready: not a failed Task
  };
  const now = new Date().toISOString();
  await db.createWriteLane().transact((tx) => {
    let sequence = tx.get("SELECT COALESCE(MAX(sequence), 0) AS n FROM events").n + 1000;
    const insertTask = (id, status, pausedFrom, managerTaskId) => tx.run(
      `INSERT INTO tasks (id, work_id, title, type, status, priority, context, acceptance, state_version, failure_count, same_error_count, review_round, worker_generation, created_at, updated_at, retry_no, manager_task_id, paused_from)
       VALUES (?, ?, ?, 'research', ?, 'normal', '', 'Done.', 0, 0, 0, 0, 0, ?, ?, 0, ?, ?)`,
      id, workId, `${managerTaskId} title`, status, now, now, managerTaskId, pausedFrom,
    );
    const insertEvent = (taskId, type, payload) => {
      sequence += 1;
      tx.run(
        `INSERT INTO events (id, sequence, idempotency_key, type, work_id, task_id, agent_run_id, payload_json, status, attempt_no, created_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 'handled', 0, ?)`,
        createUlid(), sequence, `historical:${createUlid()}`, type, workId, taskId, JSON.stringify(payload), now,
      );
    };
    const cascade = (taskId) => insertEvent(taskId, "task.dependency_failed", { task_id: taskId, failed_dependency_task_id: ids.root, reason: "dependency_failed" });
    insertTask(ids.root, "failed", null, "B1");
    insertEvent(ids.root, "task.failure.classified", { failure_class: "deterministic", error_key: "broken", retry_allowed: false });
    insertTask(ids.marked011, "failed", null, "B2");
    cascade(ids.marked011);
    insertTask(ids.paused, "paused", "failed", "B3");
    cascade(ids.paused);
    insertTask(ids.laterEvent, "failed", null, "B4");
    cascade(ids.laterEvent);
    insertEvent(ids.laterEvent, "artifact.created", { path: "notes.md" });
    insertTask(ids.refailed, "failed", null, "B5");
    cascade(ids.refailed);
    insertEvent(ids.refailed, "task.dependency_restored", { task_id: ids.refailed });
    insertEvent(ids.refailed, "task.failure.classified", { failure_class: "deterministic", error_key: "own", retry_allowed: false });
    insertTask(ids.pausedReady, "paused", "ready", "B6");
    cascade(ids.pausedReady);
    for (const id of Object.values(ids).filter((id) => id !== ids.root)) {
      tx.run("INSERT INTO task_dependencies (task_id, depends_on_task_id) VALUES (?, ?)", id, ids.root);
    }
    tx.run("UPDATE works SET state = 'paused' WHERE id = ?", workId);
    return null;
  });
  const expected = {
    [ids.root]: null,
    [ids.marked011]: ids.root,
    [ids.paused]: ids.root,
    [ids.laterEvent]: ids.root,
    [ids.refailed]: null,
    [ids.pausedReady]: null,
  };
  return { ids, expected };
}

function markers(db, taskIds) {
  return Object.fromEntries(taskIds.map((id) => [id, taskState(db, id).marker]));
}

/**
 * T1 <- T2 plan in a running Work, with T1 failed as a root failure and T2
 * cascade-failed (task.dependency_failed) through the real cascade path. The Work is not
 * registered with the driver: nothing moves until the test acts.
 */
async function seedCascade(core, db) {
  const created = await core.createWork(commandEnvelope({ title: "Cascade", summary: "x", size: "normal", project_id: null }, "create"));
  const workId = created.data.work_id;
  const [t1, t2] = await core.workflowEngine().registerPlan(workId, [managerTask("T1"), managerTask("T2", ["T1"])], "work.planned");
  await db.createWriteLane().transact((tx) => {
    tx.run("UPDATE tasks SET status = 'failed' WHERE id = ?", t1.id);
    tx.run("UPDATE works SET state = 'running', state_version = state_version + 1 WHERE id = ?", workId);
    return null;
  });
  await core.workflowEngine().cascadeFailure(workId, t1.id);
  assert.deepEqual(taskState(db, t2.id), { status: "failed", marker: t1.id }, "the cascade records the failed dependency");
  assert.deepEqual(taskState(db, t1.id), { status: "failed", marker: null }, "a root failure has no marker");
  return { workId, t1, t2 };
}

/** Start Core without driving the seeded Work (a paused Work is not registered at start). */
async function startWithoutDriving(core, db, workId) {
  await db.createWriteLane().transact((tx) => tx.run("UPDATE works SET state = 'paused' WHERE id = ?", workId));
  await core.start();
  await db.createWriteLane().transact((tx) => tx.run("UPDATE works SET state = 'running' WHERE id = ?", workId));
}

test("a Manager replan failure blocks only the root Task; retry answer resumes it and returns the cascaded dependent to waiting", async (t) => {
  const explainer = createExplainer();
  const { db, core } = await openCore(t, () => ({
    runManagerPlan: async () => ({ outcome: "failed", failure_class: "deterministic", retry_allowed: false, message: "manager unavailable" }),
    runWorker: async () => ({ outcome: "failed", failure_class: "transient", error_key: "x", retry_allowed: true, message: "x" }),
    runReviewer: async () => ({ outcome: "failed" }),
    runAdvisor: async () => ({ reply: "" }),
    runDecisionExplanation: explainer.runDecisionExplanation,
  }));
  const { workId, t1, t2 } = await seedCascade(core, db);
  await startWithoutDriving(core, db, workId);

  // Even when a caller passes every failed Task, only the root one reaches the Manager and the Decision.
  await core.triggerManagerReplan(workId, [t1.id, t2.id], { kind: "queued_failed_tasks" }, [{ task_id: t1.id, question: "please retry" }]);
  const decision = db.get("SELECT id, scope, blocked_task_ids_json AS blocked, state_version FROM decisions WHERE work_id = ? AND status = 'open'", workId);
  assert.ok(decision, "the failed replan opened a Decision");
  assert.equal(decision.scope, "task");
  assert.deepEqual(JSON.parse(decision.blocked), [t1.id]);
  assert.match(db.get("SELECT reason FROM decisions WHERE id = ?", decision.id).reason, /T1 title/, "the reason names the failed Task");
  assert.equal(taskState(db, t1.id).status, "judgement_waiting");
  assert.deepEqual(taskState(db, t2.id), { status: "failed", marker: t1.id });
  // The Manager's Decision opens without a notice; the notice follows the explanation and is emitted once.
  await assertOpenedOnceAfterExplanation(db, decision.id, explainer);
  assert.equal(explainer.requests[0].kind, "replan_failed");
  assert.equal(JSON.parse(db.get("SELECT payload_json FROM events WHERE type = 'decision.opened'").payload_json).issuer_role, "manager");

  const response = await core.answerDecision(
    decision.id,
    commandEnvelope({ answer: "もう一度実行する", option_key: "retry", source_message_id: null }, "answer", decision.state_version),
  );
  assert.equal(response.data.status, "resolved");
  assert.equal(db.get("SELECT status FROM decisions WHERE id = ?", decision.id).status, "resolved");
  assert.deepEqual(taskState(db, t1.id), { status: "ready", marker: null });
  assert.deepEqual(taskState(db, t2.id), { status: "waiting", marker: null });
});

test("an already-open Decision containing a cascaded Task can be answered after the migration", async (t) => {
  // Migrate a database to 010 only, write pre-011 rows, then run every migration.
  const oldDir = await migrationsBelow(t, "011");
  const { db, core } = await openCore(t, () => ({
    runManagerPlan: async () => ({ outcome: "failed", failure_class: "deterministic", retry_allowed: false, message: "unused" }),
    runWorker: async () => ({ outcome: "failed", failure_class: "transient", error_key: "x", retry_allowed: true, message: "x" }),
    runReviewer: async () => ({ outcome: "failed" }),
    runAdvisor: async () => ({ reply: "" }),
  }), { oldMigrationsDir: oldDir });
  assert.equal(db.all("PRAGMA table_info(tasks)").some((column) => column.name === "failed_by_dependency_task_id"), false);

  const workId = await insertLegacyWork(db, "Historical");
  const [t1, t2, t3, t4] = [createUlid(), createUlid(), createUlid(), createUlid()];
  const now = new Date().toISOString();
  const eventSequence = { value: 1000 };
  await db.createWriteLane().transact((tx) => {
    const insertTask = (id, status, managerTaskId) => tx.run(
      `INSERT INTO tasks (id, work_id, title, type, status, priority, context, acceptance, state_version, failure_count, same_error_count, review_round, worker_generation, created_at, updated_at, retry_no, manager_task_id)
       VALUES (?, ?, ?, 'research', ?, 'normal', '', 'Done.', 0, 0, 0, 0, 0, ?, ?, 0, ?)`,
      id, workId, `${managerTaskId} title`, status, now, now, managerTaskId,
    );
    const insertEvent = (taskId, type, payload) => {
      eventSequence.value += 1;
      tx.run(
        `INSERT INTO events (id, sequence, idempotency_key, type, work_id, task_id, agent_run_id, payload_json, status, attempt_no, created_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 'handled', 0, ?)`,
        createUlid(), eventSequence.value, `historical:${createUlid()}`, type, workId, taskId, JSON.stringify(payload), now,
      );
    };
    // Decision 1 blocks T1 (root) and T2 (cascaded, still failed: its last event is the cascade).
    insertTask(t1, "judgement_waiting", "T1");
    insertTask(t2, "failed", "T2");
    tx.run("INSERT INTO task_dependencies (task_id, depends_on_task_id) VALUES (?, ?)", t2, t1);
    insertEvent(t1, "task.failed", { reason: "broken" });
    insertEvent(t2, "task.dependency_failed", { task_id: t2, failed_dependency_task_id: t1, reason: "dependency_failed" });
    // T3 depends on T4 (root, judgement_waiting); T3 was cascaded and then blocked as well.
    insertTask(t4, "judgement_waiting", "T4");
    insertTask(t3, "judgement_waiting", "T3");
    tx.run("INSERT INTO task_dependencies (task_id, depends_on_task_id) VALUES (?, ?)", t3, t4);
    insertEvent(t3, "task.dependency_failed", { task_id: t3, failed_dependency_task_id: t4, reason: "dependency_failed" });
    insertEvent(t3, "decision.opened", { reason: "manager replan failed" });
    tx.run("UPDATE works SET state = 'running' WHERE id = ?", workId);
    const options = JSON.stringify([
      { key: "retry", label: "Retry", description: "Retry the Tasks." },
      { key: "cancel", label: "Cancel", description: "Cancel the Work." },
    ]);
    for (const [id, blocked] of [["decision-1", [t1, t2]], ["decision-2", [t4, t3]]]) {
      tx.run(
        `INSERT INTO decisions (id, work_id, scope, status, blocked_task_ids_json, reason, tried, current_state, options_json, recommended, allow_free_text, issuer_role, state_version, created_at)
         VALUES (?, ?, 'task', 'open', ?, ?, 'Manager replan', 'judgement_waiting', ?, NULL, 1, 'manager', 0, ?)`,
        `${id}-${workId}`, workId, JSON.stringify(blocked), `The Manager could not make a plan (${id}).`, options, now,
      );
    }
    return null;
  });

  const backfill = await insertBackfillRows(db);

  const result = db.migrate(migrationsDir);
  assert.equal(result.applied[0], "011", "the cascade backfill migration is applied");
  assert.equal(taskState(db, t2).marker, t1, "the backfill marks the cascaded failed Task");
  assert.equal(taskState(db, t1).marker, null);
  assert.equal(taskState(db, t3).marker, null, "only failed Tasks are backfilled");
  assert.deepEqual(markers(db, Object.keys(backfill.expected)), backfill.expected, "012 marks paused and later-event cascades only");

  for (const [id, root, cascaded] of [[`decision-1-${workId}`, t1, t2], [`decision-2-${workId}`, t4, t3]]) {
    const decision = db.get("SELECT state_version FROM decisions WHERE id = ?", id);
    const response = await core.answerDecision(id, commandEnvelope({ answer: "Retry", option_key: "retry", source_message_id: null }, `answer:${id}`, decision.state_version));
    assert.equal(response.data.status, "resolved");
    assert.equal(db.get("SELECT status FROM decisions WHERE id = ?", id).status, "resolved");
    assert.deepEqual(taskState(db, root), { status: "ready", marker: null });
    assert.deepEqual(taskState(db, cascaded), { status: "waiting", marker: null });
  }
});

test("the cascade marker migration corrects databases that already ran the first backfill", async (t) => {
  // Write pre-011 rows at 010, migrate to 011 (its backfill misses the paused
  // and later-event cascades), then apply 012.
  const dir010 = await migrationsBelow(t, "011");
  const dir011 = await migrationsBelow(t, "012");
  const { db } =await openCore(t, () => ({
    runManagerPlan: async () => ({ outcome: "failed", failure_class: "deterministic", retry_allowed: false, message: "unused" }),
    runWorker: async () => ({ outcome: "failed", failure_class: "transient", error_key: "x", retry_allowed: true, message: "x" }),
    runReviewer: async () => ({ outcome: "failed" }),
    runAdvisor: async () => ({ reply: "" }),
  }), { oldMigrationsDir: dir010 });
  const { ids, expected } = await insertBackfillRows(db);
  const taskIds = Object.keys(expected);

  assert.deepEqual(db.migrate(dir011).applied, ["011"]);
  assert.deepEqual(markers(db, taskIds), { ...expected, [ids.paused]: null, [ids.laterEvent]: null }, "011 alone misses the paused and later-event cascades");

  assert.equal(db.migrate(migrationsDir).applied[0], "012", "the cascade marker migration is applied");
  assert.deepEqual(markers(db, taskIds), expected, "012 gives the same markers as a DB that ran 011 and 012 together");

  assert.deepEqual(db.migrate(migrationsDir).applied, [], "all migrations are recorded once and their checksums match");
  assert.deepEqual(markers(db, taskIds), expected);
});
