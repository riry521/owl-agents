import assert from "node:assert/strict";
import { test } from "node:test";

import { createCore } from "../../packages/core/dist/index.js";
import {  reduceTaskInTransaction } from "../../packages/core/dist/state-reducer.js";
import { createUlid } from "../../packages/db/dist/index.js";
import { openTestDatabase } from "../helpers/db.mjs";

// A Task-scope Decision that leaves no Task able to move puts the Work in
// judgement_waiting; answering it (or resume_work) returns the Work to running.

async function setup(t, others) {
  const { root, db } = await openTestDatabase(t, { prefix: "owl-task-decision-work-" });
  const fail = async () => ({ outcome: "failed" });
  const core = createCore({
    db, version: "t", owlRoot: root, dataDir: root,
    agentRunner: { runManagerPlan: fail, runWorker: fail, runReviewer: fail, runAdvisor: fail },
  });
  t.after(async () => {
    await core.stop({ force: true }).catch(() => {});
  });
  const lane = db.createWriteLane();
  const now = new Date().toISOString();
  await lane.transact((tx) => {
    tx.run("INSERT OR IGNORE INTO owners (id, display_name, created_at, updated_at) VALUES ('owner:default', 'Owner', ?, ?)", now, now);
    tx.run(
      `INSERT INTO works (id, owner_id, project_id, title, summary, size, state, rules_json, related_work_ids_json, created_at, updated_at)
       VALUES ('W', 'owner:default', NULL, 'W', 'x', 'normal', 'running', '[]', '[]', ?, ?)`,
      now, now,
    );
    const task = (id, status) => tx.run(
      `INSERT INTO tasks (id, work_id, title, type, status, priority, context, acceptance, state_version, failure_count, same_error_count,
         review_round, worker_generation, created_at, updated_at, retry_no, manager_task_id)
       VALUES (?, 'W', ?, 'code', ?, 'normal', '', 'Done.', 0, 0, 0, 0, 0, ?, ?, 0, ?)`,
      id, id, status, now, now, id,
    );
    task("T1", "running");
    for (const [id, status] of others) task(id, status);
    tx.run("INSERT INTO task_dependencies (task_id, depends_on_task_id) VALUES ('T2', 'T1')");
  });
  const failT1 = () => lane.transact((tx) => reduceTaskInTransaction(tx, "T1", {
    event: "task.failure.classified",
    payload: { failure_class: "deterministic", error_key: "provider_failed:exit:1", retry_allowed: false },
  }));
  const state = (table, id) => db.get(`SELECT ${table === "works" ? "state" : "status"} AS s FROM ${table} WHERE id = ?`, id).s;
  return { db, core, failT1, state };
}

const envelope = (expectedVersion, payload) => ({
  request_id: createUlid(), idempotency_key: `t:${createUlid()}`, expected_version: expectedVersion, payload,
});

test("no Task can move: Work waits for judgement, retry answer resumes both", async (t) => {
  const { db, core, failT1, state } = await setup(t, [["T2", "waiting"]]);
  await failT1();
  const decision = db.get("SELECT id, scope, state_version, options_json FROM decisions WHERE work_id = 'W' AND status = 'open'");
  assert.equal(decision.scope, "task");
  assert.equal(state("tasks", "T1"), "judgement_waiting");
  assert.equal(state("works", "W"), "judgement_waiting");

  const label = JSON.parse(decision.options_json).find((o) => o.key === "retry").label;
  await core.answerDecision(decision.id, envelope(decision.state_version, { answer: label, option_key: "retry", source: "web", source_message_id: null }));
  assert.equal(state("tasks", "T1"), "ready");
  assert.equal(state("works", "W"), "running");
});

test("resume_work answers the Task-scope retry Decision of a judgement_waiting Work", async (t) => {
  const { db, core, failT1, state } = await setup(t, [["T2", "waiting"]]);
  await failT1();
  const work = db.get("SELECT state_version FROM works WHERE id = 'W'");
  await core.resumeWorkOrRetryDecision("W", envelope(work.state_version, { source: "advisor" }));
  assert.equal(state("works", "W"), "running");
  assert.equal(state("tasks", "T1"), "ready");
});

