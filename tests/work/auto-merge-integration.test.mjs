import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { createUlid } from "../../packages/db/dist/index.js";
import { command, createTestCore } from "../helpers/core.mjs";
import { necessityFor, criteriaFor } from "../helpers/necessity.mjs";
import { git } from "../helpers/git.mjs";
import { waitFor as pollFor } from "../helpers/wait.mjs";

function commandEnvelope(payload, suffix, expectedVersion = 0) {
  return command(payload, `test:${suffix}:${createUlid()}`, expectedVersion);
}

function workerReport(invocationId) {
  return {
    kind: "report",
    schema_version: "1.1.0",
    invocation_id: invocationId,
    result: "success",
    work_done: "Done.",
    changes: [],
    verification: { status: "passed", acceptance: [{ criterion_id: "AC1", criterion: "c", status: "passed", evidence: "ok" }], checks: [], method: "Checked the result.", integration_check: null },
    remaining_issues: [],
    next_action: "none",
    needs_replanning: false,
    question_for_manager: null,
  };
}

function managerComplete(request) {
  return {
    outcome: "success",
    report_valid: true,
    report: {
      tasks: request.tasks ?? [],
      event: null,
      verdict: { verdict: "complete", summary: "Done.", missing: [], lessons: [] },
    },
  };
}

const waitForValue = (read) => pollFor(read, { timeoutMs: 15_000, intervalMs: 25 });

async function openFixture(t, { verificationPlan = [], autoPush = false, beforeFinalize = async () => {}, onWorker = async () => {}, onReplan = null } = {}) {
  const agentRunner = {
    runManagerPlan: async (request) => request.mode === "finalize"
      ? (await beforeFinalize(request), managerComplete(request))
      : request.mode === "replan" && onReplan !== null
        ? onReplan(request)
        : { outcome: "failed", message: `Unexpected Manager mode: ${request.mode}` },
    runWorker: async (request) => {
      await onWorker(request);
      return { outcome: "success", report_valid: true, report: workerReport(request.invocation_id) };
    },
    runReviewer: async (request) => ({
      outcome: "success",
      report_valid: true,
      report: { kind: "review", invocation_id: request.invocation_id },
      review: { verdict: "pass", findings: [], tests: {} },
    }),
    runAdvisor: async () => ({ reply: "" }),
  };
  const { root, db, core } = await createTestCore(
    t,
    { agentRunner, dispatcher: { tick_interval_ms: 25, manager_retry_delay_ms: 1 } },
    { prefix: "owl-work-auto-merge-", start: true },
  );

  const project = join(root, "project");
  await mkdir(project);
  git(project, "init", "--initial-branch=main");
  git(project, "config", "user.name", "Test");
  git(project, "config", "user.email", "test@example.invalid");
  await writeFile(join(project, "README.md"), "base version\n");
  git(project, "add", ".");
  git(project, "commit", "-m", "initial");
  const remote = join(root, "remote.git");
  git(root, "init", "--bare", "--initial-branch=main", remote);
  git(project, "remote", "add", "origin", remote);
  git(project, "push", "--porcelain", "-u", "origin", "main");

  const registered = await core.createProject(commandEnvelope({
    name: "Auto merge integration project",
    canonical_path: project,
    base_branch: "main",
    allowed_roots: [root],
    verification_plan: verificationPlan,
  }, "project"));
  if (autoPush) {
    await db.createWriteLane().transact((tx) => {
      tx.run("UPDATE projects SET auto_push = 1 WHERE id = ?", registered.data.id);
      return null;
    });
  }
  const mergeCalls = [];
  const gateway = core.gitGateway();
  const mergeWorkIntoBase = gateway.mergeWorkIntoBase.bind(gateway);
  gateway.mergeWorkIntoBase = async (request) => {
    mergeCalls.push(request.work_id);
    return mergeWorkIntoBase(request);
  };
  return { root, project, remote, db, core, projectId: registered.data.id, mergeCalls };
}

async function startSmallWork(core, projectId, suffix) {
  const created = await core.createWork(commandEnvelope({
    title: `Auto merge ${suffix}`,
    summary: "Write the requested output file.",
    size: "small",
    project_id: projectId,
  }, `${suffix}-create`));
  await core.startWork(created.data.work_id, commandEnvelope({ mode: "small" }, `${suffix}-start`, created.version));
  return created.data.work_id;
}

async function waitForTerminalDecision(db, workId) {
  const state = await waitForValue(() => {
    const value = db.get("SELECT state FROM works WHERE id = ?", workId)?.state;
    return value === "completed" || value === "judgement_waiting" ? value : null;
  });
  assert.ok(state, `Work reached completion or judgement_waiting (state=${db.get("SELECT state FROM works WHERE id = ?", workId)?.state})`);
  return state;
}

test("Core auto-merges a completed Project Work into main and cleans its integration worktree and branch", async (t) => {
  const { project, db, core, projectId, mergeCalls } = await openFixture(t, {
    onWorker: async (request) => writeFile(join(request.context.worktree, "feature.mjs"), "export {};\n"),
  });
  const oldMain = git(project, "rev-parse", "refs/heads/main");
  const workId = await startSmallWork(core, projectId, "success");
  const integrationPath = join(dirname(project), ".owl-workspaces", workId, "__work__");

  const workState = await waitForTerminalDecision(db, workId);
  assert.equal(workState, "completed", JSON.stringify({
    alert: db.get("SELECT payload_json FROM events WHERE work_id = ? AND type = 'system.alert' ORDER BY sequence DESC LIMIT 1", workId),
    decision: db.get("SELECT reason FROM decisions WHERE work_id = ? AND status = 'open'", workId),
    task: db.get("SELECT status, worktree_path, last_error_key FROM tasks WHERE work_id = ?", workId),
  }));
  assert.equal(db.get("SELECT state FROM works WHERE id = ?", workId).state, "completed");
  assert.deepEqual(mergeCalls, [workId]);
  assert.notEqual(git(project, "rev-parse", "refs/heads/main"), oldMain);
  assert.equal(git(project, "show", "main:feature.mjs"), "export {};");
  const mergeCommit = git(project, "rev-parse", "refs/heads/main");
  assert.equal(git(project, "rev-list", "--parents", "-n", "1", "main"), `${mergeCommit} ${oldMain}`);
  assert.equal(git(project, "log", "-1", "--format=%s", "main"), db.get("SELECT title FROM works WHERE id = ?", workId).title);
  assert.doesNotMatch(git(project, "log", "main", "--format=%an %ae %B"), /owl|Owl Agent/u);

  const cleanupComplete = await waitForValue(() =>
    !existsSync(integrationPath) && git(project, "branch", "--list", `owl/work/${workId}/work`) === "",
  );
  assert.equal(cleanupComplete, true, "Core removes the integration worktree and Work branch after completion");
  assert.equal(git(project, "worktree", "list", "--porcelain").includes(integrationPath), false);
  assert.equal(git(project, "branch", "--list", `owl/work/${workId}/work`), "");
  assert.equal(await waitForValue(() => git(project, "branch", "--list", "owl/*") === ""), true);
  assert.ok(await waitForValue(() => db.get("SELECT id FROM events WHERE work_id = ? AND type = 'work.branches_deleted'", workId)));
  assert.equal(existsSync(join(dirname(project), ".owl-workspaces", workId)), false);
  assert.equal(db.get("SELECT worktree_state FROM tasks WHERE work_id = ?", workId).worktree_state, "merged");
  assert.equal(db.get("SELECT COUNT(*) AS n FROM events WHERE work_id = ? AND type = 'task.worktree.discarded'", workId).n, 0);
});

test("Core hands a real merge conflict to a conflict-resolution Task, opens no Decision, and merges after the retry", async (t) => {
  let conflictCommitted = false;
  let replanned = false;
  const { project, db, core, projectId, mergeCalls } = await openFixture(t, {
    onWorker: async (request) => {
      const cwd = request.context.worktree;
      if (!replanned) {
        await writeFile(join(cwd, "README.md"), "Work version\n");
        await writeFile(join(cwd, "check.mjs"), "export {};\n");
        return;
      }
      // The resolution Task brings the latest main into the Work and settles the conflict.
      try { git(cwd, "merge", "--no-commit", "main"); } catch { /* the conflict is expected */ }
      await writeFile(join(cwd, "README.md"), "resolved version\n");
      git(cwd, "add", "README.md");
      git(cwd, "commit", "-m", "resolve conflict with main");
    },
    beforeFinalize: async () => {
      if (conflictCommitted) return;
      conflictCommitted = true;
      await writeFile(join(project, "README.md"), "conflicting main version\n");
      git(project, "add", "README.md");
      git(project, "commit", "-m", "conflicting main edit");
    },
    onReplan: (request) => {
      replanned = true;
      const resolveTask = {
        id: "resolve-conflict", title: "Resolve the base merge conflict", type: "doc", necessity: necessityFor(),
        acceptance_criteria: criteriaFor("README.md is resolved against main."), depends_on: [], context: "", notes: "", review: false,
        required_sections: [], required_tests: [], wait_for: null, base_sync_only: null, replaces: [],
      };
      return { outcome: "success", report_valid: true, report: { tasks: [...(request.tasks ?? []), resolveTask], event: "task.replanned" } };
    },
  });
  const workId = await startSmallWork(core, projectId, "conflict-resolve");

  const finalState = await waitForTerminalDecision(db, workId);
  assert.equal(finalState, "completed");
  assert.equal(db.get("SELECT COUNT(*) AS n FROM decisions WHERE work_id = ?", workId).n, 0);
  assert.equal(mergeCalls.length, 2, "the integration was retried after the resolution Task");
  assert.equal(git(project, "show", "main:README.md"), "resolved version");
});

/** A Work whose merge keeps conflicting: main is changed once, and each conflict-resolution Task resolves nothing. */

test("Core keeps main unchanged and opens a Decision when Project verification fails", async (t) => {
  const verificationPlan = [{
    command_id: "fail-check",
    argv: ["node", "-e", "const failed = process.cwd().endsWith('__work__'); if (failed) console.error('verification failed'); process.exit(failed ? 7 : 0)"],
    cwd: ".",
    env_allowlist: [],
    timeout_seconds: 15,
    stdout_limit: 1_024,
    stderr_limit: 1_024,
    expected_exit_codes: [0],
    executor: "core",
  }];
  const { project, db, core, projectId, mergeCalls } = await openFixture(t, {
    verificationPlan,
    onWorker: async (request) => writeFile(join(request.context.worktree, "feature.mjs"), "export {};\n"),
  });
  const oldMain = git(project, "rev-parse", "refs/heads/main");
  const workId = await startSmallWork(core, projectId, "verification-failed");

  assert.equal(await waitForTerminalDecision(db, workId), "judgement_waiting");
  // The Work-branch verification fails before the merge, so the merge is never attempted.
  assert.deepEqual(mergeCalls, []);
  assert.equal(git(project, "rev-parse", "refs/heads/main"), oldMain);
  assert.notEqual(db.get("SELECT state FROM works WHERE id = ?", workId).state, "completed");
  const verification = JSON.parse(db.get("SELECT payload_json FROM events WHERE work_id = ? AND type = 'work.integration_verification_completed'", workId).payload_json);
  assert.equal(verification.status, "failed");
  assert.equal(verification.failed_command_id, "fail-check");
  assert.match(verification.commands[0].stderr_tail, /verification failed/u);
  assert.ok(db.get("SELECT reason FROM decisions WHERE work_id = ? AND status = 'open'", workId));
});

test("Core auto-pushes the merged base only when the Project option is enabled", async (t) => {
  const enabled = await openFixture(t, {
    autoPush: true,
    onWorker: async (request) => writeFile(join(request.context.worktree, "feature.mjs"), "export {};\n"),
  });
  const workId = await startSmallWork(enabled.core, enabled.projectId, "auto-push-enabled");
  assert.equal(await waitForTerminalDecision(enabled.db, workId), "completed");
  const pushed = await waitForValue(() => enabled.db.get("SELECT payload_json FROM events WHERE work_id = ? AND type = 'work.pushed'", workId));
  assert.ok(pushed);
  const payload = JSON.parse(pushed.payload_json);
  assert.equal(git(enabled.remote, "rev-parse", "refs/heads/main"), git(enabled.project, "rev-parse", "refs/heads/main"));
  assert.equal(payload.new_remote_commit, git(enabled.remote, "rev-parse", "refs/heads/main"));

  const disabled = await openFixture(t, {
    onWorker: async (request) => writeFile(join(request.context.worktree, "feature.mjs"), "export {};\n"),
  });
  const originalRemote = git(disabled.remote, "rev-parse", "refs/heads/main");
  const disabledWork = await startSmallWork(disabled.core, disabled.projectId, "auto-push-disabled");
  assert.equal(await waitForTerminalDecision(disabled.db, disabledWork), "completed");
  assert.ok(await waitForValue(() => disabled.db.get("SELECT id FROM events WHERE work_id = ? AND type = 'work.branches_deleted'", disabledWork)));
  assert.equal(git(disabled.remote, "rev-parse", "refs/heads/main"), originalRemote);
  assert.equal(disabled.db.get("SELECT COUNT(*) AS n FROM events WHERE work_id = ? AND type = 'work.pushed'", disabledWork).n, 0);
});

