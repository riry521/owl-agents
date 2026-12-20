import assert from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { reconcileWorktrees } from "../../packages/core/dist/index.js";
import { GitWorktreeGateway } from "../../packages/core/dist/git-gateway.js";
import { saveProjectlessWorkOutputs } from "../../packages/core/dist/outputs-store.js";
import { openTestDatabase } from "../helpers/db.mjs";

async function fixture(t) {
  const { root: owlRoot, db } = await openTestDatabase(t, { prefix: "owl-outputs-" });
  const dataDir = join(owlRoot, "data");
  const writeLane = db.createWriteLane();
  const gateway = new GitWorktreeGateway(db, owlRoot);
  const now = new Date().toISOString();
  await writeLane.transact((tx) => {
    tx.run("INSERT INTO owners (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)", "owner:default", "Owner", now, now);
  });
  return { owlRoot, dataDir, db, writeLane, gateway };
}

async function insertWork(writeLane, id, { state = "running" } = {}) {
  const now = new Date().toISOString();
  await writeLane.transact((tx) => {
    tx.run(
      `INSERT INTO works (id, owner_id, project_id, title, summary, size, state, rules_json, related_work_ids_json, created_at, updated_at)
       VALUES (?, 'owner:default', NULL, 'Work', 'x', 'normal', ?, '[]', '[]', ?, ?)`,
      id, state, now, now,
    );
  });
}

async function setWorkState(writeLane, id, state) {
  await writeLane.transact((tx) => {
    tx.run("UPDATE works SET state = ?, updated_at = ? WHERE id = ?", state, new Date().toISOString(), id);
  });
}

async function insertTask(writeLane, id, workId, { status, updatedAt }) {
  await writeLane.transact((tx) => {
    tx.run(
      `INSERT INTO tasks
         (id, work_id, title, type, status, priority, context, acceptance,
          worker_generation, created_at, updated_at)
       VALUES (?, ?, 'Task', 'code', ?, 'normal', '', 'Done.', 0, ?, ?)`,
      id, workId, status, updatedAt, updatedAt,
    );
  });
}

async function insertDependency(writeLane, taskId, dependsOnTaskId) {
  await writeLane.transact((tx) => {
    tx.run("INSERT INTO task_dependencies (task_id, depends_on_task_id) VALUES (?, ?)", taskId, dependsOnTaskId);
  });
}

async function readText(path) {
  return readFile(path, "utf8");
}

async function dirExists(path) {
  return readdir(path).then(() => true, () => false);
}

test("a Task that depends on the current owner overwrites its file; an unrelated Task's conflicting version is kept alongside it", async (t) => {
  const { owlRoot, dataDir, db, writeLane, gateway } = await fixture(t);
  await insertWork(writeLane, "W1", { state: "running" });
  await insertTask(writeLane, "T1", "W1", { status: "completed", updatedAt: "2030-01-01T00:00:00.000Z" });
  await insertTask(writeLane, "T2", "W1", { status: "completed", updatedAt: "2030-01-01T00:00:01.000Z" });
  await insertTask(writeLane, "T3", "W1", { status: "completed", updatedAt: "2030-01-01T00:00:02.000Z" });
  await insertDependency(writeLane, "T2", "T1");

  const t1 = await gateway.prepareWorktree({ work_id: "W1", task_id: "T1" });
  await writeFile(join(t1.worktree_path, "shared.txt"), "from T1");
  const t2 = await gateway.prepareWorktree({ work_id: "W1", task_id: "T2" });
  await writeFile(join(t2.worktree_path, "shared.txt"), "from T2");
  const t3 = await gateway.prepareWorktree({ work_id: "W1", task_id: "T3" });
  await writeFile(join(t3.worktree_path, "shared.txt"), "from T3");

  await setWorkState(writeLane, "W1", "completed");
  const result = await reconcileWorktrees(
    { db, writeLane, git: gateway, owlRoot, dataDir },
    { work_id: "W1", reason: "work_completed" },
  );
  assert.deepEqual(result, { discarded: [], skipped: [] });

  const workspaceDir = join(owlRoot, ".owl-workspaces", "W1");
  assert.equal(await dirExists(workspaceDir), false, "the Work's isolated workspaces are removed");

  const outputsDir = join(dataDir, "outputs", "W1");
  assert.equal(await readText(join(outputsDir, "shared.txt")), "from T2", "T2 overwrote T1's file because it depends on T1");
  assert.equal(await readText(join(outputsDir, "shared.T3.txt")), "from T3", "T3's unrelated, conflicting version is saved alongside it");
});




test("a save that cannot complete leaves the isolated workspace and any existing outputs folder untouched", async (t) => {
  const { owlRoot, dataDir, db, writeLane, gateway } = await fixture(t);
  await insertWork(writeLane, "W5", { state: "running" });

  // Seed an existing outputs folder, as if an earlier Work had already been saved.
  const outputsDir = join(dataDir, "outputs", "W5");
  await mkdir(outputsDir, { recursive: true });
  await writeFile(join(outputsDir, "keep.txt"), "baseline");

  await insertTask(writeLane, "TA", "W5", { status: "completed", updatedAt: "2030-01-01T00:00:00.000Z" });
  await insertTask(writeLane, "TB", "W5", { status: "completed", updatedAt: "2030-01-01T00:00:01.000Z" });
  const a = await gateway.prepareWorktree({ work_id: "W5", task_id: "TA" });
  await writeFile(join(a.worktree_path, "conflict"), "A");
  const b = await gateway.prepareWorktree({ work_id: "W5", task_id: "TB" });
  await mkdir(join(b.worktree_path, "conflict"), { recursive: true });
  await writeFile(join(b.worktree_path, "conflict", "nested.txt"), "B");

  await setWorkState(writeLane, "W5", "completed");
  const saved = await saveProjectlessWorkOutputs({ db, owlRoot, dataDir }, "W5");
  assert.equal(saved, false, "TA's file and TB's directory collide at the same path, so the save cannot complete");

  const workspaceDir = join(owlRoot, ".owl-workspaces", "W5");
  assert.equal(await dirExists(workspaceDir), true, "the isolated workspaces are kept for a retry");
  assert.equal(await readText(join(outputsDir, "keep.txt")), "baseline", "the existing outputs folder is left intact");

  const outputsRoot = join(dataDir, "outputs");
  const leftovers = (await readdir(outputsRoot)).filter((name) => name !== "W5");
  assert.deepEqual(leftovers, [], "no staging or backup directories are left behind");
});



test("a cancelled Work's in-progress Task file is saved to the outputs folder, not deleted with its workspace", async (t) => {
  const { owlRoot, dataDir, db, writeLane, gateway } = await fixture(t);
  await insertWork(writeLane, "W9", { state: "running" });
  await insertTask(writeLane, "T1", "W9", { status: "completed", updatedAt: "2030-01-01T00:00:00.000Z" });
  await insertTask(writeLane, "T2", "W9", { status: "running", updatedAt: "2030-01-01T00:00:01.000Z" });

  const t1 = await gateway.prepareWorktree({ work_id: "W9", task_id: "T1" });
  await writeFile(join(t1.worktree_path, "done.txt"), "finished by T1");
  const t2 = await gateway.prepareWorktree({ work_id: "W9", task_id: "T2" });
  await writeFile(join(t2.worktree_path, "wip.txt"), "still being written by T2");

  await setWorkState(writeLane, "W9", "cancelled");
  const result = await reconcileWorktrees(
    { db, writeLane, git: gateway, owlRoot, dataDir },
    { work_id: "W9", reason: "work_cancelled" },
  );
  assert.deepEqual(result, { discarded: [], skipped: [] });

  assert.equal(await dirExists(join(owlRoot, ".owl-workspaces", "W9")), false, "the cancelled Work's isolated workspaces are removed");
  const outputsDir = join(dataDir, "outputs", "W9");
  assert.equal(await readText(join(outputsDir, "done.txt")), "finished by T1");
  assert.equal(await readText(join(outputsDir, "wip.txt")), "still being written by T2", "T2's unfinished file is saved, not lost");
});



