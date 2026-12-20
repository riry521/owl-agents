import assert from "node:assert/strict";
import { test } from "node:test";

import { createUlid } from "../../packages/db/dist/index.js";
import { command, createTestCore } from "../helpers/core.mjs";

function envelope(payload, key) {
  return command(payload, `immediate-shutdown:${key}:${createUlid()}`);
}

function timeoutAfter(milliseconds, message) {
  return new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), milliseconds);
    timer.unref();
  });
}

test("Core shutdown terminates a Work run without waiting for its provider result", async (t) => {
  let markWorkerStarted;
  const workerStarted = new Promise((resolvePromise) => { markWorkerStarted = resolvePromise; });
  let cancelRequest = null;
  const neverFinishes = new Promise(() => {});
  const agentRunner = {
    runManagerPlan: async () => { throw new Error("Small Work must skip Manager planning."); },
    runWorker: async () => {
      markWorkerStarted();
      return neverFinishes;
    },
    runReviewer: async () => { throw new Error("Reviewer should not run."); },
    runAdvisor: async () => ({ reply: "" }),
    cancelAgent: async (invocationId, force) => { cancelRequest = { invocationId, force }; },
  };
  const { db, core } = await createTestCore(t, { agentRunner, version: "shutdown-test", dispatcher: { tick_interval_ms: 5 } }, { prefix: "owl-immediate-shutdown-" });

  try {
    await core.start();
    const created = await core.createWork(envelope({
      title: "Keep this request",
      summary: "This persisted task must survive an immediate server shutdown.",
      size: "small",
      project_id: null,
    }, "create"));
    await core.startWork(created.data.work_id, {
      ...envelope({ mode: "small" }, "start"),
      expected_version: created.version,
    });
    await Promise.race([
      workerStarted,
      timeoutAfter(5_000, "Worker did not start"),
    ]);

    await Promise.race([
      core.stop(),
      timeoutAfter(500, "Core waited for the provider result"),
    ]);

    assert.deepEqual(cancelRequest, { invocationId: db.get("SELECT id FROM agent_runs WHERE work_id = ?", created.data.work_id).id, force: true });
    assert.equal(db.get("SELECT summary FROM works WHERE id = ?", created.data.work_id).summary, "This persisted task must survive an immediate server shutdown.");
    assert.equal(db.get("SELECT status FROM tasks WHERE work_id = ?", created.data.work_id).status, "running");
  } finally {
    await core.stop().catch(() => {});
  }
});

test("Core shutdown waits for a running worktree reconcile, even when it fails", async (t) => {
  for (const startCore of [true, false]) {
    await waitsForReconcile(t, startCore);
  }
});

async function waitsForReconcile(t, startCore) {
  const agentRunner = {
    runManagerPlan: async () => { throw new Error("Manager should not run."); },
    runWorker: async () => { throw new Error("Worker should not run."); },
    runReviewer: async () => { throw new Error("Reviewer should not run."); },
    runAdvisor: async () => ({ reply: "" }),
    cancelAgent: async () => {},
  };
  const { core } = await createTestCore(t, { agentRunner, version: "shutdown-test", dispatcher: { tick_interval_ms: 5 } }, { prefix: "owl-shutdown-reconcile-" });
  let markSweepStarted;
  const sweepStarted = new Promise((resolvePromise) => { markSweepStarted = resolvePromise; });
  let sweepFinishedAt = null;

  try {
    if (startCore) await core.start();
    core.workspaceSweeper.sweep = async () => {
      markSweepStarted();
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 200));
      sweepFinishedAt = Date.now();
      throw new Error("sweep failed");
    };
    const created = await core.createWork(envelope({ title: "Reconcile me", summary: "Reconciled in the background.", size: "small", project_id: null }, "create"));
    // cancelWork purges the workspace itself, so the background reconcile is started directly.
    core.trackWorktreeReconcile(created.data.work_id, "test_reconcile");
    await Promise.race([sweepStarted, timeoutAfter(5_000, "Reconcile did not start")]);
    await core.stop();
    assert.notEqual(sweepFinishedAt, null, `stop() resolved before the reconcile finished (started=${startCore})`);
  } finally {
    await core.stop().catch(() => {});
  }
}

test("Core stop runs the remaining steps after a step fails or a synchronous stop throws, then reports the failure", async (t) => {
  const { core } = await createTestCore(t, { version: "shutdown-test" }, { prefix: "owl-stop-failure-" });
  await core.start();
  let drained = false;
  const originalDrain = core.writeLane.drain.bind(core.writeLane);
  core.dispatcher.stop = async () => { throw new Error("dispatcher boom"); };
  core.writeLane.drain = async () => { drained = true; return originalDrain(); };
  await assert.rejects(() => core.stop(), (error) => error instanceof AggregateError && error.errors[0].message === "dispatcher boom");
  assert.equal(drained, true);
  {
    const { core } = await createTestCore(t, { version: "shutdown-test" }, { prefix: "owl-stop-sync-failure-" });
    await core.start();
    let drained = false;
    const originalDrain = core.writeLane.drain.bind(core.writeLane);
    const { stop: usageStop } = core.planUsageService;
    const { stopWatching } = core.ruleStore;
    core.planUsageService.stop = () => { throw new Error("usage boom"); };
    core.ruleStore.stopWatching = () => { throw new Error("watch boom"); };
    core.writeLane.drain = async () => { drained = true; return originalDrain(); };
    await assert.rejects(() => core.stop(), (error) => error instanceof AggregateError && error.errors.map((e) => e.message).join() === "usage boom,watch boom");
    assert.equal(drained, true);
    core.planUsageService.stop = usageStop;
    core.ruleStore.stopWatching = stopWatching;
    usageStop.call(core.planUsageService);
    stopWatching.call(core.ruleStore);
  }
});

