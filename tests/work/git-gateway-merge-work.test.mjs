import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { GitWorktreeGateway } from "../../packages/core/dist/git-gateway.js";
import { git } from "../helpers/git.mjs";
import { tempDir } from "../helpers/temp.mjs";

async function fixture(t, verificationPlan = []) {
  const parent = await tempDir(t, "owl-merge-work-");
  const project = join(parent, "repo");
  await mkdir(project, { recursive: true });
  git(project, "init", "--initial-branch=main");
  git(project, "config", "user.name", "Test");
  git(project, "config", "user.email", "test@example.invalid");
  await writeFile(join(project, "README.md"), "base\n");
  git(project, "add", ".");
  git(project, "commit", "-m", "initial");
  const work = { state: "running", state_version: 1, title: null, commit_language: null };
  const db = {
    get(sql) {
      if (sql.includes("SELECT project_id FROM works")) return { project_id: "project-1" };
      if (sql.includes("SELECT state, state_version FROM works")) return { ...work };
      if (sql.includes("projects.commit_language")) return { title: work.title, commit_language: work.commit_language };
      if (sql.includes("FROM projects")) {
        return {
          canonical_path: project,
          base_branch: "main",
          allowed_roots_json: JSON.stringify([parent]),
          verification_plan_json: JSON.stringify(verificationPlan),
        };
      }
      return undefined;
    },
  };
  const owlRoot = join(parent, "owl");
  return { parent, project, owlRoot, work, gateway: new GitWorktreeGateway(db, owlRoot) };
}

async function addWorkChange(gateway, workId = "W", file = "feature.txt") {
  const task = await gateway.prepareWorktree({ work_id: workId, task_id: "T1" });
  assert.equal(task.ok, true, task.message);
  await writeFile(join(task.worktree_path, file), "Work feature\n");
  const integrated = await gateway.integrateTask({ work_id: workId, task_id: "T1", worktree_path: task.worktree_path });
  assert.equal(integrated.merged, true, integrated.message);
  return `owl/work/${workId}/work`;
}

function assertNoMergeHead(worktreePath) {
  assert.throws(() => git(worktreePath, "rev-parse", "-q", "--verify", "MERGE_HEAD"));
}

/**
 * The base gained exactly one commit on top of the old base: the Work's
 * content, by the repository's author, with no Owl branch or commit in it.
 */
function assertMergeCommitOnBase(project, result, oldBase, workBranch) {
  assert.equal(result.merge_commit, result.new_base_commit);
  assert.equal(git(project, "rev-parse", "refs/heads/main"), result.merge_commit);
  assert.equal(git(project, "rev-list", "--parents", "-n", "1", result.merge_commit), `${result.merge_commit} ${oldBase}`);
  assert.equal(git(project, "rev-parse", `${result.merge_commit}^{tree}`), git(project, "merge-tree", "--write-tree", oldBase, `refs/heads/${workBranch}`));
  assert.equal(git(project, "log", "--format=%an <%ae>|%cn <%ce>", "-1", result.merge_commit), "Test <test@example.invalid>|Test <test@example.invalid>");
  assert.doesNotMatch(git(project, "log", "--format=%B", "-1", result.merge_commit), /owl|\bW\b/iu);
  assert.equal(git(project, "rev-list", "--count", `${oldBase}..main`), "1");
}

function assertIntegrationOnWorkBranch(owlRoot, workId = "W") {
  const integration = join(owlRoot, ".owl-workspaces", workId, "__work__");
  assert.equal(git(integration, "branch", "--show-current"), `owl/work/${workId}/work`);
  assert.equal(git(integration, "status", "--porcelain=v1", "--untracked-files=all", "--ignored"), "");
}

test("mergeWorkIntoBase verifies the Work branch and advances an unchecked-out base", async (t) => {
  const { project, owlRoot, gateway } = await fixture(t);
  const workBranch = await addWorkChange(gateway);
  await writeFile(join(project, "base-only.txt"), "latest base\n");
  git(project, "add", ".");
  git(project, "commit", "-m", "advance base");
  const oldBase = git(project, "rev-parse", "refs/heads/main");
  git(project, "checkout", "-b", "owner-checkout");

  const result = await gateway.mergeWorkIntoBase({ work_id: "W" });
  assert.equal(result.kind, "merged", result.message);
  assert.equal(result.old_base_commit, oldBase);
  assert.equal(git(project, "rev-parse", "refs/heads/main"), result.new_base_commit);
  assert.equal(git(project, "show", "main:base-only.txt"), "latest base");
  assert.equal(git(project, "show", `${workBranch}:feature.txt`), "Work feature");
  assertMergeCommitOnBase(project, result, oldBase, workBranch);
  assert.deepEqual(result.verification_commands_run, []);
  assert.equal(git(project, "branch", "--show-current"), "owner-checkout");
  assertNoMergeHead(join(owlRoot, ".owl-workspaces", "W", "__work__"));
  assertIntegrationOnWorkBranch(owlRoot);
});

test("mergeWorkIntoBase aborts conflicts and leaves the base ref untouched", async (t) => {
  const { project, owlRoot, gateway } = await fixture(t);
  const task = await gateway.prepareWorktree({ work_id: "W2", task_id: "T1" });
  assert.equal(task.ok, true, task.message);
  await writeFile(join(task.worktree_path, "README.md"), "Work version\n");
  const integrated = await gateway.integrateTask({ work_id: "W2", task_id: "T1", worktree_path: task.worktree_path });
  assert.equal(integrated.merged, true, integrated.message);
  await writeFile(join(project, "README.md"), "Base version\n");
  git(project, "add", "README.md");
  git(project, "commit", "-m", "conflicting base edit");
  const oldBase = git(project, "rev-parse", "refs/heads/main");

  const result = await gateway.mergeWorkIntoBase({ work_id: "W2" });
  assert.equal(result.kind, "conflict");
  assert.deepEqual(result.conflicting_files, ["README.md"]);
  assert.equal(result.aborted, true, result.abort_message);
  assert.equal(git(project, "rev-parse", "refs/heads/main"), oldBase);
  assertNoMergeHead(project);
  assertNoMergeHead(join(owlRoot, ".owl-workspaces", "W2", "__work__"));
  assertIntegrationOnWorkBranch(owlRoot, "W2");
});

test("verification failure reports its command and output and leaves the base ref untouched", async (t) => {
  const plan = [{
    command_id: "fail-check",
    argv: ["node", "-e", "for (let i = 0; i < 100; i++) console.log(i === 0 ? 'stdout beginning' : i === 99 ? 'stdout ending' : 'stdout line ' + i); console.error('stderr ending'); process.exit(7)"],
    cwd: ".",
    env_allowlist: [],
    timeout_seconds: 20,
    stdout_limit: 128,
    stderr_limit: 8_192,
    expected_exit_codes: [0],
    executor: "core",
  }];
  const { project, owlRoot, gateway } = await fixture(t, plan);
  await addWorkChange(gateway);
  const oldBase = git(project, "rev-parse", "refs/heads/main");

  const result = await gateway.mergeWorkIntoBase({ work_id: "W" });
  assert.equal(result.kind, "verification_failed");
  assert.equal(result.command_id, "fail-check");
  assert.deepEqual(result.command, plan[0].argv);
  assert.equal(result.exit_code, 7);
  assert.match(result.output_tail, /stdout ending/);
  assert.doesNotMatch(result.output_tail, /stdout beginning/);
  assert.match(result.output_tail, /stderr ending/);
  assert.equal(git(project, "rev-parse", "refs/heads/main"), oldBase);
  assertNoMergeHead(project);
  assertNoMergeHead(join(owlRoot, ".owl-workspaces", "W", "__work__"));
  assertIntegrationOnWorkBranch(owlRoot);
});

test("mergeWorkIntoBase refuses uncommitted changes that overlap the merge, naming every file", async (t) => {
  const { project, owlRoot, gateway } = await fixture(t);
  await addWorkChange(gateway);
  await writeFile(join(project, "feature.txt"), "owner local change\n");
  const oldBase = git(project, "rev-parse", "refs/heads/main");
  const statusBefore = git(project, "status", "--porcelain=v1", "--untracked-files=all");

  const result = await gateway.mergeWorkIntoBase({ work_id: "W" });

  assert.equal(result.kind, "error", result.message);
  assert.match(result.message, /feature\.txt/);
  assert.deepEqual(result.overlap_files, ["feature.txt"]);
  assert.equal(git(project, "rev-parse", "refs/heads/main"), oldBase);
  assert.equal(git(project, "status", "--porcelain=v1", "--untracked-files=all"), statusBefore);
  assert.equal(await readFile(join(project, "feature.txt"), "utf8"), "owner local change\n");
  assertNoMergeHead(project);
  assertNoMergeHead(join(owlRoot, ".owl-workspaces", "W", "__work__"));
});

test("mergeWorkIntoBase lands the Work as one commit titled by the Work and counts it merged afterwards", async (t) => {
  const { project, work, gateway } = await fixture(t);
  work.title = "Show model names in the activity log\nwith more detail below";
  const workBranch = await addWorkChange(gateway);
  const oldBase = git(project, "rev-parse", "refs/heads/main");

  const result = await gateway.mergeWorkIntoBase({ work_id: "W" });
  assert.equal(result.kind, "merged", result.message);
  assertMergeCommitOnBase(project, result, oldBase, workBranch);
  assert.equal(git(project, "log", "--format=%B", "-1", result.merge_commit), "Show model names in the activity log");

  // The base moves on; the squashed Work still counts as merged.
  git(project, "checkout", "main");
  await writeFile(join(project, "later.txt"), "later\n");
  git(project, "add", "later.txt");
  git(project, "commit", "-m", "later change");
  assert.equal(await gateway.workHasUnmergedChanges({ work_id: "W" }), false);
  const again = await gateway.mergeWorkIntoBase({ work_id: "W" });
  assert.equal(again.kind, "merged", again.message);
  assert.equal(again.merge_commit, null);
  assert.equal(git(project, "rev-parse", "refs/heads/main"), again.old_base_commit);
});

// ---- Core activity reports: merge verification, base merge and the wait for the Git lane ----

