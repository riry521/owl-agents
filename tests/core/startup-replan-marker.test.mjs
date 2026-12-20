import assert from "node:assert/strict";
import { test } from "node:test";

import { createUlid } from "../../packages/db/dist/index.js";
import { command, createTestCore } from "../helpers/core.mjs";
import { waitFor } from "../helpers/wait.mjs";
import { queueManagerTrigger, setManagerTriggerStatus } from "../../packages/core/dist/replan-queue-store.js";

function commandEnvelope(payload, suffix, expectedVersion = 0) {
  return command(payload, `test:${suffix}`, expectedVersion);
}

/** Build a Core on a new db and root with a fast dispatcher tick. */
function createCore(t, agentRunner) {
  return createTestCore(t, { agentRunner, dispatcher: { tick_interval_ms: 25 } }, { prefix: "owl-startup-replan-" });
}

function insertTask(transaction, workId, { id, status, managerTaskId, title, failedByDependencyTaskId = null }) {
  const now = new Date().toISOString();
  transaction.run(
    `INSERT INTO tasks
       (id, work_id, title, type, status, priority, context, acceptance,
        state_version, failure_count, same_error_count, review_round, worker_generation,
        created_at, updated_at, retry_no, manager_task_id, failed_by_dependency_task_id)
     VALUES (?, ?, ?, 'code', ?, 'normal', '', 'Done.', 0, 0, 0, 0, 0, ?, ?, 0, ?, ?)`,
    id, workId, title, status, now, now, managerTaskId, failedByDependencyTaskId,
  );
}

async function createRunningWork(core, db, suffix) {
  const created = await core.createWork(commandEnvelope({ title: `Startup replan ${suffix}`, summary: "x", size: "normal", project_id: null }, `${suffix}-create`));
  const workId = created.data.work_id;
  await db.createWriteLane().transact((transaction) => {
    transaction.run("UPDATE works SET state = 'running', state_version = state_version + 1 WHERE id = ?", workId);
  });
  return workId;
}

test("a Manager-trigger marker left attempted by a crash is replayed on the first tick after restart", async (t) => {
  const replanRequests = [];
  const agentRunner = {
    runManagerPlan: async (request) => {
      if (request.mode === "replan") {
        replanRequests.push(request);
        return {
          outcome: "success",
          report_valid: true,
          report: {
            event: "task.replanned",
            tasks: [{ id: "T1r", title: "Retry the root Task", type: "code", acceptance: "Done.", depends_on: [], required_sections: [], required_tests: [], replaces: ["T1"] }],
          },
        };
      }
      return { outcome: "failed", message: "unexpected manager call" };
    },
    runWorker: async () => ({ outcome: "failed", failure_class: "transient", error_key: "test_stop", retry_allowed: true, message: "stop here" }),
    runReviewer: async () => ({ outcome: "failed" }),
    runAdvisor: async () => ({ reply: "" }),
  };
  const { db, core } = await createCore(t, agentRunner);
  const workId = await createRunningWork(core, db, "trigger");

  const taskId = createUlid();
  await db.createWriteLane().transact((transaction) => {
    insertTask(transaction, workId, { id: taskId, status: "failed", managerTaskId: "T1", title: "Root failure" });
    // A crash between Core marking the trigger attempted and the replan
    // finishing leaves it stuck here, with no in-flight replan left to
    // ever move it forward.
    const now = new Date().toISOString();
    queueManagerTrigger(transaction, taskId, { question: null, question_only: false }, now);
    setManagerTriggerStatus(transaction, taskId, "attempted", now);
  });

  await core.start();

  const replanned = await waitFor(() => replanRequests.length > 0 && replanRequests[0], { timeoutMs: 5_000, message: "startup recovery to requeue the stuck trigger so the first tick replays it" });
  assert.deepEqual(replanned.context.failed_task_ids, [taskId]);
});
