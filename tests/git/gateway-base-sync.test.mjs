import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { GitWorktreeGateway } from "../../packages/core/dist/git-gateway.js";
import { git } from "../helpers/git.mjs";
import { tempDir } from "../helpers/temp.mjs";

async function fixture(t) {
  const parent = await tempDir(t, "owl-base-sync-");
  const project = join(parent, "repo");
  await mkdir(project, { recursive: true });
  git(project, "init", "--initial-branch=main");
  git(project, "config", "user.name", "Test");
  git(project, "config", "user.email", "test@example.invalid");
  await writeFile(join(project, "README.md"), "base\n");
  git(project, "add", ".");
  git(project, "commit", "-m", "initial");
  const db = {
    get(sql) {
      if (sql.includes("SELECT project_id FROM works")) return { project_id: "project-1" };
      if (sql.includes("FROM projects")) {
        return { canonical_path: project, base_branch: "main", allowed_roots_json: JSON.stringify([parent]), verification_plan_json: "[]" };
      }
      return undefined;
    },
  };
  const gateway = new GitWorktreeGateway(db, join(parent, "owl"));
  return { parent, project, gateway };
}

async function commitOnBase(project, file, content, message) {
  await writeFile(join(project, file), content);
  git(project, "add", ".");
  git(project, "commit", "-m", message);
}

async function workChange(gateway, file, content) {
  const task = await gateway.prepareWorktree({ work_id: "W", task_id: "T1" });
  assert.equal(task.ok, true, task.message);
  await writeFile(join(task.worktree_path, file), content);
  const integrated = await gateway.integrateTask({ work_id: "W", task_id: "T1", worktree_path: task.worktree_path });
  assert.equal(integrated.merged, true, integrated.message);
}

test("mergeBaseIntoWorkBranch aborts a conflicting merge and leaves the Work branch untouched", async (t) => {
  const { project, gateway, parent } = await fixture(t);
  await workChange(gateway, "README.md", "work side\n");
  const workHead = git(project, "rev-parse", "owl/work/W/work");
  await commitOnBase(project, "README.md", "base side\n", "base edit");
  const result = await gateway.mergeBaseIntoWorkBranch({ work_id: "W" });
  assert.equal(result.ok, false);
  assert.equal(result.conflict, true);
  assert.equal(git(project, "rev-parse", "owl/work/W/work"), workHead);
  const integration = join(parent, "owl", ".owl-workspaces", "W", "__work__");
  assert.equal(git(integration, "status", "--porcelain=v1"), "");
  assert.throws(() => git(integration, "rev-parse", "-q", "--verify", "MERGE_HEAD"));
});
