import assert from "node:assert/strict";
import { test } from "node:test";

import { createUlid } from "../../packages/db/dist/index.js";
import { command as commandEnvelope, createTestCore } from "../helpers/core.mjs";
import { withNecessity } from "../helpers/necessity.mjs";
import { waitFor } from "../helpers/wait.mjs";
import { readOwnerReplan } from "../../packages/core/dist/replan-queue-store.js";

// The test names below were numbered audit items (1 to 8); the numbers are dropped from the names.

/** A Core on a fresh migrated DB; pass { db, owlRoot } in shared to build a restarted Core on the same files. */
function newCore(t, agentRunner, dispatcher = {}, shared = {}) {
  return createTestCore(t, { agentRunner: withNecessity(agentRunner), version: "test", dispatcher: { tick_interval_ms: 25, ...dispatcher }, ...shared }, { prefix: "owl-audit-" });
}

function insertTask(transaction, workId, { id, status, managerTaskId, title, failureCount = 0, type = "code" }) {
  const now = new Date().toISOString();
  transaction.run(
    `INSERT INTO tasks
       (id, work_id, title, type, status, priority, context, acceptance,
        state_version, failure_count, same_error_count, review_round, worker_generation,
        created_at, updated_at, retry_no, manager_task_id)
     VALUES (?, ?, ?, ?, ?, 'normal', '', 'Done.', 0, ?, 0, 0, 0, ?, ?, 0, ?)`,
    id, workId, title, type, status, failureCount, now, now, managerTaskId,
  );
}

const transientWorkerFailure = async () => ({
  outcome: "failed",
  failure_class: "transient",
  error_key: "test_transient_stop",
  retry_allowed: true,
  message: "stop here",
});

test("an Owner answer queued for a replan survives a Core restart", async (t) => {
  const prompts = [];
  const agentRunner = {
    runManagerPlan: async (request) => {
      if (request.mode === "replan") {
        prompts.push(request);
        return { outcome: "success", report_valid: true, report: { event: "task.replanned", tasks: [{ id: "T9", title: "Replacement", type: "code", acceptance: "Done; verified by the test.", depends_on: [], required_sections: [], required_tests: [], replaces: ["T1"] }] } };
      }
      return { outcome: "failed", message: "unexpected" };
    },
    runWorker: transientWorkerFailure,
    runReviewer: async () => ({ outcome: "failed" }),
    runAdvisor: async () => ({ reply: "" }),
  };
  const { root, db, core: first } = await newCore(t, agentRunner);
  const created = await first.createWork(commandEnvelope({ title: "Restart replan", summary: "x", size: "normal", project_id: null }, "restart-create"));
  const workId = created.data.work_id;
  const failedId = createUlid();
  const decisionId = createUlid();
  await db.createWriteLane().transact((transaction) => {
    insertTask(transaction, workId, { id: failedId, status: "failed", managerTaskId: "T1", title: "Original" });
    transaction.run("UPDATE works SET state = 'judgement_waiting' WHERE id = ?", workId);
    transaction.run(
      `INSERT INTO decisions
         (id, work_id, scope, status, blocked_task_ids_json, reason, tried, current_state,
          options_json, recommended, allow_free_text, issuer_role, state_version, created_at)
       VALUES (?, ?, 'work', 'open', '[]', 'Tasks failed.', 'Core', 'judgement_waiting', '[]', NULL, 1, 'core', 0, ?)`,
      decisionId, workId, new Date().toISOString(),
    );
  });
  // The first Core never ticks the Work (it is not started).
  await first.answerDecision(decisionId, commandEnvelope({ answer: "restart-marker: try a smaller task", option_key: null, source_message_id: null }, "restart-answer"));
  assert.ok(readOwnerReplan(db, workId), "the Owner answer is persisted");

  const { core: second } = await newCore(t, agentRunner, {}, { db, owlRoot: root });
  await second.start();
  const replacement = await waitFor(() => db.get("SELECT id FROM tasks WHERE work_id = ? AND manager_task_id = 'T9'", workId));
  assert.ok(replacement, "the restarted Core should replan with the persisted answer");
  assert.equal(prompts[0].context.owner_requests[0].text, "restart-marker: try a smaller task");
  assert.equal(readOwnerReplan(db, workId), undefined);
  await second.stop({ force: true }); // teardown closes the db (owned by the first Core) before the second Core's hook would stop it
});

test("reopening a completed Work hands the Owner's reason to the Manager so it can add Tasks", async (t) => {
  const replanRequests = [];
  const agentRunner = {
    runManagerPlan: async (request) => {
      if (request.mode === "replan") {
        replanRequests.push(request);
        return { outcome: "success", report_valid: true, report: { event: "task.replanned", tasks: [{ id: "T2", title: "Follow-up", type: "code", acceptance: "Done; verified by the test.", depends_on: [], required_sections: [], required_tests: [], replaces: [] }] } };
      }
      return { outcome: "failed", message: "unexpected" };
    },
    runWorker: transientWorkerFailure,
    runReviewer: async () => ({ outcome: "failed" }),
    runAdvisor: async () => ({ reply: "" }),
  };
  const { db, core } = await newCore(t, agentRunner);
  const created = await core.createWork(commandEnvelope({ title: "Reopen", summary: "x", size: "small", project_id: null }, "reopen-create"));
  const workId = created.data.work_id;
  await db.createWriteLane().transact((transaction) => {
    insertTask(transaction, workId, { id: createUlid(), status: "completed", managerTaskId: "T1", title: "Done task" });
    transaction.run("UPDATE works SET state = 'completed', state_version = 5, completed_at = ? WHERE id = ?", new Date().toISOString(), workId);
  });
  await core.start();
  await core.reopenWork(workId, commandEnvelope({ reason: "reopen-marker: also add dark mode" }, "reopen", 5));
  const added = await waitFor(() => db.get("SELECT id FROM tasks WHERE work_id = ? AND manager_task_id = 'T2'", workId));
  assert.ok(added, "the Manager should add a Task for the reopen request");
  assert.equal(replanRequests[0].context.owner_requests[0].text, "reopen-marker: also add dark mode");
  assert.equal(replanRequests[0].context.trigger.kind, "owner_request");
  assert.equal(replanRequests[0].context.trigger.owner_replan_kind, "reopen");
});

test("Core Decisions offer retry/cancel options and the cancel option cancels the Work", async (t) => {
  const agentRunner = {
    runManagerPlan: async () => ({ outcome: "failed", message: "plan failed" }),
    runWorker: async () => ({ outcome: "failed" }),
    runReviewer: async () => ({ outcome: "failed" }),
    runAdvisor: async () => ({ reply: "" }),
  };
  const { db, core } = await newCore(t, agentRunner);
  await core.start();
  const created = await core.createWork(commandEnvelope({ title: "Cancel option", summary: "x", size: "normal", project_id: null }, "cancel-option-create"));
  const workId = created.data.work_id;
  await core.startWork(workId, commandEnvelope({ mode: "normal" }, "cancel-option-start", created.version));
  const decision = await waitFor(() => db.get("SELECT id, state_version, question, options_json, allow_free_text FROM decisions WHERE work_id = ? AND status = 'open'", workId));
  assert.ok(decision);
  // The Decision template: what is asked, and what each option does.
  assert.ok(decision.question.length > 0);
  const options = JSON.parse(decision.options_json);
  assert.deepEqual(options.map((option) => option.key), ["retry", "cancel"]);
  for (const option of options) assert.ok(option.label.length > 0 && option.description.length > 0, JSON.stringify(option));
  assert.equal(decision.allow_free_text, 1);
  const announced = await waitFor(() => db.get("SELECT payload_json FROM events WHERE type = 'decision.opened' AND work_id = ?", workId));
  assert.deepEqual(JSON.parse(announced.payload_json).options.map((option) => option.key), ["retry", "cancel"]);

  await core.answerDecision(decision.id, commandEnvelope({ answer: "Workを中止する", option_key: "cancel", source_message_id: null }, "cancel-option-answer", decision.state_version));
  assert.equal(db.get("SELECT state FROM works WHERE id = ?", workId).state, "cancelled");
  assert.equal(db.get("SELECT status FROM decisions WHERE id = ?", decision.id).status, "resolved");
});

