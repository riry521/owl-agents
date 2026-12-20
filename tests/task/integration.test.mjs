import assert from "node:assert/strict";
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import {  join } from "node:path";
import { test } from "node:test";

import { GitWorktreeGateway } from "../../packages/core/dist/git-gateway.js";
import { mergeConflictPaths } from "../../packages/core/dist/workflow-engine.js";
import { createUlid } from "../../packages/db/dist/index.js";
import { createTestCore } from "../helpers/core.mjs";
import { createTestDatabase } from "../helpers/db.mjs";
import { git } from "../helpers/git.mjs";
import { tempDir } from "../helpers/temp.mjs";
import { waitFor } from "../helpers/wait.mjs";
import { necessityFor, criteriaFor } from "../helpers/necessity.mjs";

const TEST_NECESSITY = necessityFor();

async function projectRepo(parent) {
  const project = join(parent, "repo");
  await mkdir(project, { recursive: true });
  git(project, "init", "--initial-branch=main");
  await writeFile(join(project, "README.md"), "base\n");
  await writeFile(join(project, "untouched.txt"), "never changed by a Task\n");
  git(project, "add", ".");
  git(project, "commit", "-m", "initial");
  return project;
}

async function addRejectingSigner(projectPath) {
  // A repository-local signing program that always fails makes every commit fail.
  const program = join(projectPath, ".git", "reject-signing.sh");
  await writeFile(program, "#!/bin/sh\nprintf '%s\\n' 'blocked by test signer' >&2\nexit 1\n");
  await chmod(program, 0o755);
  git(projectPath, "config", "gpg.program", program);
  git(projectPath, "config", "commit.gpgsign", "true");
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

test("a new Task starts from the Work branch and reports only its own changed files", async (t) => {
  const parent = await tempDir(t, "owl-task-base-");
  const project = await projectRepo(parent);
  const gateway = new GitWorktreeGateway(fakeDatabase(parent, project), join(parent, "owl"));

  const first = await gateway.prepareWorktree({ work_id: "W", task_id: "T1" });
  assert.equal(first.ok, true, first.message);
  await writeFile(join(first.worktree_path, "backend.txt"), "from T1\n");
  assert.deepEqual(await gateway.changedPaths({ work_id: "W", task_id: "T1" }), ["backend.txt"]);
  const integrated = await gateway.integrateTask({ work_id: "W", task_id: "T1", worktree_path: first.worktree_path });
  assert.equal(integrated.merged, true, integrated.message);
  assert.equal(integrated.worktree_removed, true, integrated.removal_message);

  // The next Task sees what T1 merged, and T1's file is not its change.
  const second = await gateway.prepareWorktree({ work_id: "W", task_id: "T2" });
  assert.equal(second.ok, true, second.message);
  assert.equal(await readFile(join(second.worktree_path, "backend.txt"), "utf8"), "from T1\n");
  assert.deepEqual(await gateway.changedPaths({ work_id: "W", task_id: "T2" }), []);
  await writeFile(join(second.worktree_path, "README.md"), "edited by T2\n");
  await mkdir(join(second.worktree_path, "web"));
  await writeFile(join(second.worktree_path, "web", "new file.txt"), "untracked\n");
  git(second.worktree_path, "add", "README.md");
  git(second.worktree_path, "commit", "-m", "T2 commits part of its work");
  assert.deepEqual(await gateway.changedPaths({ work_id: "W", task_id: "T2" }), ["README.md", "web/new file.txt"]);
});

test("a merge conflict names the conflicting files", async (t) => {
  const parent = await tempDir(t, "owl-task-conflict-");
  const project = await projectRepo(parent);
  const gateway = new GitWorktreeGateway(fakeDatabase(parent, project), join(parent, "owl"));
  const a = await gateway.prepareWorktree({ work_id: "W", task_id: "A" });
  const b = await gateway.prepareWorktree({ work_id: "W", task_id: "B" });
  await writeFile(join(a.worktree_path, "README.md"), "A\n");
  await writeFile(join(b.worktree_path, "README.md"), "B\n");
  assert.equal((await gateway.integrateTask({ work_id: "W", task_id: "A", worktree_path: a.worktree_path })).merged, true);
  const merge = await gateway.integrateTask({ work_id: "W", task_id: "B", worktree_path: b.worktree_path });
  assert.equal(merge.merged, false);
  assert.deepEqual(mergeConflictPaths(merge.message), ["README.md"]);
  assert.equal(merge.aborted, true, merge.abort_message);

  assert.deepEqual(mergeConflictPaths([
    "Auto-merging src/a.ts",
    "CONFLICT (content): Merge conflict in src/a.ts",
    "CONFLICT (modify/delete): src/b.ts deleted in HEAD and modified in owl/task/W/B.  Version owl/task/W/B of src/b.ts left in tree.",
    "Automatic merge failed; fix conflicts and then commit the result.",
  ].join("\n")), ["src/a.ts", "src/b.ts"]);
});

function workerReport(invocationId, changes) {
  return {
    kind: "report", schema_version: "1.1.0", invocation_id: invocationId, result: "success",
    work_done: "Done.", changes, verification: { status: "passed", acceptance: [{ criterion_id: "AC1", criterion: "c", status: "passed", evidence: "ok" }], checks: [], method: "Checked the result.", integration_check: null }, remaining_issues: [], next_action: "none",
    needs_replanning: false, question_for_manager: null,
  };
}

test("Tasks with and without review are merged, and dependents build on them", async (t) => {
  const seenByCode = {};
  const agentRunner = {
    runManagerPlan: async (request) => request.context?.mode === "plan"
      ? { outcome: "success", report_valid: true, report: { event: "work.planned", tasks: [
          { id: "T1", title: "Write the design note", type: "doc", acceptance: "Note exists.", depends_on: [], required_sections: [], required_tests: [], replaces: [], necessity: TEST_NECESSITY, acceptance_criteria: criteriaFor("Note exists.") },
          { id: "T2", title: "Implement", type: "code", acceptance: "Code exists; verified by the test.", depends_on: ["T1"], required_sections: [], required_tests: [], replaces: [], necessity: TEST_NECESSITY, acceptance_criteria: criteriaFor("Code exists; verified by the test.") },
        ] } }
      : { outcome: "success", report_valid: true, report: { event: "work.completed", summary: "Done." } },
    runWorker: async (request) => {
      const worktree = request.context.worktree;
      if (request.context.task.type === "doc") {
        await writeFile(join(worktree, "design.md"), "# Design\n");
        return { outcome: "success", report_valid: true, report: workerReport(request.invocation_id, [{ file: "design.md", action: "added" }]) };
      }
      seenByCode.design = await readFile(join(worktree, "design.md"), "utf8").catch(() => null);
      await writeFile(join(worktree, "code.mjs"), "export {};\n");
      return { outcome: "success", report_valid: true, report: workerReport(request.invocation_id, [{ file: "code.mjs", action: "added" }]) };
    },
    runReviewer: async (request) => ({
      outcome: "success",
      report_valid: true,
      report: { kind: "review", invocation_id: request.invocation_id },
      review: { verdict: "pass", findings: [], tests: {} },
    }),
    runAdvisor: async () => ({ reply: "" }),
  };
  const { root, db, core } = await createTestCore(t, { agentRunner, dispatcher: { tick_interval_ms: 25 } }, { prefix: "owl-task-integration-" });
  const project = await projectRepo(root);
  const now = new Date().toISOString();
  await db.createWriteLane().transact((transaction) => {
    transaction.run("INSERT INTO owners (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)", "owner:default", "Owner", now, now);
    transaction.run(
      `INSERT INTO projects
         (id, owner_id, name, canonical_path, base_branch, allowed_roots_json,
          verification_plan_json, worktree_prepare_argv_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'main', ?, '[]', '[]', ?, ?)`,
      "project:integration", "owner:default", "Integration", project, JSON.stringify([root]), now, now,
    );
  });
  await core.start();
  const created = await core.createWork({
    request_id: createUlid(),
    idempotency_key: "test:integration-create",
    expected_version: 0,
    payload: { title: "Integration", summary: "x", size: "normal", project_id: "project:integration" },
  });
  const workId = created.data.work_id;
  await core.startWork(workId, { request_id: createUlid(), idempotency_key: "test:integration-start", expected_version: created.version, payload: { mode: "normal" } });

  const done = await waitFor(() => {
    const rows = db.all("SELECT manager_task_id, status, worktree_state FROM tasks WHERE work_id = ? ORDER BY manager_task_id", workId);
    return rows.length === 2 && rows.every((row) => row.status === "completed") ? rows : null;
  }, { timeoutMs: 15_000, message: "both Tasks to complete" });
  assert.deepEqual(done?.map((row) => ({ ...row })), [
    { manager_task_id: "T1", status: "completed", worktree_state: "merged" },
    { manager_task_id: "T2", status: "completed", worktree_state: "merged" },
  ]);
  // T2 started from the Work branch, so it saw the note T1 merged.
  assert.equal(seenByCode.design, "# Design\n");
  const workBranch = `owl/work/${workId}/work`;
  assert.equal(git(project, "show", `${workBranch}:design.md`), "# Design");
  assert.equal(git(project, "show", `${workBranch}:code.mjs`), "export {};");
  const docsTaskId = db.get("SELECT id FROM tasks WHERE work_id = ? AND manager_task_id = 'T1'", workId).id;
  await assert.rejects(access(join(root, ".owl-workspaces", workId, docsTaskId)), "the merged Task worktree is removed");

  // Artifacts are the files each Task changed, not the whole checkout.
  const artifacts = db.all(
    "SELECT tasks.manager_task_id AS task, artifacts.path FROM artifacts JOIN tasks ON tasks.id = artifacts.task_id WHERE artifacts.work_id = ? ORDER BY 1, 2",
    workId,
  );
  assert.deepEqual(artifacts.map((row) => [row.task, row.path]), [["T1", "design.md"], ["T2", "code.mjs"]]);
});

test("a rejected commit reaches the Manager as a commit failure, not a merge conflict", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "owl-task-commit-replan-"))); // helpers-exempt: the Git gateway needs the db and the root before the Core exists, so cleanup is ordered by hand below
  const db = createTestDatabase(root);
  const project = await projectRepo(root);
  const now = new Date().toISOString();
  await db.createWriteLane().transact((transaction) => {
    transaction.run("INSERT INTO owners (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)", "owner:default", "Owner", now, now);
    transaction.run(
      `INSERT INTO projects
         (id, owner_id, name, canonical_path, base_branch, allowed_roots_json,
          verification_plan_json, worktree_prepare_argv_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'main', ?, '[]', '[]', ?, ?)`,
      "project:commit-failure", "owner:default", "Commit failure", project, JSON.stringify([root]), now, now,
    );
  });
  await addRejectingSigner(project);

  let replanReason = null;
  const { core } = await createTestCore(t, {
    db,
    git: new GitWorktreeGateway(db, root),
    agentRunner: {
      runManagerPlan: async (request) => {
        if (request.context?.mode === "plan") {
          return { outcome: "success", report_valid: true, report: { event: "work.planned", tasks: [
            { id: "T1", title: "Write the design", type: "doc", acceptance: "The note exists.", depends_on: [], required_sections: [], required_tests: [], replaces: [], necessity: TEST_NECESSITY, acceptance_criteria: criteriaFor("The note exists.") },
          ] } };
        }
        if (request.context?.mode === "replan") {
          replanReason = request.context.trigger;
          return { outcome: "failed", message: "Stop after capturing the replan reason." };
        }
        return { outcome: "success", report_valid: true, report: {
          tasks: request.tasks ?? [], event: null,
          verdict: { verdict: "complete", summary: "Done.", missing: [], lessons: [] },
        } };
      },
      runWorker: async (request) => {
        const path = join(request.context.worktree, "docs", "designs", "x.md");
        await mkdir(join(request.context.worktree, "docs", "designs"), { recursive: true });
        await writeFile(path, "The signer rejects the commit of this file.\n");
        return { outcome: "success", report_valid: true, report: workerReport(request.invocation_id, [{ file: "docs/designs/x.md", action: "added" }]) };
      },
      runReviewer: async () => ({ outcome: "failed", message: "The document Task does not need review." }),
      runAdvisor: async () => ({ reply: "" }),
    },
    owlRoot: root,
    dispatcher: { tick_interval_ms: 25, manager_retry_delay_ms: 1 },
  });
  t.after(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  await core.start();
  const created = await core.createWork({
    request_id: createUlid(),
    idempotency_key: "test:commit-failure-create",
    expected_version: 0,
    payload: { title: "Commit failure", summary: "x", size: "normal", project_id: "project:commit-failure" },
  });
  const workId = created.data.work_id;
  await core.startWork(workId, {
    request_id: createUlid(),
    idempotency_key: "test:commit-failure-start",
    expected_version: created.version,
    payload: { mode: "normal" },
  });

  await waitFor(() => replanReason, { timeoutMs: 15_000, message: "the replan reason" });

  const trigger = replanReason.tasks[0];
  assert.equal(trigger.kind, "task_integration_failed");
  assert.equal(trigger.failure_kind, "commit_failure");
  assert.deepEqual(trigger.merge_conflict_files, []);
  assert.match(trigger.message, /could not commit the Task's changes:[\s\S]*blocked by test signer/);
  const failure = JSON.parse(db.get(
    "SELECT payload_json FROM events WHERE work_id = ? AND type = 'verification.completed' ORDER BY sequence DESC LIMIT 1",
    workId,
  ).payload_json);
  assert.equal(failure.failure_kind, "commit_failure");
  assert.match(failure.failure_message, /could not commit the Task's changes:[\s\S]*blocked by test signer/);
  assert.match(failure.stderr_tail, /blocked by test signer/);
  const task = db.get("SELECT status, worktree_state, worktree_path FROM tasks WHERE work_id = ?", workId);
  assert.ok(["failed", "judgement_waiting"].includes(task.status));
  assert.equal(task.worktree_state, "active");
  await access(task.worktree_path);
});

