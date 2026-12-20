import assert from "node:assert/strict";
import { test } from "node:test";

import { createUlid } from "../../packages/db/dist/index.js";
import { createTestCore, command } from "../helpers/core.mjs";

// A Decision that closes on its own — because its Work was cancelled, or
// because the Task it was blocking was superseded by a Manager replan —
// is announced as a decision.cancelled event exactly once, so a chat
// connector can tell the Owner the question no longer needs an answer.

function commandEnvelope(payload, suffix, expectedVersion = 0) {
  return command(payload, `test:${suffix}:${createUlid()}`, expectedVersion);
}

function openCore(t) {
  const agentRunner = {
    runManagerPlan: async () => { throw new Error("this test drives the Work directly and never expects a Manager call"); },
    runWorker: async () => { throw new Error("this test drives the Work directly and never expects a Worker call"); },
    runReviewer: async () => { throw new Error("this test drives the Work directly and never expects a Reviewer call"); },
  };
  return createTestCore(t, { agentRunner, max_parallel: 4, dispatcher: { tick_interval_ms: 25 } }, { prefix: "owl-decision-cancelled-", start: true });
}

/** Insert an open Decision directly, bypassing the workflow that would normally open one. */
function insertDecision(db, { workId, scope, blockedTaskIds }) {
  const decisionId = createUlid();
  db.createWriteLane().transact((tx) => {
    tx.run(
      `INSERT INTO decisions
         (id, work_id, scope, status, blocked_task_ids_json, reason, question, tried,
          current_state, options_json, recommended, allow_free_text, issuer_role, state_version, created_at)
       VALUES (?, ?, ?, 'open', ?, 'Test setup.', 'Test question.', 'Test tried.', 'Test state.', '[]', NULL, 1, 'core', 0, ?)`,
      decisionId, workId, scope, JSON.stringify(blockedTaskIds), new Date().toISOString(),
    );
    return null;
  });
  return decisionId;
}

function cancelledEvents(db, decisionId) {
  return db.all(
    "SELECT payload_json FROM events WHERE type = 'decision.cancelled' AND json_extract(payload_json, '$.decision_id') = ?",
    decisionId,
  ).map((row) => JSON.parse(row.payload_json));
}

test("cancelling a Work closes its open Decision and announces decision.cancelled exactly once", async (t) => {
  const { db, core } = await openCore(t);

  const created = await core.createWork(commandEnvelope({ title: "Cancel test", summary: "x", size: "normal", project_id: null }, "create"));
  const workId = created.data.work_id;
  const decisionId = insertDecision(db, { workId, scope: "work", blockedTaskIds: [] });

  await core.cancelWork(workId, commandEnvelope({ reason: "Owner cancelled the Work." }, "cancel", created.version));

  const decision = db.get("SELECT status FROM decisions WHERE id = ?", decisionId);
  assert.equal(decision.status, "cancelled");

  const events = cancelledEvents(db, decisionId);
  assert.equal(events.length, 1, "decision.cancelled is announced exactly once");
  assert.equal(events[0].work_id, workId);
  assert.equal(events[0].reason, "work_cancelled");

  // A retried announce (a startup backfill sweep, or a second call after a
  // crash before this session recorded the first one) must not duplicate it.
  await core.announceDecisionCancellations([decisionId]);
  await core.announceDecisionCancellations();
  assert.equal(cancelledEvents(db, decisionId).length, 1, "re-announcing an already-announced cancellation does not duplicate the event");
});

