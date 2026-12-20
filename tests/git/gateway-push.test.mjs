import assert from "node:assert/strict";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { GitWorktreeGateway } from "../../packages/core/dist/git-gateway.js";
import { git } from "../helpers/git.mjs";
import { tempDir } from "../helpers/temp.mjs";

async function fixture(t, { autoPush = 1 } = {}) {
  const root = await tempDir(t, "owl-git-push-");
  const remote = join(root, "remote.git");
  const project = join(root, "project");
  await mkdir(project);
  git(root, "init", "--bare", "--initial-branch=main", remote);
  git(project, "init", "--initial-branch=main");
  git(project, "config", "user.name", "Test");
  git(project, "config", "user.email", "test@example.invalid");
  await writeFile(join(project, "README.md"), "initial\n");
  git(project, "add", ".");
  git(project, "commit", "-m", "initial");
  git(project, "remote", "add", "origin", remote);
  git(project, "push", "--porcelain", "-u", "origin", "main");
  const db = {
    get(sql) {
      if (sql.includes("FROM works")) return { project_id: "P1" };
      if (sql.includes("FROM projects")) return {
        canonical_path: project,
        base_branch: "main",
        allowed_roots_json: JSON.stringify([root]),
        auto_push: autoPush,
      };
      return undefined;
    },
  };
  return { root, remote, project, gateway: new GitWorktreeGateway(db, join(root, "owl")) };
}

test("base branch push updates only its upstream and reports the previous tracking commit", async (t) => {
  const { project, remote, gateway } = await fixture(t);
  const previous = git(project, "rev-parse", "refs/remotes/origin/main");
  await writeFile(join(project, "feature.txt"), "feature\n");
  git(project, "add", "feature.txt");
  git(project, "commit", "-m", "feature");
  const localTip = git(project, "rev-parse", "refs/heads/main");
  const result = await gateway.pushBaseBranch({ work_id: "W3" });
  assert.equal(result.kind, "pushed", result.message);
  assert.equal(result.previous_tracking_commit, previous);
  assert.equal(result.new_remote_commit, localTip);
  assert.equal(git(remote, "rev-parse", "refs/heads/main"), localTip);
  assert.equal((await gateway.pushBaseBranch({ work_id: "W3" })).up_to_date, true);
});

test("a remote advance rejects the push without changing the remote ref", async (t) => {
  const { root, project, remote, gateway } = await fixture(t);
  const other = join(root, "other");
  git(root, "clone", remote, other);
  git(other, "config", "user.name", "Other");
  git(other, "config", "user.email", "other@example.invalid");
  await writeFile(join(other, "remote.txt"), "remote\n");
  git(other, "add", "remote.txt");
  git(other, "commit", "-m", "remote advance");
  git(other, "push", "origin", "main");
  const remoteBefore = git(remote, "rev-parse", "refs/heads/main");
  await writeFile(join(project, "local.txt"), "local\n");
  git(project, "add", "local.txt");
  git(project, "commit", "-m", "local advance");
  const result = await gateway.pushBaseBranch({ work_id: "W4" });
  assert.equal(result.kind, "failed");
  assert.equal(result.failure, "non_fast_forward");
  assert.equal(git(remote, "rev-parse", "refs/heads/main"), remoteBefore);
});

test("local pre-push rejection is classified and credential URLs are redacted from message and stderr", async (t) => {
  const { project, gateway } = await fixture(t);
  const hook = join(project, ".git", "hooks", "pre-push");
  await writeFile(hook, "#!/bin/sh\nprintf '%s\\n' 'owl-pre-push: blocked: policy check' 'https://user:secret@example.invalid/repo.git' >&2\nexit 1\n");
  await chmod(hook, 0o755);
  const result = await gateway.pushBaseBranch({ work_id: "W5" });
  assert.equal(result.kind, "failed");
  assert.equal(result.failure, "hook_rejected");
  assert.equal(result.hook_side, "local");
  assert.match(result.message, /owl-pre-push: blocked: policy check/);
  assert.match(result.stderr_tail, /https:\/\/\*\*\*@example\.invalid/);
  assert.doesNotMatch(result.stderr_tail, /secret/);
  assert.doesNotMatch(result.message, /secret/);
});
