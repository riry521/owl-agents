import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Core } from "../../packages/core/dist/index.js";
import { createUlid } from "../../packages/db/dist/index.js";
import { openTestDatabase } from "../helpers/db.mjs";
import { tempDir } from "../helpers/temp.mjs";
import { command } from "../helpers/core.mjs";
import { readOwnerReplan } from "../../packages/core/dist/replan-queue-store.js";

function commandEnvelope(payload, suffix, expectedVersion = 0) {
  return command(payload, `test:${suffix}:${createUlid()}`, expectedVersion);
}

function fakeGit(merges = []) {
  const calls = [];
  const state = {
    integrationRemoval: { ok: true, message: "worktree removed" },
    workspaces: [],
    workBranchExists: true,
  };
  return {
    calls,
    state,
    async abortIntegrationMerge(request) {
      calls.push(["abortIntegrationMerge", request.work_id]);
      return { ok: true, message: "No merge was in progress." };
    },
    async mergeWorkIntoBase(request) {
      calls.push(["mergeWorkIntoBase", request.work_id]);
      const next = merges.shift();
      if (typeof next === "function") return next();
      return next ?? { kind: "merged", ok: true, message: "merged" };
    },
    async deleteMergedWorkBranches(request) {
      calls.push(["deleteMergedWorkBranches", request.work_id]);
      const deleted = state.workBranchExists ? { [`owl/work/${request.work_id}/work`]: "c".repeat(40) } : {};
      state.workBranchExists = false;
      return { ok: true, message: "branches removed", deleted_branches: deleted };
    },
    async removeIntegrationWorktree(request) {
      calls.push(["removeIntegrationWorktree", request.work_id]);
      return state.integrationRemoval;
    },
    async removeMergedIntegrationWorktree(request) {
      calls.push(["removeMergedIntegrationWorktree", request.work_id]);
      return state.integrationRemoval;
    },
    async verifyWorkBranch() { return { status: "not_applicable", reason: "empty_plan", work_commit: null, commands: [], failed_command_id: null, message: null }; }, async listWorkspaces() { return state.workspaces; },
    async discardTaskWorktree() { return { ok: true, message: "discarded" }; },
    async discardMergedWorktree() { return { ok: true, message: "discarded" }; },
    async removeWorktree() { return { ok: true, message: "removed" }; },
  };
}

async function openMergeCore(t, git, beforeStart, { replanEvent = "task.replanned" } = {}) {
  let core;
  // Registered before the database hook so the latest Core stops before the DB closes.
  t.after(() => core.stop({ force: true }));
  const { root, db } = await openTestDatabase(t, { prefix: "owl-work-merge-" });
  const planRequests = [];
  const agentRunner = {
    runManagerPlan: async (request) => (planRequests.push(request), {
      outcome: "success",
      report_valid: true,
      report: {
        tasks: request.tasks ?? [],
        event: request.mode === "replan" ? replanEvent : null,
        verdict: { verdict: "complete", summary: "done", missing: [], lessons: [] },
      },
    }),
    runWorker: async () => ({ outcome: "failed", message: "unexpected worker call" }),
    runReviewer: async () => ({ outcome: "failed", message: "unexpected reviewer call" }),
    runAdvisor: async () => ({ reply: "" }),
  };
  const createCore = () => new Core({ // helpers-exempt: restart builds a second Core on the same db and root
    db,
    git,
    agentRunner,
    version: "test",
    owlRoot: root,
    dispatcher: { tick_interval_ms: 60_000, manager_retry_delay_ms: 1 },
  });
  core = createCore();
  if (beforeStart) await beforeStart({ db, core, root });
  await core.start();
  /** Stop Core and start a new one over the same database, running the startup pass again. */
  const restart = async () => {
    await core.stop({ force: true });
    core = createCore();
    await core.start();
    return core;
  };
  return { db, core, root, planRequests, restart };
}

async function seedFinishedWork(t, core, db, withProject = false) {
  if (withProject) {
    await core.createProject(commandEnvelope({
      name: "Merge test project",
      canonical_path: join(tmpdir(), `owl-project-${createUlid()}`),
      base_branch: "main",
      allowed_roots: [tmpdir()],
      verification_plan: [],
    }, "project"));
  }
  const project = !withProject
    ? null
    : db.get("SELECT id FROM projects ORDER BY created_at DESC LIMIT 1").id;
  const created = await core.createWork(commandEnvelope({
    title: "Merge test",
    summary: "Check Work completion merge behavior.",
    size: "normal",
    project_id: project,
  }, "work"));
  const workId = created.data.work_id;
  const taskId = createUlid();
  const now = new Date().toISOString();
  // The Task type policy needs a Task worktree holding a valid code file.
  const taskWorktree = await tempDir(t, "owl-task-wt-");
  await writeFile(join(taskWorktree, "a.mjs"), "export const x = 1;\n");
  await db.createWriteLane().transact((tx) => {
    tx.run(
      `INSERT INTO tasks
         (id, work_id, title, type, status, priority, context, acceptance,
          state_version, failure_count, same_error_count, review_round, worker_generation,
          created_at, updated_at, retry_no, manager_task_id, worktree_path)
       VALUES (?, ?, 'Done', 'code', 'completed', 'normal', '', 'Done.', 0, 0, 0, 0, 0, ?, ?, 0, 'T1', ?)`,
      taskId, workId, now, now, taskWorktree,
    );
    tx.run(
      `INSERT INTO artifacts (id, work_id, task_id, path, kind, deliverable, sha256, bytes, mime, version_no, created_at)
       VALUES (?, ?, ?, 'a.mjs', 'generated', 1, ?, 1, 'text/javascript', 1, ?)`,
      createUlid(), workId, taskId, "a".repeat(64), now,
    );
    const runId = createUlid();
    tx.run(
      `INSERT INTO agent_runs (id, work_id, task_id, role, provider, model, status, created_at, updated_at)
       VALUES (?, ?, ?, 'worker', 'test', 'test', 'completed', ?, ?)`,
      runId, workId, taskId, now, now,
    );
    tx.run(
      `INSERT INTO reports (id, agent_run_id, schema_version, result, payload_json, raw_response_sha256, raw_response_bytes, created_at)
       VALUES (?, ?, '1', 'success', ?, ?, 0, ?)`,
      createUlid(), runId, JSON.stringify({ kind: "report", result: "success", work_done: "Done." }), "0".repeat(64), now,
    );
    tx.run("UPDATE works SET state = 'running' WHERE id = ?", workId);
    return null;
  });
  return { workId, taskId };
}

const merged = {
  kind: "merged",
  ok: true,
  exit_code: 0,
  recorded: false,
  message: "Work branch merged into main.",
  worktree_path: "/tmp/integration",
  base_branch: "main",
  work_branch: "owl/work/test/work",
  old_base_commit: "a".repeat(40),
  new_base_commit: "b".repeat(40),
  merge_commit: "b".repeat(40),
  verification_commands_run: ["unit-tests"],
};

const conflict = {
  kind: "conflict", ok: false, exit_code: 1, recorded: false, message: "Merge conflict.",
  worktree_path: "/tmp/integration", base_branch: "main", work_branch: "owl/work/test/work",
  conflicting_files: ["src/app.ts", "src/lib.ts"], aborted: true, abort_message: "aborted",
};

async function answer(core, db, workId, optionKey) {
  const decision = db.get("SELECT id, options_json FROM decisions WHERE work_id = ? AND status = 'open'", workId);
  assert.ok(decision);
  const label = JSON.parse(decision.options_json).find((option) => option.key === optionKey).label;
  await core.answerDecision(decision.id, commandEnvelope({ answer: label, option_key: optionKey, source_message_id: null }, optionKey));
}

test("a merged Project Work is completed, then its worktree and merged branches are removed", async (t) => {
  const git = fakeGit([{ ...merged }]);
  const { db, core } = await openMergeCore(t, git);
  const { workId } = await seedFinishedWork(t, core, db, true);
  const createdAt = "2020-01-02 03:04:05Z";
  const now = new Date().toISOString();
  await db.createWriteLane().transact((tx) => {
    tx.run("UPDATE works SET created_at = ? WHERE id = ?", createdAt, workId);
    for (const title of ["Superseded", "Cancelled"]) {
      tx.run(
        `INSERT INTO tasks
           (id, work_id, title, type, status, priority, context, acceptance,
            state_version, failure_count, same_error_count, review_round, worker_generation,
            created_at, updated_at, retry_no, manager_task_id)
         VALUES (?, ?, ?, 'code', 'cancelled', 'normal', '', 'Done.', 0, 0, 0, 0, 0, ?, ?, 0, 'T2')`,
        createUlid(), workId, title, now, now,
      );
    }
    return null;
  });
  const workBeforeCompletion = db.get("SELECT state_version, plan_revision FROM works WHERE id = ?", workId);

  await core.tick(workId);

  assert.equal(db.get("SELECT state FROM works WHERE id = ?", workId).state, "completed");
  assert.deepEqual(git.calls.filter(([name]) => ["mergeWorkIntoBase", "removeMergedIntegrationWorktree", "deleteMergedWorkBranches"].includes(name)).map(([name]) => name), [
    "mergeWorkIntoBase",
    "removeMergedIntegrationWorktree",
    "deleteMergedWorkBranches",
  ]);
  const completed = JSON.parse(db.get("SELECT payload_json FROM events WHERE work_id = ? AND type = 'work.completed'", workId).payload_json);
  assert.equal(completed.work_id, workId);
  assert.equal(completed.manager_final_verdict, "complete");
  assert.equal(completed.task_count, 1);
  assert.equal(completed.started_at, "2020-01-02T03:04:05.000Z");
  assert.equal(Number.isSafeInteger(completed.duration_ms), true);
  assert.ok(completed.duration_ms >= 0);
  assert.equal(completed.duration_ms, Math.round(Date.parse(completed.completed_at) - Date.parse(completed.started_at)));
  assert.equal(db.get("SELECT completed_at FROM works WHERE id = ?", workId).completed_at, completed.completed_at);
  assert.equal(
    db.get("SELECT idempotency_key FROM events WHERE work_id = ? AND type = 'work.completed'", workId).idempotency_key,
    `work-completed:${workId}:${workBeforeCompletion.state_version}:${workBeforeCompletion.plan_revision}`,
  );
  assert.deepEqual(completed.merge, {
    base_branch: "main",
    work_branch: "owl/work/test/work",
    old_base_commit: "a".repeat(40),
    new_base_commit: "b".repeat(40),
    merge_commit: "b".repeat(40),
    verification_commands_run: ["unit-tests"],
  });
  const deleted = JSON.parse(db.get("SELECT payload_json FROM events WHERE work_id = ? AND type = 'work.branches_deleted'", workId).payload_json);
  assert.deepEqual(deleted.deleted_branches, { [`owl/work/${workId}/work`]: "c".repeat(40) });
});

const mergeError = {
  kind: "error", ok: false, exit_code: 1, recorded: false, message: "The base checkout has uncommitted changes.",
  base_branch: "main", work_branch: "owl/work/test/work",
};

const autoAlerts = (db, workId) => db.all(
  "SELECT payload_json FROM events WHERE work_id = ? AND type = 'system.alert' AND json_extract(payload_json, '$.kind') = 'work_merge_conflict_auto_resolve' ORDER BY sequence",
  workId,
).map((row) => JSON.parse(row.payload_json));

/** Tick until the Work opens a Decision; each automatic conflict round takes two ticks. */
async function tickUntilDecision(core, db, workId) {
  for (let i = 0; i < 10 && !db.get("SELECT id FROM decisions WHERE work_id = ? AND status = 'open'", workId); i += 1) {
    await core.tick(workId);
  }
  assert.ok(db.get("SELECT id FROM decisions WHERE work_id = ? AND status = 'open'", workId));
}

test("a merge conflict is handed to the Manager automatically, without a Decision", async (t) => {
  const git = fakeGit([{ ...conflict }, { ...merged }]);
  const { db, core, planRequests } = await openMergeCore(t, git);
  const { workId } = await seedFinishedWork(t, core, db, true);

  await core.tick(workId);

  assert.equal(db.get("SELECT state FROM works WHERE id = ?", workId).state, "running");
  assert.equal(db.get("SELECT COUNT(*) AS n FROM decisions WHERE work_id = ?", workId).n, 0);
  const alerts = autoAlerts(db, workId);
  assert.equal(alerts.length, 1);
  assert.deepEqual(alerts[0].conflicting_files, ["src/app.ts", "src/lib.ts"]);
  assert.equal(alerts[0].round, 1);
  assert.match(alerts[0].message, /src\/app\.ts/);
  const plansBefore = planRequests.length;

  await core.tick(workId);

  const replan = JSON.stringify(planRequests.slice(plansBefore));
  assert.ok(replan.includes('"base_merge_conflict":{"base_branch":"main","files":["src/app.ts","src/lib.ts"],"automatic":true}'), "the conflict reaches the Manager as a field");
  assert.match(replan, /"situation":"base_merge_conflict"/);
  assert.match(replan, /"automatic":true/);

  await core.tick(workId);

  assert.equal(db.get("SELECT state FROM works WHERE id = ?", workId).state, "completed");
  assert.equal(git.calls.filter(([name]) => name === "mergeWorkIntoBase").length, 2);
});

test("the third merge conflict opens the Decision and says automatic resolution was already tried", async (t) => {
  const git = fakeGit([{ ...conflict }, { ...conflict }, { ...conflict }]);
  const { db, core } = await openMergeCore(t, git);
  const { workId } = await seedFinishedWork(t, core, db, true);

  await tickUntilDecision(core, db, workId);

  assert.equal(autoAlerts(db, workId).length, 2);
  assert.equal(db.get("SELECT state FROM works WHERE id = ?", workId).state, "judgement_waiting");
  const decision = db.get("SELECT reason, options_json, recommended FROM decisions WHERE work_id = ? AND status = 'open'", workId);
  assert.match(decision.reason, /src\/app\.ts/);
  assert.match(decision.reason, /src\/lib\.ts/);
  assert.match(decision.reason, /自動解消を2回試しました/);
  assert.deepEqual(JSON.parse(decision.options_json).map((option) => option.key), ["resolve_conflict", "retry", "cancel"]);
  assert.equal(decision.recommended, "resolve_conflict");
  const alert = db.get("SELECT payload_json FROM events WHERE work_id = ? AND type = 'system.alert' ORDER BY sequence DESC LIMIT 1", workId);
  assert.deepEqual(JSON.parse(alert.payload_json).conflicting_files, ["src/app.ts", "src/lib.ts"]);
  assert.equal(JSON.parse(alert.payload_json).auto_resolve_attempts, 2);
});

test("a verification failure records the command and output tail in the Decision", async (t) => {
  const git = fakeGit([{
    kind: "verification_failed", ok: false, exit_code: 2, recorded: false, message: "Verification failed.",
    worktree_path: "/tmp/integration", base_branch: "main", work_branch: "owl/work/test/work",
    command_id: "unit-tests", command: ["pnpm", "test"], output_tail: "2 failing tests", stdout_tail: "", stderr_tail: "2 failing tests", timed_out: false,
  }]);
  const { db, core } = await openMergeCore(t, git);
  const { workId } = await seedFinishedWork(t, core, db, true);

  await core.tick(workId);

  assert.equal(db.get("SELECT state FROM works WHERE id = ?", workId).state, "judgement_waiting");
  const decision = db.get("SELECT reason FROM decisions WHERE work_id = ? AND status = 'open'", workId);
  assert.match(decision.reason, /pnpm test/);
  assert.match(decision.reason, /2 failing tests/);
});

test("a merge error with overlapping uncommitted files opens a Decision at once naming them, leaves those files unchanged and says nothing was tried", async (t) => {
  const repo = await tempDir(t, "owl-uncommitted-");
  const run = (...args) => promisify(execFile)("git", args, { cwd: repo });
  await run("init", "-q");
  await writeFile(join(repo, "a.ts"), "committed\n");
  await run("add", "a.ts");
  await run("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init");
  await writeFile(join(repo, "a.ts"), "uncommitted edit\n");
  const sha = async () => createHash("sha256").update(await readFile(join(repo, "a.ts"))).digest("hex");
  const before = await sha();

  const git = fakeGit([{ ...mergeError, overlap_files: ["a.ts", "b.ts"], base_worktree: repo }]);
  const { db, core } = await openMergeCore(t, git);
  const { workId } = await seedFinishedWork(t, core, db, true);

  await core.tick(workId);

  assert.equal(db.get("SELECT COUNT(*) AS n FROM events WHERE type = 'recovery.started'").n, 0);
  const decision = db.get("SELECT tried FROM decisions WHERE work_id = ? AND status = 'open'", workId);
  assert.match(decision.tried, /^自動では試していません（理由: /u);
  assert.match(db.get("SELECT reason FROM decisions WHERE work_id = ? AND status = 'open'", workId).reason, /a\.ts\nb\.ts/, "the Decision names the overlapping files");
  assert.equal(await sha(), before);
  assert.equal(await readFile(join(repo, "a.ts"), "utf8"), "uncommitted edit\n");
});

test("retry after a merge failure reruns the final check and merge without a Manager replan", async (t) => {
  const git = fakeGit([{ ...mergeError }, { ...merged }]);
  const { db, core } = await openMergeCore(t, git);
  const { workId } = await seedFinishedWork(t, core, db, true);

  await core.tick(workId);
  await answer(core, db, workId, "retry");
  await core.tick(workId);

  assert.equal(db.get("SELECT state FROM works WHERE id = ?", workId).state, "completed");
  assert.equal(git.calls.filter(([name]) => name === "mergeWorkIntoBase").length, 2);
  assert.equal(readOwnerReplan(db, workId), undefined);
});

