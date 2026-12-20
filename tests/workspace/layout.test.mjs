import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { GitWorktreeGateway } from "../../packages/core/dist/git-gateway.js";
import { WorkspaceLayout } from "../../packages/core/dist/workspace-layout.js";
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

test("empty ids and ids of only dots resolve to a directory below their parent, never to the parent or above it", async (t) => {
  const parent = await tempDir(t, "owl-layout-dots-");
  const layout = new WorkspaceLayout(join(parent, "root"));
  const below = (base, path) => path.startsWith(`${base}/`) && path.length > base.length + 1;
  for (const id of ["", ".", ".."]) {
    assert.ok(below(layout.root, layout.workDir(id)), `workDir(${id})`);
    assert.ok(below(layout.workDir("work"), layout.taskPath("work", id)), `taskPath(work, ${id})`);
    assert.ok(below(join(layout.root, "advisor"), layout.advisorSharedDir(id)), `advisorSharedDir(${id})`);
  }
});

test("Task worktrees are created under the configured root", async (t) => {
  const parent = await tempDir(t, "owl-layout-newroot-");
  const project = await projectRepo(parent);
  const owlRoot = join(parent, "owl");
  const workspacesRoot = join(parent, "workspaces");
  const layout = new WorkspaceLayout(workspacesRoot);
  const gateway = new GitWorktreeGateway(fakeDatabase(parent, project), owlRoot, undefined, undefined, layout);

  const prepared = await gateway.prepareWorktree({ work_id: "W", task_id: "T1" });
  assert.equal(prepared.ok, true, prepared.message);
  assert.equal(prepared.worktree_path, join(workspacesRoot, "W", "T1"));
});
