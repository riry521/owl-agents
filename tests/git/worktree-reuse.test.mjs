import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { GitWorktreeGateway } from "../../packages/core/dist/git-gateway.js";
import { git } from "../helpers/git.mjs";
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

/** Advance the Work branch past a Task's start point by completing another Task. */
async function advanceWorkBranch(gateway, workId, taskId, fileName, content) {
  const prepared = await gateway.prepareWorktree({ work_id: workId, task_id: taskId });
  assert.equal(prepared.ok, true, prepared.message);
  await writeFile(join(prepared.worktree_path, fileName), content);
  const integrated = await gateway.integrateTask({ work_id: workId, task_id: taskId, worktree_path: prepared.worktree_path });
  assert.equal(integrated.merged, true, integrated.message);
}

test("uncommitted changes in a reused Task worktree are checkpointed before catching up", async (t) => {
  const parent = await tempDir(t, "owl-worktree-checkpoint-");
  const project = await projectRepo(parent);
  const gateway = new GitWorktreeGateway(fakeDatabase(parent, project), join(parent, "owl"));

  const firstPrepare = await gateway.prepareWorktree({ work_id: "W", task_id: "T2" });
  assert.equal(firstPrepare.ok, true, firstPrepare.message);
  await writeFile(join(firstPrepare.worktree_path, "wip.txt"), "work in progress\n");
  const statusBefore = git(firstPrepare.worktree_path, "status", "--porcelain=v1");
  assert.notEqual(statusBefore, "", "wip.txt starts out uncommitted");

  await advanceWorkBranch(gateway, "W", "T3", "other.txt", "from T3\n");

  const reused = await gateway.prepareWorktree({ work_id: "W", task_id: "T2" });
  assert.equal(reused.ok, true, reused.message);
  assert.equal(await readFile(join(reused.worktree_path, "wip.txt"), "utf8"), "work in progress\n", "the uncommitted work is retained");
  assert.equal(await readFile(join(reused.worktree_path, "other.txt"), "utf8"), "from T3\n", "the Work branch's tip is picked up");
  assert.equal(git(reused.worktree_path, "status", "--porcelain=v1"), "", "the checkpoint commit leaves the worktree clean");
  assert.match(git(reused.worktree_path, "log", "--format=%s", "-2"), /owl: checkpoint task T2/, "the uncommitted work was checkpointed before merging");
});

async function unregisteredTask(t, prefix) {
  const parent = await tempDir(t, prefix);
  const project = await projectRepo(parent);
  const owl = join(parent, "owl");
  const gateway = new GitWorktreeGateway(fakeDatabase(parent, project), owl);
  const prepared = await gateway.prepareWorktree({ work_id: "W", task_id: "T1" });
  assert.equal(prepared.ok, true, prepared.message);
  return { project, owl, gateway, folder: prepared.worktree_path };
}

test("a Task folder whose Git registration vanished is rebuilt after saving its uncommitted work", async (t) => {
  const { project, owl, gateway, folder } = await unregisteredTask(t, "owl-worktree-repair-");
  await writeFile(join(folder, "README.md"), "base\nedited\n");
  await writeFile(join(folder, "new.txt"), "brand new\n");
  const metadata = join(project, ".git", "worktrees", folder.split("/").pop());
  await rm(metadata, { recursive: true });

  const repaired = await gateway.prepareWorktree({ work_id: "W", task_id: "T1" });
  assert.equal(repaired.ok, true, repaired.message);
  assert.equal(repaired.worktree_path, folder);
  assert.match(git(project, "worktree", "list", "--porcelain"), new RegExp(`worktree .*${folder.split("/").pop()}`));
  assert.equal(git(folder, "rev-parse", "--abbrev-ref", "HEAD"), "owl/task/W/T1");

  const [, patchPath] = /saved its uncommitted changes as (.+)\.$/.exec(repaired.message);
  const [, movedPath] = /moved the old folder to (.+) and saved/.exec(repaired.message);
  assert.ok(patchPath.startsWith(owl) && movedPath.startsWith(owl), "backups live under the data dir");
  const patch = await readFile(patchPath, "utf8");
  assert.match(patch, /\+edited/);
  assert.match(patch, /new\.txt/);
  assert.match(patch, /\+brand new/);
  assert.equal(await readFile(join(movedPath, "new.txt"), "utf8"), "brand new\n");
  assert.equal(await readFile(join(movedPath, "README.md"), "utf8"), "base\nedited\n");
});
