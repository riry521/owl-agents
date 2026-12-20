import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { GitWorktreeGateway } from "../../packages/core/dist/git-gateway.js";

import { createTestRepo, git } from "../helpers/git.mjs";
import { tempDir } from "../helpers/temp.mjs";

async function fixture(t, { projectless = false } = {}) {
  const parent = await tempDir(t, "owl-fix-snapshot-");
  const project = await createTestRepo(t, { files: { "a.txt": "a1\na2\na3\n", "b.txt": "b\n", "worker.txt": "w1\nw2\n" } });
  const db = {
    get(sql) {
      if (sql.includes("SELECT project_id FROM works")) return { project_id: projectless ? null : "project-1" };
      if (sql.includes("FROM projects")) {
        return projectless ? undefined : { canonical_path: project, base_branch: "main", allowed_roots_json: JSON.stringify([join(project, "..")]), verification_plan_json: "[]" };
      }
      return undefined;
    },
  };
  const gateway = new GitWorktreeGateway(db, join(parent, "owl"));
  const prepared = projectless ? null : await gateway.prepareWorktree({ work_id: "W", task_id: "T1" });
  if (prepared) assert.equal(prepared.ok, true, prepared.message);
  return { gateway, path: prepared?.worktree_path, request: { work_id: "W", task_id: "T1", worktree_path: prepared?.worktree_path } };
}

test("a commit made after the snapshot is undone and the Worker's changes remain", async (t) => {
  const { gateway, path, request } = await fixture(t);
  await writeFile(join(path, "worker.txt"), "w1\nw2\nw3\n");
  const porcelainBefore = git(path, "status", "--porcelain=v1");
  const snapshot = await gateway.snapshotTaskWorktree(request);

  await writeFile(join(path, "a.txt"), "z\n");
  git(path, "add", "a.txt");
  git(path, "commit", "-m", "reviewer commit");
  const diff = await gateway.diffTaskWorktreeSince(request, snapshot);
  assert.notEqual(diff.head, snapshot.head);
  assert.deepEqual(diff.files.map((file) => file.path), ["a.txt"]);

  const restored = await gateway.restoreTaskWorktree(request, snapshot);
  assert.equal(restored.verified, true);
  assert.equal(git(path, "rev-parse", "HEAD"), snapshot.head);
  assert.equal(git(path, "status", "--porcelain=v1"), porcelainBefore);
  assert.equal(await readFile(join(path, "worker.txt"), "utf8"), "w1\nw2\nw3\n");
});
