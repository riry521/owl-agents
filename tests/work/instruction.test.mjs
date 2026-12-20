import assert from "node:assert/strict";
import { test } from "node:test";

import { createUlid } from "../../packages/db/dist/index.js";

import { command, createTestCore } from "../helpers/core.mjs";
import { disablePlanQuality } from "../helpers/plan-quality.mjs";
import { waitFor } from "../helpers/wait.mjs";
import { readOwnerReplan } from "../../packages/core/dist/replan-queue-store.js";

async function setup(t) {
  const { db, core } = await createTestCore(t, { version: "work-instruction-test", dispatcher: { tick_interval_ms: 60_000 } }, { prefix: "owl-work-instruction-" });
  return { db, core };
}

async function createWorkInState(core, db, state, suffix) {
  const created = await core.createWork(command({ title: `Work ${suffix}`, summary: "", size: "small", project_id: null }, `create:${suffix}`));
  const id = created.data.work_id;
  const now = "2020-01-01T00:00:00.000Z";
  await db.createWriteLane().transact((transaction) => {
    transaction.run("UPDATE works SET state = ?, state_version = 1, updated_at = ? WHERE id = ?", state, now, id);
  });
  return id;
}

function marker(db, workId) {
  return readOwnerReplan(db, workId) ?? null;
}

test("an instruction on a running Work records the message and queues an owner replan", async (t) => {
  const { db, core } = await setup(t);
  const workId = await createWorkInState(core, db, "running", "running");
  assert.equal(core.getWork(workId).data.conversation_id, null);

  const response = await core.postWorkInstruction(workId, command({ body: "Add tests" }, "running", 1));
  assert.equal(response.data.status, "queued");
  assert.equal(response.data.work_id, workId);
  assert.equal(core.getWork(workId).data.conversation_id, response.data.conversation_id);
  const message = db.get("SELECT conversation_id, body FROM messages WHERE id = ?", response.data.message_id);
  assert.deepEqual({ ...message }, { conversation_id: response.data.conversation_id, body: "Add tests" });
  const queued = marker(db, workId);
  assert.equal(queued.kind, "instruction");
  assert.equal(queued.status, "queued");
  assert.equal(queued.answer, "Add tests");

  const replay = await core.postWorkInstruction(workId, command({ body: "Add tests" }, "running", 1));
  assert.equal(replay.data.message_id, response.data.message_id);

  const second = await core.postWorkInstruction(workId, command({ body: "And docs" }, "second", 1));
  assert.equal(second.data.conversation_id, response.data.conversation_id);
  assert.equal(marker(db, workId).answer, "Add tests\n\nAnd docs");
  assert.equal(db.get("SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?", response.data.conversation_id).n, 2);
});

// An instruction stops the running Agents, confirms they ended, then replans.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const envelope = (payload, suffix, expectedVersion = 0) => command(payload, `test:${suffix}:${createUlid()}`, expectedVersion);
const workVersion = (db, workId) => db.get("SELECT state_version FROM works WHERE id = ?", workId).state_version;
const planTask = { id: "T1", title: "A", type: "code", acceptance: "Done; verified by the test.", depends_on: [], required_sections: [], required_tests: [], replaces: [], review: false };
const workerReport = (invocationId) => ({
  kind: "report", schema_version: "1.1.0", invocation_id: invocationId, result: "success", work_done: "Done.", changes: [],
  verification: { status: "passed", acceptance: [{ criterion_id: "AC1", criterion: "c", status: "passed", evidence: "ok" }], checks: [], method: "Checked.", integration_check: null }, remaining_issues: [], next_action: "none", needs_replanning: false, question_for_manager: null,
});

// `stops: false` makes cancelAgent a no-op, so a stopped Worker never ends until `release()`.
function stopRunner({ stops = true, replanReport, replanGate } = {}) {
  const state = { log: [], replans: 0, workerCalls: 0, cancels: [], hung: [], managerSignals: [], replanContexts: [] };
  const release = () => { for (const end of state.hung.splice(0)) end(); };
  return {
    state,
    release,
    cancelAgent: async (agentRunId, force) => {
      state.cancels.push({ agentRunId, force, at: Date.now() });
      state.log.push("cancel");
      if (stops) release();
    },
    runManagerPlan: async (request) => {
      const mode = request.mode ?? request.context?.mode;
      if (mode === "plan") return { outcome: "success", report_valid: true, report: { event: "work.planned", tasks: [planTask] } };
      if (mode === "replan") {
        state.replans += 1;
        state.log.push("replan");
        state.managerSignals.push(request.signal ?? null);
        state.replanContexts.push(request.context);
        await replanGate?.(state);
        return { outcome: "success", report_valid: true, report: replanReport?.(state) ?? { event: "task.replanned", tasks: [] } };
      }
      return { outcome: "failed", message: `unexpected manager ${mode}` };
    },
    runWorker: async (request) => {
      state.workerCalls += 1;
      state.log.push("worker-start");
      if (state.workerCalls === 1) {
        await new Promise((end) => state.hung.push(end));
        state.log.push("worker-end");
      }
      return { outcome: "success", report_valid: true, report: workerReport(request.invocation_id) };
    },
    runReviewer: async () => ({ outcome: "failed", message: "unused" }),
    runAdvisor: async () => ({ reply: "" }),
  };
}

async function openRunning(t, runner, coreOptions = {}) {
  const { db, core } = await createTestCore(t, { agentRunner: runner, dispatcher: { tick_interval_ms: 25 }, ...coreOptions }, { prefix: "owl-instruction-stop-", start: true });
  await disablePlanQuality(db);
  await core.setAutoRecoverySettings({ limit: 0 });
  const created = await core.createWork(envelope({ title: "W", summary: "Stop on instruction.", size: "normal", project_id: null }, "create"));
  await core.startWork(created.data.work_id, envelope({ mode: "normal" }, "start", created.version));
  await waitFor(() => runner.state.workerCalls === 1, { message: "the Worker to start" });
  return { db, core, workId: created.data.work_id, taskId: db.get("SELECT id FROM tasks WHERE work_id = ?", created.data.work_id).id };
}

const instruct = (core, db, workId, body, suffix) => core.postWorkInstruction(workId, envelope({ body }, suffix, workVersion(db, workId)));

test("an instruction stops the Worker, then the Manager replans, then the Task starts again", async (t) => {
  const r = stopRunner();
  const { db, core, workId, taskId } = await openRunning(t, r);
  const workerRun = db.get("SELECT id FROM agent_runs WHERE task_id = ? AND role = 'worker'", taskId).id;
  const before = db.get("SELECT worktree_path FROM tasks WHERE id = ?", taskId).worktree_path;

  await instruct(core, db, workId, "Change course", "order");
  await waitFor(() => r.state.workerCalls === 2, { message: "the Task to start again" });

  assert.deepEqual(r.state.log, ["worker-start", "cancel", "worker-end", "replan", "worker-start"]);
  assert.equal(r.state.cancels[0].agentRunId, workerRun, "only the Worker run is signalled");
  assert.equal(r.state.cancels.length, 1, "the Manager run gets no cancel");
  assert.deepEqual(r.state.managerSignals, [null], "the Manager call carries no signal");
  const task = db.get("SELECT id, worktree_path, failure_count, same_error_count FROM tasks WHERE work_id = ?", workId);
  assert.deepEqual({ ...task }, { id: taskId, worktree_path: before, failure_count: 0, same_error_count: 0 }, "the same Task restarts in the same worktree");
});

test("a stopped run that never ends gets a forced stop, then an alert and a waiting Work", async (t) => {
  const r = stopRunner({ stops: false });
  const { db, core, workId, taskId } = await openRunning(t, r, { agentStopWaitMs: 40 });
  // A real runner records its process; this one's pid is the test process, which stays alive.
  await db.createWriteLane().transact((tx) => {
    tx.run("UPDATE agent_runs SET status = 'running', pid = ? WHERE task_id = ? AND role = 'worker'", process.pid, taskId);
  });
  await instruct(core, db, workId, "Never stops", "stuck");
  await waitFor(() => r.state.cancels.some((c) => c.force === true), { message: "a forced stop" });
  await waitFor(() => db.get("SELECT state FROM works WHERE id = ?", workId).state === "judgement_waiting", { message: "judgement_waiting" });
  const alert = db.all("SELECT payload_json, created_at FROM events WHERE work_id = ? AND type = 'system.alert'", workId).find((row) => JSON.parse(row.payload_json).kind === "owner_stop_unconfirmed");
  assert.ok(alert, "owner_stop_unconfirmed was recorded");
  // The stop's own escalation sends the first forced stop; the bound resends it once before the alert.
  const forcedBeforeAlert = r.state.cancels.filter((c) => c.force === true && c.at <= Date.parse(alert.created_at));
  assert.equal(forcedBeforeAlert.length, 2, "the forced stop is resent once before the alert");
  await sleep(200);
  assert.equal(r.state.replans, 0);
  assert.equal(marker(db, workId).status, "queued");

  // While the process lives, the Decision keeps the replan back; once it has ended, the Decision is cleared and the replan runs.
  assert.equal(r.state.replans, 0, "no replan while the process is alive");
  assert.equal(db.get("SELECT state FROM works WHERE id = ?", workId).state, "judgement_waiting");
  r.release();
  await waitFor(() => db.get("SELECT COUNT(*) AS n FROM agent_runs WHERE task_id = ? AND status = 'cancel_requested'", taskId).n === 0, { message: "the stopped run to end" });
  await waitFor(() => r.state.replans === 1, { message: "the replan after the run ended" });
  assert.equal(db.get("SELECT COUNT(*) AS n FROM decisions WHERE work_id = ? AND status = 'open'", workId).n, 0, "the Decision was cleared");
});

test("an instruction to a paused Work queues the replan and does not replan until resume", async (t) => {
  const r = stopRunner();
  const { db, core, workId } = await openRunning(t, r);
  await core.pauseWork(workId, envelope({ reason: "pause" }, "pause2", workVersion(db, workId)));
  await instruct(core, db, workId, "While paused", "paused");
  assert.equal(marker(db, workId).status, "queued");
  await sleep(200);
  assert.equal(r.state.replans, 0, "no replan while paused");
});
