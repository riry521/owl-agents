import assert from "node:assert/strict";
import { access, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { GitWorktreeGateway } from "../../packages/core/dist/git-gateway.js";
import { git } from "../helpers/git.mjs";
import { tempDir } from "../helpers/temp.mjs";

function tryGit(cwd, ...args) {
  try {
    return { ok: true, output: git(cwd, ...args) };
  } catch (error) {
    return { ok: false, output: `${error.stdout ?? ""}${error.stderr ?? ""}` };
  }
}

async function projectRepo(parent, name = "repo") {
  const project = join(parent, name);
  await mkdir(project, { recursive: true });
  git(project, "init", "--initial-branch=main");
  await writeFile(join(project, "README.md"), "base\n");
  git(project, "add", ".");
  git(project, "commit", "-m", "initial");
  return project;
}

/** Each Work id maps to the Project repository at `projects[workId]`. */
function fakeDatabase(parent, projects) {
  return {
    get(sql, id) {
      if (sql.includes("SELECT project_id FROM works")) return projects[id] ? { project_id: id } : { project_id: null };
      if (sql.includes("FROM projects")) {
        return { canonical_path: projects[id], base_branch: "main", allowed_roots_json: JSON.stringify([parent]) };
      }
      return undefined;
    },
  };
}

test("a conflicting merge is aborted before another Task of the same repository merges", async (t) => {
  const parent = await tempDir(t, "owl-git-lane-merge-");
  const project = await projectRepo(parent);
  const owlRoot = join(parent, "owl");
  const gateway = new GitWorktreeGateway(fakeDatabase(parent, { W: project }), owlRoot);
  const a = await gateway.prepareWorktree({ work_id: "W", task_id: "A" });
  const b = await gateway.prepareWorktree({ work_id: "W", task_id: "B" });
  const c = await gateway.prepareWorktree({ work_id: "W", task_id: "C" });
  await writeFile(join(a.worktree_path, "README.md"), "A\n");
  await writeFile(join(b.worktree_path, "README.md"), "B\n");
  await writeFile(join(c.worktree_path, "c.txt"), "C\n");

  const first = await gateway.integrateTask({ work_id: "W", task_id: "A", worktree_path: a.worktree_path });
  assert.equal(first.merged, true, first.message);

  const [conflicting, clean] = await Promise.all([
    gateway.integrateTask({ work_id: "W", task_id: "B", worktree_path: b.worktree_path }),
    gateway.integrateTask({ work_id: "W", task_id: "C", worktree_path: c.worktree_path }),
  ]);
  assert.equal(conflicting.merged, false);
  assert.equal(conflicting.aborted, true, conflicting.abort_message);
  assert.equal(conflicting.worktree_removed, false);
  assert.equal(clean.merged, true, clean.message);
  assert.equal(clean.worktree_removed, true, clean.removal_message);

  assert.equal(git(project, "show", "owl/work/W/work:README.md"), "A");
  assert.equal(git(project, "show", "owl/work/W/work:c.txt"), "C");
  await access(b.worktree_path);
  await assert.rejects(access(c.worktree_path), "the merged Task worktree is removed");
  assert.equal(tryGit(join(owlRoot, ".owl-workspaces", "W", "__work__"), "rev-parse", "-q", "--verify", "MERGE_HEAD").ok, false);
});

