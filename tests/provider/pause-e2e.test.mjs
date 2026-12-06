import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { NoopGitGateway, WorkflowEngine, createProviderPauseController, createProviderPauseStore, createTaskPlanInTransaction, createWorkInTransaction } from "../../packages/core/dist/index.js";
import * as runtime from "../../packages/agent-runtime/dist/index.js";
import { createTestCore } from "../helpers/core.mjs";
import { createTestDatabase } from "../helpers/db.mjs";
import { linkPermissionHook, readFakeAgyLog, writeFakeAgy } from "../helpers/fake-agy.mjs";
import { criteriaFor, necessityFor, withNecessity } from "../helpers/necessity.mjs";
import { tempDir } from "../helpers/temp.mjs";
const NOW = "2030-01-02T03:04:05.000Z";

function fakeClock(initial = NOW) {
  let current = Date.parse(initial);
  let nextId = 0;
  const timers = new Map();
  return {
    now: () => new Date(current).toISOString(),
    setTimeout(callback, delay) {
      const id = ++nextId;
      timers.set(id, { callback, at: current + delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    async advance(milliseconds) {
      current += milliseconds;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= current).sort((a, b) => a[1].at - b[1].at);
        if (due.length === 0) break;
        for (const [id, timer] of due) {
          if (timers.delete(id)) timer.callback();
        }
        await new Promise((resolvePromise) => setImmediate(resolvePromise));
      }
    },
  };
}

async function temporaryDatabase(t) {
  // The teardown hook is registered before the temporary directory so it runs first and the directory is removed last.
  const cleanups = [];
  let db;
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
    db?.close();
  });
  const root = await tempDir(t, "owl-provider-pause-e2e-");
  db = createTestDatabase(root);
  return { root, db, onCleanup: (cleanup) => cleanups.push(cleanup) };
}

async function seedWork(db, clock, { tasks = ["WORK"], state = "running", workerProvider = "anthropic" } = {}) {
  return db.createWriteLane().transact((tx) => {
    const work = createWorkInTransaction(tx, { title: "Provider pause E2E", summary: "Resume work after a provider limit", size: "normal", project_id: null });
    tx.run("UPDATE works SET state = ? WHERE id = ?", state, work.id);
    const created = createTaskPlanInTransaction(tx, work.id, tasks.map((id) => ({
      id, title: id, type: "doc", acceptance: "Complete", depends_on: [],
    })));
    tx.run("INSERT INTO settings (key, owner_id, schema_version, value_json, updated_at) VALUES ('model_settings', 'owner:default', '1.0.0', ?, ?)",
      JSON.stringify({ version: 1, roles: [
        { role: "manager", provider: "anthropic", model: "provider-test-manager" },
        { role: "worker", provider: workerProvider, model: "provider-test-model" },
        { role: "reviewer", provider: "openai", model: "provider-test-reviewer" },
      ] }), clock.now());
    return { workId: work.id, taskIds: created.map((task) => task.id) };
  });
}

async function flush() {
  for (let i = 0; i < 10; i += 1) await new Promise((resolvePromise) => setImmediate(resolvePromise));
}

// Not helpers/wait.mjs waitFor: these tests mock Date and setTimeout, so a deadline/timer based poll would never advance. Polls by event-loop turns instead.
async function waitUntil(predicate, label) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolvePromise) => setImmediate(resolvePromise));
  }
  throw new Error(`timed out waiting for ${label}`);
}

class WorktreeGitGateway extends NoopGitGateway {
  constructor(root) { super(); this.root = root; }
  async prepareWorktree(request) {
    const worktree = join(this.root, "worktrees", request.task_id);
    await mkdir(worktree, { recursive: true });
    return { ...(await super.prepareWorktree(request)), worktree_path: worktree };
  }
}

function makeWorkflow(temp, clock, workId, agentRunner, onReplan = async () => {}) {
  const store = createProviderPauseStore(temp.db, clock.now);
  let workflow;
  const events = [];
  const controller = createProviderPauseController({
    store,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    emitEvent: async (event) => events.push(event.type),
    onResume: async () => { await workflow.launchReady(workId); },
  });
  workflow = new WorkflowEngine({
    db: temp.db,
    agentRunner: withNecessity(agentRunner),
    git: new WorktreeGitGateway(temp.root),
    owlRoot: temp.root,
    dataDir: temp.root,
    providerPauseController: controller,
    onManagerReplanNeeded: onReplan,
  });
  temp.onCleanup(async () => { controller.stop(); await workflow.stop(); });
  workflow.start();
  controller.start();
  return { workflow, controller, store, events };
}

async function success(request) {
  await writeFile(join(request.context.worktree, "out.md"), "# Result\n\nDone.\n");
  return { outcome: "success", report_valid: true, report: { result: "success", changes: [{ file: "out.md", action: "created" }], verification: { status: "passed", acceptance: [{ criterion_id: "AC1", criterion: "c", status: "passed", evidence: "ok" }], checks: [] } }, skill_feedback: null };
}

test("a reported rate limit preserves Task counters and completes automatically at the resume time", async (t) => {
  const temp = await temporaryDatabase(t);
  const clock = fakeClock();
  const { workId } = await seedWork(temp.db, clock);
  let attempts = 0;
  const replans = [];
  const { workflow, store, events } = makeWorkflow(temp, clock, workId, {
    runWorker: async (request) => {
      attempts += 1;
      return attempts === 1
        ? { outcome: "failed", failure_class: "rate_limited", error_key: "rate_limited", rate_limit: { resets_at: "2030-01-02T03:04:35.000Z", source: "event" }, message: "limit", skill_feedback: null }
        : success(request);
    },
  }, async (input) => replans.push(input));
  const taskId = temp.db.get("SELECT id FROM tasks WHERE manager_task_id = 'WORK'").id;

  await workflow.resolveDependencies(workId);
  await workflow.launchReady(workId);
  await workflow.drainPipelines();
  const paused = temp.db.get("SELECT status, retry_no, failure_count, same_error_count FROM tasks WHERE id = ?", taskId);
  assert.deepEqual(paused, { status: "ready", retry_no: 0, failure_count: 0, same_error_count: 0 });
  assert.equal(store.list()[0].resume_at, "2030-01-02T03:06:05.000Z");
  assert.deepEqual(replans, []);

  await clock.advance(120_000);
  await waitUntil(() => attempts === 2, "Task retry at the reported resume time");
  await workflow.drainPipelines();
  const completed = temp.db.get("SELECT status, retry_no, failure_count, same_error_count FROM tasks WHERE id = ?", taskId);
  assert.deepEqual(completed, { status: "completed", retry_no: 0, failure_count: 0, same_error_count: 0 });
  assert.deepEqual(events, ["provider.paused", "provider.resumed"]);
  assert.deepEqual(replans, []);
});

test("a Claude session limit pauses until its reset, waits out a late reset, then completes", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const temp = await temporaryDatabase(t);
  const clock = fakeClock();
  const { workId } = await seedWork(temp.db, clock);
  // The final result object from a limited Claude stream.
  const limited = JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: true,
    api_error_status: 429,
    result: "You've hit your session limit · resets 4am (UTC)",
  });
  const claude = runtime.createAgentRunner({
    adapter: "claude-cli/v1",
    outputLogDir: null,
    provider: {
      execute: async (request) => ({ adapter: request.adapter, stdout: limited, stderr: "", exit_code: 1, signal: null, format: "provider-json" }),
    },
  });
  const advance = async (milliseconds) => {
    t.mock.timers.setTime(Date.parse(clock.now()) + milliseconds);
    await clock.advance(milliseconds);
  };
  let attempts = 0;
  const { workflow, store, events } = makeWorkflow(temp, clock, workId, {
    runWorker: async (input) => {
      attempts += 1;
      return attempts <= 2 ? claude.runWorker(input) : success(input);
    },
  });
  const taskId = temp.db.get("SELECT id FROM tasks WHERE manager_task_id = 'WORK'").id;

  await workflow.resolveDependencies(workId);
  await workflow.launchReady(workId);
  await workflow.drainPipelines();
  assert.equal(temp.db.get("SELECT status FROM tasks WHERE id = ?", taskId).status, "ready");
  assert.equal(store.list()[0].provider, "anthropic");
  assert.equal(store.list()[0].resume_at, "2030-01-02T04:02:30.000Z");

  // The provider still refuses just after the reset it reported: retry in a minute, not tomorrow.
  await advance(Date.parse("2030-01-02T04:02:30.000Z") - Date.parse(clock.now()));
  await waitUntil(() => attempts === 2, "Claude retry at the reported reset");
  await workflow.drainPipelines();
  assert.equal(temp.db.get("SELECT status FROM tasks WHERE id = ?", taskId).status, "ready");
  assert.equal(store.list()[0].resume_at, "2030-01-02T04:05:00.000Z");

  await advance(150_000);
  await waitUntil(() => attempts === 3, "Claude retry after the late reset");
  await workflow.drainPipelines();
  assert.equal(temp.db.get("SELECT status FROM tasks WHERE id = ?", taskId).status, "completed");
  assert.deepEqual(store.list(), []);
  assert.deepEqual(events, ["provider.paused", "provider.resumed", "provider.paused", "provider.resumed"]);
});

test("missing reset times back off by 15, 30, 60, then 60 minutes", async (t) => {
  const temp = await temporaryDatabase(t);
  const clock = fakeClock();
  const { workId } = await seedWork(temp.db, clock);
  let attempts = 0;
  const { workflow, store } = makeWorkflow(temp, clock, workId, {
    runWorker: async () => {
      attempts += 1;
      return { outcome: "failed", failure_class: "rate_limited", error_key: "rate_limited", rate_limit: { resets_at: null, source: null }, message: "limit", skill_feedback: null };
    },
  });
  await workflow.resolveDependencies(workId);
  await workflow.launchReady(workId);
  await workflow.drainPipelines();

  for (const [index, minutes] of [15, 30, 60, 60].entries()) {
    const pause = store.list()[0];
    assert.equal(pause.backoff_step, index);
    assert.equal(Date.parse(pause.resume_at) - Date.parse(clock.now()), minutes * 60_000);
    await clock.advance(minutes * 60_000);
    await waitUntil(() => attempts === index + 2, `rate-limit attempt ${index + 2}`);
    await workflow.drainPipelines();
  }
  assert.equal(attempts, 5);
});

test("Core restart preserves a paused Task and its deadline, then resumes it", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse(NOW) });
  const temp = await temporaryDatabase(t);
  const clock = { now: () => new Date().toISOString() };
  const { workId, taskIds: [taskId] } = await seedWork(temp.db, clock, { state: "ready" });
  let attempts = 0;
  const agentRunner = {
    runWorker: async (request) => {
      attempts += 1;
      return attempts === 1
        ? { outcome: "failed", failure_class: "rate_limited", error_key: "rate_limited", rate_limit: { resets_at: "2030-01-02T03:04:35.000Z", source: "event" }, message: "limit", skill_feedback: null }
        : success(request);
    },
    // After a restart the pre-run worktree state is gone, so the Task's changes cannot be measured and review is required.
    runReviewer: async (request) => ({ outcome: "success", report_valid: true, report: { kind: "review", invocation_id: request.invocation_id }, review: { verdict: "pass", findings: [], tests: {} } }),
  };
  const makeCore = async () => (await createTestCore(t, {
    db: temp.db, agentRunner: withNecessity(agentRunner), version: "provider-pause-e2e", owlRoot: temp.root, git: new WorktreeGitGateway(temp.root),
    dispatcher: { tick_interval_ms: 60_000 }, now: clock.now,
  })).core;
  let firstCore = await makeCore();
  temp.onCleanup(async () => { await firstCore.stop({ force: true }); });
  await firstCore.start();
  await temp.db.createWriteLane().transact((tx) => tx.run("UPDATE works SET state = 'running' WHERE id = ?", workId));
  await firstCore.tick(workId);
  await firstCore.workflow.drainPipelines();
  const savedPause = createProviderPauseStore(temp.db, clock.now).list()[0];
  assert.equal(savedPause.state, "paused");
  assert.equal(savedPause.resume_at, "2030-01-02T03:06:05.000Z");
  assert.equal(temp.db.get("SELECT status FROM tasks WHERE id = ?", taskId).status, "ready");

  await firstCore.stop({ force: true });
  firstCore = await makeCore();
  await firstCore.start();
  assert.deepEqual(createProviderPauseStore(temp.db, clock.now).list(), [savedPause]);
  assert.equal(temp.db.get("SELECT status FROM tasks WHERE id = ?", taskId).status, "ready");

  t.mock.timers.tick(120_000);
  await waitUntil(() => attempts === 2, "Task retry after Core restart");
  await firstCore.workflow.drainPipelines();
  assert.equal(temp.db.get("SELECT status FROM tasks WHERE id = ?", taskId).status, "completed");
});

test("a paused Provider's Task is withheld while a different Provider's Task runs", async (t) => {
  const temp = await temporaryDatabase(t);
  const clock = fakeClock();
  const { workId } = await seedWork(temp.db, clock);
  const attempts = new Map();
  const runOtherProvider = async ({ task_id: taskId }) => {
    attempts.set(taskId, (attempts.get(taskId) ?? 0) + 1);
    return { outcome: "failed", failure_class: "transient", error_key: "temporary", retry_allowed: true, skill_feedback: null };
  };
  const { workflow, controller } = makeWorkflow(temp, clock, workId, {
    runWorker: async ({ task_id: taskId }) => {
      attempts.set(taskId, (attempts.get(taskId) ?? 0) + 1);
      return { outcome: "failed", failure_class: "rate_limited", error_key: "rate_limited", rate_limit: { resets_at: null, source: null }, message: "limit", skill_feedback: null };
    },
    runDesigner: runOtherProvider,
  });
  await workflow.resolveDependencies(workId);
  await workflow.launchReady(workId);
  await workflow.drainPipelines();
  assert.equal(controller.isPaused("anthropic"), true);

  const [blockedTaskId, otherTaskId] = await temp.db.createWriteLane().transact((tx) => {
    const [blocked, other] = createTaskPlanInTransaction(tx, workId, [
      { id: "BLOCKED", title: "Anthropic task", type: "doc", acceptance: "Complete", depends_on: [] },
      { id: "OTHER", title: "OpenAI task", type: "doc", acceptance: "Complete", depends_on: [] },
    ]);
    tx.run("UPDATE settings SET value_json = ? WHERE key = 'model_settings'",
      JSON.stringify({ version: 1, roles: [
        { role: "worker", provider: "anthropic", model: "provider-test-model" },
        { role: "designer", provider: "openai", model: "provider-test-model" },
      ] }));
    return [blocked.id, other.id];
  });
  // The openai Task uses the Designer role so it can proceed beside the paused Worker.
  await temp.db.createWriteLane().transact((tx) => tx.run("UPDATE tasks SET type = 'design' WHERE id = ?", otherTaskId));
  await workflow.resolveDependencies(workId);
  const launched = await workflow.launchReady(workId);
  await workflow.drainPipelines();

  assert.deepEqual(launched, [otherTaskId]);
  assert.equal(attempts.get(blockedTaskId) ?? 0, 0);
  assert.equal(attempts.get(otherTaskId), 1);
  assert.equal(temp.db.get("SELECT COUNT(*) AS count FROM agent_runs WHERE task_id = ?", blockedTaskId).count, 0);
});

test("a rate-limited initial Manager plan is retried after resume without failing the Work", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse(NOW) });
  const temp = await temporaryDatabase(t);
  const clock = { now: () => new Date().toISOString() };
  const { workId } = await seedWork(temp.db, clock, { tasks: [], state: "ready" });
  let managerCalls = 0;
  const { core } = await createTestCore(t, {
    db: temp.db,
    agentRunner: {
      runManagerPlan: async () => {
        managerCalls += 1;
        if (managerCalls === 1) return {
          outcome: "failed", failure_class: "rate_limited", error_key: "rate_limited",
          rate_limit: { resets_at: NOW, source: "event" }, message: "limit", skill_feedback: null,
        };
        return {
          outcome: "success", report_valid: true, skill_feedback: null,
          report: { result: "success", event: "work.planned", tasks: [
            { id: "INITIAL", title: "First Task", type: "doc", acceptance: "Complete", depends_on: [], required_sections: [], required_tests: [], replaces: [], necessity: necessityFor(), acceptance_criteria: criteriaFor("Complete") },
          ] },
        };
      },
    },
    version: "provider-pause-e2e", owlRoot: temp.root, git: new WorktreeGitGateway(temp.root),
    dispatcher: { tick_interval_ms: 60_000 }, now: clock.now,
  });
  temp.onCleanup(async () => { await core.stop({ force: true }); await flush(); });
  await core.start();
  await temp.db.createWriteLane().transact((tx) => tx.run("UPDATE works SET state = 'running' WHERE id = ?", workId));
  await core.tick(workId);
  assert.equal(managerCalls, 1);
  assert.equal(temp.db.get("SELECT state FROM works WHERE id = ?", workId).state, "running");
  assert.equal(temp.db.get("SELECT COUNT(*) AS count FROM tasks WHERE work_id = ?", workId).count, 0);
  assert.equal(temp.db.get("SELECT COUNT(*) AS count FROM events WHERE type = 'manager.failed'").count, 0);

  t.mock.timers.tick(90_000);
  await waitUntil(() => managerCalls === 2, "initial Manager plan after Provider resume");
  assert.equal(temp.db.get("SELECT COUNT(*) AS count FROM tasks WHERE work_id = ?", workId).count, 1);
  assert.equal(temp.db.get("SELECT state FROM works WHERE id = ?", workId).state, "running");
  assert.equal(temp.db.get("SELECT COUNT(*) AS count FROM events WHERE type = 'manager.failed'").count, 0);
});

test("a thrown Manager rate limit pauses the Provider without a Decision, then the plan is retried", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse(NOW) });
  const temp = await temporaryDatabase(t);
  const clock = { now: () => new Date().toISOString() };
  const { workId } = await seedWork(temp.db, clock, { tasks: [], state: "ready" });
  let managerCalls = 0;
  const { core } = await createTestCore(t, {
    db: temp.db,
    agentRunner: {
      runManagerPlan: async () => {
        managerCalls += 1;
        if (managerCalls === 1) throw Object.assign(new Error("limit"), { failure_class: "rate_limited", rate_limit: { resets_at: NOW, source: "event" }, outcome: "failed_after_side_effect", retry_allowed: false });
        return {
          outcome: "success", report_valid: true, skill_feedback: null,
          report: { result: "success", event: "work.planned", tasks: [
            { id: "INITIAL", title: "First Task", type: "doc", acceptance: "Complete", depends_on: [], required_sections: [], required_tests: [], replaces: [], necessity: necessityFor(), acceptance_criteria: criteriaFor("Complete") },
          ] },
        };
      },
    },
    version: "provider-pause-e2e", owlRoot: temp.root, git: new WorktreeGitGateway(temp.root),
    dispatcher: { tick_interval_ms: 60_000 }, now: clock.now,
  });
  temp.onCleanup(async () => { await core.stop({ force: true }); await flush(); });
  await core.start();
  await temp.db.createWriteLane().transact((tx) => tx.run("UPDATE works SET state = 'running' WHERE id = ?", workId));
  await core.tick(workId);
  assert.equal(managerCalls, 1);
  assert.equal(temp.db.get("SELECT COUNT(*) AS count FROM events WHERE type = 'manager.rate_limited'").count, 1);
  assert.equal(temp.db.get("SELECT COUNT(*) AS count FROM events WHERE type IN ('decision.opened', 'manager.failed')").count, 0);
  assert.equal(createProviderPauseStore(temp.db).list().find((pause) => pause.provider === "anthropic")?.state, "paused");

  t.mock.timers.tick(90_000);
  await waitUntil(() => managerCalls === 2, "Manager plan after Provider resume");
});

test("overloaded and HTTP 529 failures retry as transient without pausing the Provider", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse(NOW) });
  const temp = await temporaryDatabase(t);
  const clock = { now: () => new Date().toISOString() };
  const { workId } = await seedWork(temp.db, clock);
  const causes = [
    { exit_code: 1, signal: null, kind: "exit", stderr: "Overloaded (rate limit)" },
    { exit_code: 1, signal: null, kind: "harness_error", harness_status: 529, harness_code: "serverOverloaded" },
  ];
  let attempts = 0;
  const store = createProviderPauseStore(temp.db, clock.now);
  const controller = createProviderPauseController({ store, now: clock.now });
  const workflow = new WorkflowEngine({
    db: temp.db,
    agentRunner: {
      runWorker: async (request) => {
        attempts += 1;
        if (attempts <= causes.length) {
          const classified = runtime.classifyProviderFailure("claude-cli/v1", causes[attempts - 1], "en", new Date(clock.now()));
          assert.equal(classified.failure_class, "transient");
          assert.equal(classified.retry_allowed, true);
          assert.equal(classified.rate_limit, undefined);
          return { outcome: "failed", ...classified, skill_feedback: null };
        }
        return success(request);
      },
    },
    git: new WorktreeGitGateway(temp.root), owlRoot: temp.root, dataDir: temp.root, providerPauseController: controller,
  });
  temp.onCleanup(async () => { controller.stop(); await workflow.stop(); });
  controller.start();
  workflow.start();
  await workflow.resolveDependencies(workId);
  const [taskId] = await workflow.launchReady(workId);
  await workflow.drainPipelines();
  assert.equal(temp.db.get("SELECT status FROM tasks WHERE id = ?", taskId).status, "ready");
  assert.equal(temp.db.get("SELECT retry_no FROM tasks WHERE id = ?", taskId).retry_no, 1);
  assert.equal(store.list().length, 0);

  let nextAttemptAt = temp.db.get("SELECT next_attempt_at FROM tasks WHERE id = ?", taskId).next_attempt_at;
  t.mock.timers.tick(Date.parse(nextAttemptAt) - Date.now());
  await workflow.launchReady(workId);
  await workflow.drainPipelines();
  assert.equal(temp.db.get("SELECT retry_no FROM tasks WHERE id = ?", taskId).retry_no, 2);
  assert.equal(store.list().length, 0);

  nextAttemptAt = temp.db.get("SELECT next_attempt_at FROM tasks WHERE id = ?", taskId).next_attempt_at;
  t.mock.timers.tick(Date.parse(nextAttemptAt) - Date.now());
  await workflow.launchReady(workId);
  await workflow.drainPipelines();
  assert.equal(attempts, 3);
  assert.equal(temp.db.get("SELECT status FROM tasks WHERE id = ?", taskId).status, "completed");
  assert.equal(temp.db.get("SELECT COUNT(*) AS count FROM events WHERE type = 'provider.paused'").count, 0);
});

/** The real agy harness and the real permission hook; only the agy executable is fake. */
async function agyRunner(temp, runs) {
  await linkPermissionHook(temp.root);
  const tokenFile = join(temp.root, "guard-token");
  await writeFile(tokenFile, "dummy");
  const logPath = join(temp.root, "agy.jsonl");
  const runner = runtime.createAgentRunner({
    adapter: "agy-cli/v1",
    executablePath: await writeFakeAgy(temp.root),
    model: "fake-agy-model",
    outputLogDir: null,
    env: { PATH: process.env.PATH ?? "", HOME: temp.root, OWL_ROOT: temp.root, FAKE_AGY_LOG: logPath, FAKE_AGY_STATE_DIR: temp.root, FAKE_AGY_SCENARIO: JSON.stringify({ worker: runs }) },
    guardToken: () => ({ file: tokenFile, release() {} }),
  });
  return { runner, log: () => readFakeAgyLog(logPath) };
}

const agyReport = {
  kind: "report", schema_version: "1.1.0", invocation_id: "<will be filled>", result: "success", work_done: "Wrote out.md.",
  delegation: { decomposition: "Kept together.", delegated: [], own_subagents_used: false, tool_subagents: [], retained: [{ part: "Whole Task", reason: "One file." }] },
  changes: [{ file: "out.md", action: "created by agy" }],
  verification: { status: "passed", method: "Read the file.", acceptance: [{ criterion_id: "AC1", status: "passed", evidence: "ok", unverifiable_reason: null, shortfall_reason: null }], checks: [], integration_check: null },
  remaining_issues: [], next_action: "none", needs_replanning: false, question_for_manager: null, skills_used: [], skill_proposals: [], pending_process: null, external_blocker: null,
};

const agySuccess = { turns: [[{ write: { path: "out.md", content: "# Result\n\nDone by agy.\n" } }, { result: { structured_output: agyReport } }]] };

test("a Task whose worker uses agy completes through the real agy harness", async (t) => {
  const temp = await temporaryDatabase(t);
  const clock = fakeClock();
  const { workId } = await seedWork(temp.db, clock, { workerProvider: "agy" });
  const agy = await agyRunner(temp, [agySuccess]);
  const results = [];
  const { workflow } = makeWorkflow(temp, clock, workId, {
    runWorker: async (request) => {
      const result = await agy.runner.runWorker(request);
      results.push(result);
      return result;
    },
  });
  const taskId = temp.db.get("SELECT id FROM tasks WHERE manager_task_id = 'WORK'").id;

  await workflow.resolveDependencies(workId);
  await workflow.launchReady(workId);
  await workflow.drainPipelines();

  assert.equal(temp.db.get("SELECT status FROM tasks WHERE id = ?", taskId).status, "completed", JSON.stringify(results));
  assert.match(await readFile(join(temp.root, "worktrees", taskId, "out.md"), "utf8"), /Done by agy/u);
  // The report is the one agy answered with in structured_output.
  assert.equal(results[0].report.changes[0].action, "created by agy");
  const starts = (await agy.log()).filter((entry) => entry.type === "start");
  assert.equal(starts.length, 1);
  assert.equal(starts[0].agent_env.OWL_AGENT_ROLE, "worker");
});

/** One agy Task whose first launch is `failedRun`; later launches succeed. */
async function pausedAgyWork(t, failedRun) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const temp = await temporaryDatabase(t);
  const clock = fakeClock();
  const { workId } = await seedWork(temp.db, clock, { workerProvider: "agy" });
  const agy = await agyRunner(temp, [failedRun, agySuccess]);
  const results = [];
  // Counted at the start: waitUntil polls event-loop turns, too few for a real agy process to finish.
  let attempts = 0;
  const workflow = makeWorkflow(temp, clock, workId, {
    runWorker: async (request) => {
      attempts += 1;
      const result = await agy.runner.runWorker(request);
      results.push(result);
      return result;
    },
  });
  const taskStatus = () => temp.db.get("SELECT status FROM tasks WHERE manager_task_id = 'WORK'").status;
  await workflow.workflow.resolveDependencies(workId);
  await workflow.workflow.launchReady(workId);
  await workflow.workflow.drainPipelines();
  assert.equal(taskStatus(), "ready", JSON.stringify(results));
  return { ...workflow, clock, results, taskStatus, retried: () => waitUntil(() => attempts === 2, "agy Task retry") };
}

test("agy quota output pauses the agy Provider, then the Task completes after the backoff probe", async (t) => {
  // "insufficient_quota" shows that the configured pattern outranks the built-in rule for that word.
  const { workflow, store, events, clock, results, taskStatus, retried } = await pausedAgyWork(t, {
    turns: [[{ result: { status: "ERROR", exit_code: 1, stderr: "RESOURCE_EXHAUSTED: insufficient_quota" } }]],
  });
  const [pause] = store.list();
  assert.equal(pause.provider, "agy");
  assert.equal(pause.last_error_key, "provider_failed:rate_limited");
  assert.equal(Date.parse(pause.resume_at) - Date.parse(clock.now()), 15 * 60_000);

  t.mock.timers.setTime(Date.parse(clock.now()) + 15 * 60_000);
  await clock.advance(15 * 60_000);
  await retried();
  await workflow.drainPipelines();
  assert.equal(taskStatus(), "completed", JSON.stringify(results));
  assert.deepEqual(store.list(), []);
  assert.deepEqual(events, ["provider.paused", "provider.resumed"]);
});

test("agy login expiry pauses with login_required and resumes on demand", async (t) => {
  const { workflow, controller, store, events, results, taskStatus, retried } = await pausedAgyWork(t, {
    probe_result: { status: "ERROR", error: "UNAUTHENTICATED: please log in again", exit_code: 1 },
  });
  assert.equal(store.list()[0].provider, "agy");
  assert.equal(store.list()[0].last_error_key, "provider_failed:login_required");
  assert.match(store.list()[0].last_error, /agy にログインし直してから再開してください/u);

  t.mock.timers.setTime(Date.parse(NOW) + 1_000);
  await controller.resumeNow("agy");
  await retried();
  await workflow.drainPipelines();
  assert.equal(taskStatus(), "completed", JSON.stringify(results));
  assert.deepEqual(store.list(), []);
  assert.deepEqual(events, ["provider.paused", "provider.resumed"]);
});
