import assert from "node:assert/strict";
import { access, chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { reconcileWorktrees } from "../../packages/core/dist/index.js";
import { GitWorktreeGateway } from "../../packages/core/dist/git-gateway.js";
import { createUlid } from "../../packages/db/dist/index.js";
import { createTestCore } from "../helpers/core.mjs";
import { openTestDatabase } from "../helpers/db.mjs";
import { git } from "../helpers/git.mjs";
import { disablePlanQuality } from "../helpers/plan-quality.mjs";
import { tempDir } from "../helpers/temp.mjs";

async function projectRepo(parent) {
  const project = join(parent, "repo");
  await mkdir(project, { recursive: true });
  git(project, "init", "--initial-branch=main");
  await writeFile(join(project, "README.md"), "base\n");
  git(project, "add", ".");
  git(project, "commit", "-m", "initial");
  return project;
}

function fakeDatabase(parent, project) {
  return {
    get(sql) {
      if (sql.includes("SELECT project_id FROM works")) return { project_id: "project-1" };
      if (sql.includes("FROM projects")) return { canonical_path: project, base_branch: "main", allowed_roots_json: JSON.stringify([parent]) };
      return undefined;
    },
  };
}

// --- Gateway-level behavior ------------------------------------------------

test("discardTaskWorktree commits uncommitted changes to the Task branch and removes the worktree", async (t) => {
  const parent = await tempDir(t, "owl-discard-");
  const project = await projectRepo(parent);
  const owlRoot = join(parent, "owl");
  const gateway = new GitWorktreeGateway(fakeDatabase(parent, project), owlRoot);

  const prepared = await gateway.prepareWorktree({ work_id: "W", task_id: "T1" });
  assert.equal(prepared.ok, true, prepared.message);
  await writeFile(join(prepared.worktree_path, "notes.txt"), "captured before discard\n");

  const result = await gateway.discardTaskWorktree({ work_id: "W", task_id: "T1", worktree_path: prepared.worktree_path });
  assert.equal(result.ok, true, result.message);
  await assert.rejects(access(prepared.worktree_path), "the worktree directory is removed");

  // The branch is never deleted, and it now carries the uncommitted change.
  const branches = git(project, "branch", "--list", "owl/task/W/T1");
  assert.match(branches, /owl\/task\/W\/T1/);
  assert.equal(git(project, "show", "owl/task/W/T1:notes.txt"), "captured before discard");
});

// --- Reconciler behavior -----------------------------------------------

async function reconcileFixture(t) {
  const { root: parent, db } = await openTestDatabase(t, { prefix: "owl-reconcile-" });
  const projectPath = await projectRepo(parent);
  const owlRoot = join(parent, "owl");
  await mkdir(owlRoot, { recursive: true });
  const writeLane = db.createWriteLane();
  const gateway = new GitWorktreeGateway(db, owlRoot);
  const now = new Date().toISOString();
  await writeLane.transact((tx) => {
    tx.run("INSERT INTO owners (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)", "owner:default", "Owner", now, now);
    tx.run(
      `INSERT INTO projects
         (id, owner_id, name, canonical_path, base_branch, allowed_roots_json,
          verification_plan_json, worktree_prepare_argv_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'main', ?, '[]', '[]', ?, ?)`,
      "project:1", "owner:default", "Project", projectPath, JSON.stringify([parent]), now, now,
    );
  });
  return { parent, projectPath, owlRoot, db, writeLane, gateway };
}

async function insertWork(writeLane, id, { projectId = "project:1", state = "running" } = {}) {
  const now = new Date().toISOString();
  await writeLane.transact((tx) => {
    tx.run(
      `INSERT INTO works (id, owner_id, project_id, title, summary, size, state, rules_json, related_work_ids_json, created_at, updated_at)
       VALUES (?, 'owner:default', ?, 'Work', 'x', 'normal', ?, '[]', '[]', ?, ?)`,
      id, projectId, state, now, now,
    );
  });
}

async function insertTask(writeLane, id, workId, { status, worktreeState = null, worktreePath = null, workerGeneration = 0, type = "code" }) {
  const now = new Date().toISOString();
  await writeLane.transact((tx) => {
    tx.run(
      `INSERT INTO tasks
         (id, work_id, title, type, status, priority, context, acceptance,
          worker_generation, worktree_path, worktree_state, created_at, updated_at)
       VALUES (?, ?, 'Task', ?, ?, 'normal', '', 'Done.', ?, ?, ?, ?, ?)`,
      id, workId, type, status, workerGeneration, worktreePath, worktreeState, now, now,
    );
  });
}

async function addRejectingSigner(projectPath) {
  // A repository-local signing program that always fails makes every commit fail.
  const program = join(projectPath, ".git", "reject-signing.sh");
  await writeFile(program, "#!/bin/sh\nprintf '%s\\n' 'blocked by test signer' >&2\nexit 1\n");
  await chmod(program, 0o755);
  git(projectPath, "config", "gpg.program", program);
  git(projectPath, "config", "commit.gpgsign", "true");
}

async function recordMergedCompletion(writeLane, db, workId) {
  const now = new Date().toISOString();
  const sequence = db.get("SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM events").next;
  await writeLane.transact((tx) => {
    tx.run(
      `INSERT INTO events (id, sequence, idempotency_key, type, work_id, payload_json, status, created_at)
       VALUES (?, ?, ?, 'work.completed', ?, ?, 'handled', ?)`,
      createUlid(), sequence, `test-completed:${workId}`, workId,
      JSON.stringify({ work_id: workId, merge: { base_branch: "main", merge_commit: "a".repeat(40) } }), now,
    );
    return null;
  });
}

async function prepareMergedConflictWork({ projectPath, owlRoot, db, writeLane, gateway }, workId = "W") {
  await insertWork(writeLane, workId, { state: "completed" });
  const workBranch = `owl/work/${workId}/work`;
  git(projectPath, "branch", workBranch, "main");
  const task = await gateway.prepareWorktree({ work_id: workId, task_id: "cancelled-conflict" });
  assert.equal(task.ok, true, task.message);
  const integrationPath = join(owlRoot, ".owl-workspaces", workId, "__work__");
  await mkdir(dirname(integrationPath), { recursive: true });
  git(projectPath, "worktree", "add", integrationPath, workBranch);

  await mkdir(join(task.worktree_path, "docs", "designs"), { recursive: true });
  await writeFile(join(task.worktree_path, "docs", "designs", "x.md"), "staged content must be discarded after merge\n");
  git(task.worktree_path, "add", "docs/designs/x.md");
  await addRejectingSigner(projectPath);
  await insertTask(writeLane, "cancelled-conflict", workId, {
    status: "cancelled",
    worktreeState: "conflict_retained",
    worktreePath: task.worktree_path,
  });
  await recordMergedCompletion(writeLane, db, workId);
  return { taskWorktree: task.worktree_path, integrationPath, workDir: join(owlRoot, ".owl-workspaces", workId) };
}

async function insertActiveAgentRun(writeLane, id, workId, taskId) {
  const now = new Date().toISOString();
  await writeLane.transact((tx) => {
    tx.run(
      `INSERT INTO agent_runs (id, work_id, task_id, role, provider, model, status, created_at, updated_at)
       VALUES (?, ?, ?, 'worker', 'test', 'test', 'running', ?, ?)`,
      id, workId, taskId, now, now,
    );
  });
}

test("reconcileWorktrees discards a superseded Task's worktree, keeps its branch, and does nothing on a second pass", async (t) => {
  const { projectPath, db, writeLane, gateway } = await reconcileFixture(t);
  await insertWork(writeLane, "W", { state: "running" });
  const prepared = await gateway.prepareWorktree({ work_id: "W", task_id: "T1" });
  await writeFile(join(prepared.worktree_path, "partial.txt"), "left uncommitted when superseded\n");

  await insertTask(writeLane, "T1", "W", { status: "cancelled", worktreeState: "active", worktreePath: prepared.worktree_path });

  const first = await reconcileWorktrees({ db, writeLane, git: gateway }, { work_id: "W", reason: "replan_applied" });
  assert.deepEqual(first, { discarded: ["T1"], skipped: [] });
  await assert.rejects(access(prepared.worktree_path));
  assert.equal(db.get("SELECT worktree_state FROM tasks WHERE id = ?", "T1").worktree_state, "discarded");
  const events = db.all("SELECT type FROM events WHERE task_id = ?", "T1");
  assert.deepEqual(events.map((row) => row.type), ["task.worktree.discarded"]);
  assert.equal(git(projectPath, "show", "owl/task/W/T1:partial.txt"), "left uncommitted when superseded");

  const second = await reconcileWorktrees({ db, writeLane, git: gateway }, { work_id: "W", reason: "replan_applied" });
  assert.deepEqual(second, { discarded: [], skipped: [] });
  assert.equal(db.all("SELECT type FROM events WHERE task_id = ?", "T1").length, 1, "the event is recorded only once");
});

test("reconcileWorktrees leaves a non-terminal Task's worktree, and a terminal Task's worktree with an active agent run, untouched", async (t) => {
  const { db, writeLane, gateway } = await reconcileFixture(t);
  await insertWork(writeLane, "W", { state: "running" });
  const running = await gateway.prepareWorktree({ work_id: "W", task_id: "still-running" });
  const busy = await gateway.prepareWorktree({ work_id: "W", task_id: "cancelled-but-busy" });

  await insertTask(writeLane, "still-running", "W", { status: "running", worktreeState: "active", worktreePath: running.worktree_path });
  await insertTask(writeLane, "cancelled-but-busy", "W", { status: "cancelled", worktreeState: "active", worktreePath: busy.worktree_path });
  await insertActiveAgentRun(writeLane, "run:1", "W", "cancelled-but-busy");

  const result = await reconcileWorktrees({ db, writeLane, git: gateway }, { work_id: "W", reason: "work_cancelled" });
  assert.deepEqual(result, { discarded: [], skipped: ["cancelled-but-busy"] });
  await access(running.worktree_path);
  await access(busy.worktree_path);
  assert.equal(db.get("SELECT worktree_state FROM tasks WHERE id = ?", "still-running").worktree_state, "active");
  assert.equal(db.get("SELECT worktree_state FROM tasks WHERE id = ?", "cancelled-but-busy").worktree_state, "active");
});

test("startup discards every leftover of a completed merged Work before deleting its branches", async (t) => {
  const fixture = await reconcileFixture(t);
  const { projectPath, owlRoot, db, gateway } = fixture;
  const paths = await prepareMergedConflictWork(fixture);
  const { core } = await createTestCore(t, {
    db,
    owlRoot,
    git: gateway,
    agentRunner: {
      runManagerPlan: async () => ({ outcome: "failed", message: "unexpected manager call" }),
      runWorker: async () => ({ outcome: "failed", message: "unexpected worker call" }),
      runReviewer: async () => ({ outcome: "failed", message: "unexpected reviewer call" }),
      runAdvisor: async () => ({ reply: "" }),
    },
    dispatcher: { tick_interval_ms: 60_000, manager_retry_delay_ms: 1 },
  });

  try {
    await core.start();
    await disablePlanQuality(db);

    await assert.rejects(access(paths.taskWorktree));
    await assert.rejects(access(paths.integrationPath));
    await assert.rejects(access(paths.workDir));
    assert.equal(git(projectPath, "branch", "--list", "owl/*"), "");
    assert.equal(db.get("SELECT worktree_state FROM tasks WHERE id = ?", "cancelled-conflict").worktree_state, "discarded");
    assert.equal(db.get("SELECT COUNT(*) AS n FROM events WHERE task_id = ? AND type = 'task.worktree.discarded'", "cancelled-conflict").n, 1);
    const deleted = JSON.parse(db.get("SELECT payload_json FROM events WHERE work_id = ? AND type = 'work.branches_deleted'", "W").payload_json);
    assert.deepEqual(Object.keys(deleted.deleted_branches).sort(), ["owl/task/W/cancelled-conflict", "owl/work/W/work"]);
  } finally {
    // The fixture closes the db before the Core's own cleanup runs, so the Core stops first here.
    await core.stop({ force: true });
  }
});

// --- Core wiring ---------------------------------------------------------


async function ignoredLeftover(t, taskId = "T1") {
  const fixture = await reconcileFixture(t);
  await writeFile(join(fixture.projectPath, ".gitignore"), ".venv/\n");
  git(fixture.projectPath, "add", ".gitignore");
  git(fixture.projectPath, "commit", "-m", "ignore venv");
  await insertWork(fixture.writeLane, "W", { state: "running" });
  const prepared = await fixture.gateway.prepareWorktree({ work_id: "W", task_id: taskId });
  const ignoredFile = join(prepared.worktree_path, ".venv", "lib.txt");
  await mkdir(dirname(ignoredFile), { recursive: true });
  await writeFile(ignoredFile, "ignored\n");
  const calls = [];
  const spy = Object.create(fixture.gateway);
  spy.discardTaskWorktree = (request) => { calls.push(request); return fixture.gateway.discardTaskWorktree(request); };
  const warnings = [];
  t.mock.method(console, "warn", (...args) => { warnings.push(args.join(" ")); });
  return { ...fixture, prepared, ignoredFile, calls, spy, warnings };
}

test("a blocked worktree is discarded again once its ignored files are gone; reconcile never deletes ignored files", async (t) => {
  const f = await ignoredLeftover(t);
  await insertTask(f.writeLane, "T1", "W", { status: "cancelled", worktreeState: "active", worktreePath: f.prepared.worktree_path });
  const deps = { db: f.db, writeLane: f.writeLane, git: f.spy };

  await reconcileWorktrees(deps, { work_id: "W", reason: "r" });
  await reconcileWorktrees(deps, { work_id: "W", reason: "r" });
  await access(f.ignoredFile);
  assert.equal(f.calls.length, 1);

  await rm(join(f.prepared.worktree_path, ".venv"), { recursive: true });
  const result = await reconcileWorktrees(deps, { work_id: "W", reason: "r" });
  assert.deepEqual(result, { discarded: ["T1"], skipped: [] });
  assert.equal(f.calls.length, 2);
  await assert.rejects(access(f.prepared.worktree_path));
});

test("a full-tree reconcile leaves a Task worktree of a Work this database has no row for", async (t) => {
  const { db, writeLane, gateway } = await reconcileFixture(t);
  await insertWork(writeLane, "W", { state: "running" });
  const foreign = await gateway.prepareWorktree({ work_id: "W", task_id: "T1" });
  assert.equal(foreign.ok, true, foreign.message);
  await writeLane.transact((tx) => {
    tx.run("DELETE FROM works WHERE id = 'W'");
  });

  const result = await reconcileWorktrees({ db, writeLane, git: gateway }, { reason: "startup" });
  assert.deepEqual(result, { discarded: [], skipped: [] });
  await access(foreign.worktree_path);
});
