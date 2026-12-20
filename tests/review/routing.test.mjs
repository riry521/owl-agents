import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { decideReviewRouting } from "../../packages/core/dist/review-routing.js";
import { createUlid } from "../../packages/db/dist/index.js";
import {
  DEFAULT_REVIEW_ROUTING_SETTINGS,
} from "../../packages/shared/dist/review-routing-settings.js";
import { createRetryingTestCore } from "../helpers/cleanup.mjs";
import { git } from "../helpers/git.mjs";
import { disablePlanQuality } from "../helpers/plan-quality.mjs";
import { waitFor } from "../helpers/wait.mjs";
import os from "node:os";
// Some runners start tests with an empty environment; child processes need PATH and HOME.
process.env.PATH ||= [process.execPath.replace(/\/[^/]+$/u, ""), "/usr/bin", "/bin"].join(":");
process.env.HOME ||= os.homedir();

const settings = DEFAULT_REVIEW_ROUTING_SETTINGS;
const file = (path, added = 1, deleted = 0) => ({ path, added_lines: added, deleted_lines: deleted, binary: false });
const facts = { line_counts_approximate: false, delegated: false, gate_failures: 0, rejections: 0, settings };
const skipTask = { type: "code", review_override: "false", review_decision: null };
const codes = (decision) => decision.forced_reasons.map((reason) => reason.code);

test("routing forces a review for each condition just above its threshold and not at it", () => {
  const route = (extra) => decideReviewRouting({ ...facts, task: skipTask, files: [file("src/a.ts", 10)], ...extra });
  assert.equal(route({}).required, false);
  assert.match(route({}).skip_reason, /override_false; within thresholds \(1 files, 10 lines\)/);
  assert.equal(route({ files: [file("a.ts", 80)] }).required, false);
  assert.deepEqual(codes(route({ files: [file("a.ts", 60, 21)] })), ["changed_lines_over"]);
  assert.equal(route({ files: [file("a.ts"), file("b.ts"), file("c.ts")] }).required, false);
  assert.deepEqual(codes(route({ files: [file("a.ts"), file("b.ts"), file("c.ts"), file("d.ts")] })), ["changed_files_over"]);
  const sensitive = route({ files: [file("packages/db/migrations/x.sql")] }); // helpers-exempt: migration path is input data
  assert.deepEqual(sensitive.forced_reasons.map((reason) => [reason.code, reason.group, reason.measured]), [["sensitive_path", "migration", ["packages/db/migrations/x.sql"]]]); // helpers-exempt: migration path is input data
  assert.deepEqual(codes(route({ delegated: true })), ["hybrid_delegation"]);
  assert.deepEqual(codes(route({ gate_failures: 1 })), ["gate_failure_history"]);
  assert.deepEqual(codes(route({ rejections: 1 })), ["rejection_history"]);
  assert.deepEqual(codes(route({ files: null })), ["changed_files_over"]);
  assert.equal(route({ files: null }).forced_reasons[0].detail, "diff unavailable");
});
async function seedProject(db, root, project) {
  const now = new Date().toISOString();
  const plan = [{
    command_id: "project-check", argv: [process.execPath, "-e", "process.exit(0)"],
    cwd: ".", env_allowlist: [], timeout_seconds: 10, stdout_limit: 1024, stderr_limit: 1024, expected_exit_codes: [0], executor: "core",
  }];
  await db.createWriteLane().transact((transaction) => {
    transaction.run("INSERT INTO owners (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)", "owner:default", "Owner", now, now);
    transaction.run(
      `INSERT INTO projects
         (id, owner_id, name, canonical_path, base_branch, allowed_roots_json,
          verification_plan_json, worktree_prepare_argv_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'main', ?, ?, '[]', ?, ?)`,
      "project:routing", "owner:default", "Routing", project, JSON.stringify([root]), JSON.stringify(plan), now, now,
    );
  });
}

/** Run one code Task the Manager marked `review: false`, writing `files` ({ path: contents }), and report what Core did. */
async function runSkippedReviewTask(t, files, configure, opts = {}) {
  const agentRunner = {
    runManagerPlan: async (request) => request.context?.mode === "plan"
      ? { outcome: "success", report_valid: true, report: { event: "work.planned", tasks: [
          ...(opts.tasks ?? [{ id: "T1", title: "Small fix", type: "code", acceptance: "Fixed.", review: false, depends_on: [], replaces: [] }]),
        ] } }
      : { outcome: "success", report_valid: true, report: { event: "work.completed", summary: "Done." } },
    runWorker: async (request) => {
      await opts.onWorker?.(core);
      const step = opts.steps?.[request.context.task.title] ?? { files, remove: opts.remove ?? [] };
      for (const path of step.remove) await rm(join(request.context.worktree, path));
      for (const [path, contents] of Object.entries(step.files)) {
        await mkdir(dirname(join(request.context.worktree, path)), { recursive: true });
        await writeFile(join(request.context.worktree, path), contents);
      }
      await opts.afterWrite?.(request.context.worktree);
      return {
        outcome: "success", report_valid: true,
        report: {
          kind: "report", invocation_id: request.invocation_id, result: "success", schema_version: "1.1.0",
          work_done: "Done.", changes: [...Object.keys(step.files).map((file) => ({ file, action: "added" })), ...step.remove.map((file) => ({ file, action: "deleted" }))],
          remaining_issues: [], next_action: "none", needs_replanning: false, question_for_manager: null,
          verification: { status: "passed", acceptance: [{ criterion_id: "AC1", criterion: "c", status: "passed", evidence: "ok" }], checks: [], method: "Checked.", integration_check: request.context.hybrid_mode ? { status: "passed", evidence: "Nothing to integrate." } : null },
        },
      };
    },
    runReviewer: async (request) => ({
      outcome: "success", report_valid: true, report: { kind: "review", invocation_id: request.invocation_id },
      review: { verdict: "pass", findings: [], tests: {} },
    }),
    runAdvisor: async () => ({ reply: "" }),
  };
  const { root, db, core } = await createRetryingTestCore(t, { agentRunner, dispatcher: { tick_interval_ms: 25 } }, { prefix: "owl-review-routing-" });
  const project = join(root, "repo");
  await mkdir(project, { recursive: true });
  git(project, "init", "--initial-branch=main");
  await writeFile(join(project, "README.md"), "base\n");
  for (const [path, contents] of Object.entries(opts.baseFiles ?? {})) {
    await mkdir(dirname(join(project, path)), { recursive: true });
    await writeFile(join(project, path), contents);
  }
  git(project, "add", ".");
  git(project, "commit", "-m", "initial");
  await seedProject(db, root, project);
  await core.start();
  await disablePlanQuality(db);
  if (configure) await configure(core);
  const created = await core.createWork({
    request_id: createUlid(), idempotency_key: `test:${createUlid()}`, expected_version: 0,
    payload: { title: "Routing", summary: "x", size: "normal", project_id: opts.projectless ? null : "project:routing" },
  });
  const workId = created.data.work_id;
  await core.startWork(workId, { request_id: createUlid(), idempotency_key: `test:${createUlid()}`, expected_version: created.version, payload: { mode: "normal" } });
  const expected = opts.tasks?.at(-1)?.title ?? "Small fix";
  // `untilVerified` is for Tasks that are routed correctly but cannot finish afterwards (git cannot commit an unreadable file).
  const task = await waitFor(() => opts.untilVerified
    ? db.get("SELECT t.* FROM tasks t WHERE t.work_id = ? AND t.title = ? AND EXISTS (SELECT 1 FROM events e WHERE e.task_id = t.id AND e.type = 'verification.completed') AND EXISTS (SELECT 1 FROM agent_runs r WHERE r.work_id = t.work_id AND r.role = 'reviewer')", workId, expected)
    : db.get("SELECT * FROM tasks WHERE work_id = ? AND status = 'completed' AND title = ?", workId, expected), { timeoutMs: 20_000, intervalMs: 25, message: "the Task to complete" });
  assert.ok(task, "the Task completed");
  const verification = JSON.parse(db.get("SELECT payload_json FROM events WHERE task_id = ? AND type = 'verification.completed' ORDER BY rowid LIMIT 1", task.id).payload_json);
  const reviewerRuns = db.get("SELECT COUNT(*) AS n FROM agent_runs WHERE work_id = ? AND role = 'reviewer'", workId).n;
  return { task, verification, reviewerRuns, db, core, workId, root };
}

test("a small Task marked not-required completes with no Reviewer, after Core verification, and records why", async (t) => {
  const { task, verification, reviewerRuns } = await runSkippedReviewTask(t, { "src/fix.js": "export const x = 1;\n" });
  assert.equal(reviewerRuns, 0);
  assert.equal(task.review_decision, "not_required");
  assert.equal(verification.outcome, "pass");
  assert.equal(verification.review_required, false);
  assert.equal(verification.verification.source, "project_verification_plan");
  assert.deepEqual(verification.verification.commands.map((command) => [command.command_id, command.passed]), [["project-check", true]]);
  assert.equal(verification.review_routing.base, "override_false");
  assert.match(verification.review_routing.skip_reason, /within thresholds \(1 files, 1 lines\)/);
  assert.deepEqual(JSON.parse(task.review_decision_json), verification.review_routing);
});

test("a Task marked not-required still gets the Reviewer when it touches a sensitive path", async (t) => {
  const { task, verification, reviewerRuns } = await runSkippedReviewTask(t, { "packages/db/migrations/099_x.sql": "SELECT 1;\n" }); // helpers-exempt: migration path is input data
  assert.ok(reviewerRuns >= 1);
  assert.equal(task.review_decision, "required");
  const reasons = verification.review_routing.forced_reasons;
  assert.ok(reasons.every((reason) => reason.code === "sensitive_path"));
  assert.ok(reasons.some((reason) => reason.group === "migration" && reason.measured.includes("packages/db/migrations/099_x.sql"))); // helpers-exempt: migration path is input data
});

test("a measurement that throws requires the Reviewer and records the reason in the routing", async (t) => {
  const { task, verification, reviewerRuns } = await runSkippedReviewTask(t, { "src/fix.js": "export const x = 1;\n" }, (core) => {
    core.git.diffStats = async () => { throw new Error("diff exploded"); };
  });
  assert.ok(reviewerRuns >= 1);
  assert.equal(task.review_decision, "required");
  const reason = verification.review_routing.forced_reasons.find((entry) => /could not be measured/.test(entry.detail));
  assert.ok(reason && reason.detail.includes("diff exploded"));
});
