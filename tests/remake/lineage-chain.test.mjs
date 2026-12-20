import assert from "node:assert/strict";
import { test } from "node:test";

import { autoRecoveryUsed, recordAutoRecoveryInTransaction } from "../../packages/core/dist/auto-recovery.js";
import { createUlid } from "../../packages/db/dist/index.js";
import { evaluateRemakeGate } from "../../packages/core/dist/remake-gate.js";
import { appendEventInTransaction, reduceTaskInTransaction } from "../../packages/core/dist/state-reducer.js";
import {
  assignReplacementLineageInTransaction,
  lineageChainIds,
  lineageGenerationCount,
  lineageReviewAttemptsExcluding,
  lineageUsage,
  parseLineageReset,
  restartLineageBudgetInTransaction,
} from "../../packages/core/dist/task-lineage.js";
import { DEFAULT_REMAKE_LIMIT_SETTINGS } from "../../packages/shared/dist/remake-limit-settings.js";
import { openTestDatabase } from "../helpers/db.mjs";

// The lineage a Task is counted against is the chain of Tasks it replaced,
// not every Task that shares a root; an Owner answer counts from 0 again.

const SETTINGS = { ...DEFAULT_REMAKE_LIMIT_SETTINGS, lineage_worker_runs: 3, lineage_review_attempts: 1000 };
// Stamps start an hour ago so the real-time stamp of a reducer commit falls between "before" and "after" (see afterReal).
const base = Date.now() - 3600_000;
let clock = 0;
const stamp = () => new Date(base + 1000 * clock++).toISOString();

async function setup(t) {
  const { db } = await openTestDatabase(t, { prefix: "owl-lineage-chain-" });
  const lane = db.createWriteLane();
  const now = stamp();
  await lane.transact((tx) => {
    tx.run("INSERT INTO owners (id, display_name, created_at, updated_at) VALUES ('owner:default', 'Owner', ?, ?)", now, now);
    tx.run(
      `INSERT INTO works (id, owner_id, project_id, title, summary, size, state, rules_json, related_work_ids_json, created_at, updated_at)
       VALUES ('W', 'owner:default', NULL, 'W', 'x', 'normal', 'running', '[]', '[]', ?, ?)`,
      now,
      now,
    );
  });
  let runs = 0;
  const api = {
    db,
    task: (id, { root: rootId = null, replaces = [], generation = 1, reviews = 0, baseSyncReviews = 0, type = "code", leadStart = null, leadRejections = 0, escalated = leadStart !== null } = {}) =>
      lane.transact((tx) =>
        tx.run(
          `INSERT INTO tasks (id, work_id, title, type, status, priority, context, acceptance, state_version, failure_count, same_error_count,
             review_round, worker_generation, created_at, updated_at, retry_no, manager_task_id, lineage_root_task_id, lineage_generation,
             replaces_task_ids_json, total_review_attempts, base_sync_review_attempts, lead_designer_start_round, lead_review_rejections, design_escalated)
           VALUES (?, 'W', ?, ?, 'failed', 'normal', '', 'Done.', 0, 0, 0, 0, 0, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id, id, type, stamp(), stamp(), id, rootId, generation, JSON.stringify(replaces), reviews, baseSyncReviews, leadStart, leadRejections, escalated ? 1 : 0,
        ),
      ),
    run: (taskId, { baseSync = 0 } = {}) =>
      lane.transact((tx) => {
        const at = stamp();
        tx.run(
          `INSERT INTO agent_runs (id, work_id, task_id, role, provider, model, status, outcome, base_sync_only, created_at, updated_at)
           VALUES (?, 'W', ?, 'worker', 'p', 'm', 'completed', 'success', ?, ?, ?)`,
          `run-${runs++}`, taskId, baseSync, at, at,
        );
      }),
    measure: (taskId, generation, paths) =>
      lane.transact((tx) =>
        tx.run(
          `INSERT INTO task_change_measurements (id, work_id, task_id, lineage_generation, task_type, measured, files_json, created_at)
           VALUES (?, 'W', ?, ?, 'code', 1, ?, ?)`,
          `m-${runs++}`, taskId, generation, JSON.stringify(paths.map((path) => ({ path, hash: path }))), stamp(),
        ),
      ),
    setStatus: (taskId, status, reviews) =>
      lane.transact((tx) => tx.run("UPDATE tasks SET status = ?, total_review_attempts = ? WHERE id = ?", status, reviews, taskId)),
    // These tests check where a lineage stops, so automatic recovery (which would hand the first stop to the Manager) is off.
    setLimits: (limits) =>
      lane.transact((tx) => {
        tx.run(
          "INSERT INTO settings (key, owner_id, schema_version, value_json, updated_at) VALUES ('remake_limits', 'owner:default', '1.0.0', ?, ?)",
          JSON.stringify({ ...DEFAULT_REMAKE_LIMIT_SETTINGS, ...limits }), stamp(),
        );
        tx.run(
          "INSERT OR REPLACE INTO settings (key, owner_id, schema_version, value_json, updated_at) VALUES ('auto_recovery', 'owner:default', '1.0.0', '{\"limit\":0}', ?)",
          stamp(),
        );
      }),
    afterReal: () => { clock += 7200; },
    reduce: (taskId, event, payload) => lane.transact((tx) => reduceTaskInTransaction(tx, taskId, { event, payload })),
    replace: (newTaskId, predecessors, restartLineage = false) => lane.transact((tx) => assignReplacementLineageInTransaction(tx, 'W', new Map([[newTaskId, predecessors]]), restartLineage)),
    restart: (taskId) => lane.transact((tx) => restartLineageBudgetInTransaction(tx, taskId, stamp())),
  };
  return api;
}

test("a one-for-one replacement chain is still totalled, including a cancelled ancestor", async (t) => {
  const { db, task, run } = await setup(t);
  await task("T1");
  await task("T2", { root: "T1", replaces: ["T1"], generation: 2 });
  await task("T3", { root: "T1", replaces: ["T2"], generation: 3 });
  await run("T1");
  await run("T2");
  await run("T3");
  assert.deepEqual(lineageChainIds(db, "T3"), ["T1", "T2", "T3"]);
  const usage = lineageUsage(db, "T3", SETTINGS);
  assert.equal(usage.worker_runs, 3);
  assert.equal(usage.generations, 3);
  assert.equal(evaluateRemakeGate(usage, SETTINGS).blocked, true);
});

test("an Owner answer counts the Task's lineage from 0 again; going over the limit again stops it", async (t) => {
  const { db, task, run, restart } = await setup(t);
  await task("T1", { reviews: 2 });
  await task("T2", { root: "T1", replaces: ["T1"], generation: 2, reviews: 2 });
  await run("T1");
  await run("T2");
  await run("T2");
  assert.equal(evaluateRemakeGate(lineageUsage(db, "T2", SETTINGS), SETTINGS).blocked, true);
  await restart("T2");
  assert.ok(parseLineageReset(db.get("SELECT lineage_reset_json AS j FROM tasks WHERE id = 'T2'").j));
  let usage = lineageUsage(db, "T2", SETTINGS);
  assert.equal(usage.worker_runs, 0);
  assert.equal(usage.review_attempts, 0);
  assert.equal(usage.generations, 1);
  assert.equal(lineageGenerationCount(db, "T2"), 1);
  assert.deepEqual(lineageChainIds(db, "T2"), ["T2"]);
  assert.deepEqual(lineageReviewAttemptsExcluding(db, "T2"), { main: -2, base_sync: 0, lead: 0 });
  assert.equal(evaluateRemakeGate(usage, SETTINGS).blocked, false, "a replan right after the answer is not stopped");
  await run("T2");
  await run("T2");
  assert.equal(evaluateRemakeGate(lineageUsage(db, "T2", SETTINGS), SETTINGS).blocked, false);
  await run("T2");
  usage = lineageUsage(db, "T2", SETTINGS);
  assert.equal(usage.worker_runs, 3);
  assert.equal(evaluateRemakeGate(usage, SETTINGS).blocked, true, "using the limit again stops it again");
});

const ANSWER = { winner_commit: true, dependencies_completed: true };
const stateOf = (db, id) => db.get("SELECT status, lineage_reset_json AS reset FROM tasks WHERE id = ?", id);
const blocked = (db, id, settings = SETTINGS) => evaluateRemakeGate(lineageUsage(db, id, settings), settings).blocked;

test("the Decision answer (decision.resolved) restarts the lineage count; using the limit again stops it", async (t) => {
  const { db, task, run, setStatus, reduce, afterReal } = await setup(t);
  await task("T1");
  await task("T2", { root: "T1", replaces: ["T1"], generation: 2 });
  await run("T1");
  await run("T2");
  await run("T2");
  await setStatus("T2", "judgement_waiting", 0);
  assert.equal(blocked(db, "T2"), true);
  await reduce("T2", "decision.resolved", ANSWER);
  afterReal();
  assert.ok(parseLineageReset(stateOf(db, "T2").reset), "the answer stored the reset");
  assert.equal(blocked(db, "T2"), false, "a replan right after the answer is not stopped");
  await run("T2");
  await run("T2");
  assert.equal(blocked(db, "T2"), false);
  await run("T2");
  assert.equal(blocked(db, "T2"), true);
});

// The automatic-recovery count: events are the only state, so it is the same after a restart.
const FAILURE = { summary: "conflict", error_key: "k", detail: "d" };

function recovery(db, input) {
  return db.createWriteLane().transact((tx) => recordAutoRecoveryInTransaction(tx, { kind: "output_format", workId: "W", action: "rerun", previousFailure: FAILURE, ...input }));
}

function workEvent(db, type, payload) {
  return db.createWriteLane().transact((tx) => appendEventInTransaction(tx, { type, idempotencyKey: `${type}:${createUlid()}`, workId: "W", taskId: null, payload }));
}

test("an Owner answer to the Decision that blocked the target, or a reopen, counts from 0 again; lineage_reset_json does not", async (t) => {
  const { db, task, restart } = await setup(t);
  await task("T1");
  await task("T2", { root: "T1", replaces: ["T1"], generation: 2 });
  const target = { kind: "task", id: "T1" };
  const decide = (id, scope, blocked) => db.createWriteLane().transact((tx) => tx.run(
    `INSERT INTO decisions (id, work_id, scope, status, blocked_task_ids_json, reason, tried, current_state, options_json, allow_free_text, issuer_role, created_at)
     VALUES (?, 'W', ?, 'resolved', ?, 'r', 't', 's', '[]', 1, 'core', ?)`, id, scope, JSON.stringify(blocked), stamp(),
  ));
  await recovery(db, { target, sourceEventId: "E1" });
  await restart("T2");
  assert.equal(autoRecoveryUsed(db, "output_format", target), 1, "restarting the lineage budget does not reset the count");
  await decide("D-other", "task", ["O"]);
  await workEvent(db, "decision.resolved", { decision_id: "D-other" });
  assert.equal(autoRecoveryUsed(db, "output_format", target), 1, "an answer to a Decision about another Task is ignored");
  await decide("D1", "task", ["T2"]);
  await workEvent(db, "decision.resolved", { decision_id: "D1" });
  assert.equal(autoRecoveryUsed(db, "output_format", target), 0, "T2 is in the lineage of T1");
  await recovery(db, { target, sourceEventId: "E2" });
  assert.equal(autoRecoveryUsed(db, "output_format", target), 1);
  await workEvent(db, "work.reopened", { work_id: "W", reason: "again" });
  assert.equal(autoRecoveryUsed(db, "output_format", target), 0);
  const workTarget = { kind: "work", id: "W" };
  await recovery(db, { target: workTarget, kind: "final_incomplete", sourceEventId: "E3" });
  await decide("D2", "work", []);
  await workEvent(db, "decision.resolved", { decision_id: "D2" });
  assert.equal(autoRecoveryUsed(db, "final_incomplete", workTarget), 0, "a Work-scope answer resets a Work target");
});

