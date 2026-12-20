import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { createTaskPlanInTransaction, createWorkInTransaction, NoopGitGateway, WorkflowEngine } from "../../packages/core/dist/index.js";
import { readPausedReviewerWait } from "../../packages/core/dist/provider-pause-reviewer-wait.js";
import { openTestDatabase } from "../helpers/db.mjs";
import { waitFor } from "../helpers/wait.mjs";
import os from "node:os";
// Some runners start tests with an empty environment; child processes need PATH and HOME.
process.env.PATH ||= [process.execPath.replace(/\/[^/]+$/u, ""), "/usr/bin", "/bin"].join(":");
process.env.HOME ||= os.homedir();

const NOW = "2030-01-02T03:04:05.000Z";

const waitUntil = (predicate, message) => waitFor(predicate, { timeoutMs: 5_000, intervalMs: 10, message });

async function setReviewerRole(db, provider, model) {
  await db.createWriteLane().transact((tx) => {
    tx.run("DELETE FROM settings WHERE key = 'model_settings'");
    tx.run(
      "INSERT INTO settings (key, owner_id, schema_version, value_json, updated_at) VALUES ('model_settings', 'owner:default', '1.0.0', ?, ?)",
      JSON.stringify({ version: 1, roles: [
        { role: "worker", provider: "anthropic", model: "claude-test" },
        { role: "reviewer", provider, model },
      ] }),
      NOW,
    );
  });
}

// Leaves one Task in `verifying` whose Reviewer launch was withheld because openai is paused.
async function harness(t, { pausedProviders = ["openai"] } = {}) {
  let workflow;
  t.after(async () => { await workflow?.stop(); });
  const { root, db } = await openTestDatabase(t, { prefix: "owl-review-retry-" });
  const paused = new Set(pausedProviders);
  const launches = [];
  const workId = await db.createWriteLane().transact((tx) => {
    const work = createWorkInTransaction(tx, { title: "Review retry", summary: "Retry review", size: "normal", project_id: null });
    tx.run("UPDATE works SET state = 'running' WHERE id = ?", work.id);
    const [task] = createTaskPlanInTransaction(tx, work.id, [{ id: "REVIEW", title: "Review me", type: "code", acceptance: "Pass", depends_on: [] }]);
    tx.run("UPDATE tasks SET review_override = 'true' WHERE id = ?", task.id);
    return work.id;
  });
  await setReviewerRole(db, "openai", "codex-test");
  workflow = new WorkflowEngine({
    db,
    agentRunner: {
      runWorker: async (request) => (await writeValidFile(request), {
        outcome: "success", report_valid: true,
        report: { result: "success", verification: { status: "passed", acceptance: [{ criterion_id: "AC1", criterion: "c", status: "passed", evidence: "ok" }], checks: [] } },
        skill_feedback: null,
      }),
      runReviewer: async () => {
        launches.push(db.get("SELECT provider FROM agent_runs WHERE role = 'reviewer' ORDER BY created_at DESC LIMIT 1").provider);
        return {
          outcome: "success", report_valid: true, report: { result: "success" },
          review: { verdict: "pass", findings: [], tests: { passed: true } }, skill_feedback: null,
        };
      },
    },
    git: Object.assign(new NoopGitGateway(), { prepareWorktree: async () => ({ ok: true, worktree_path: root }) }),
    owlRoot: root,
    dataDir: root,
    providerPauseController: {
      isPaused: (provider) => paused.has(provider),
      noteProviderSucceeded: async () => {},
    },
  });
  workflow.start();
  await workflow.resolveDependencies(workId);
  await workflow.launchReady(workId);
  await workflow.drainPipelines();
  const taskId = db.get("SELECT id FROM tasks WHERE manager_task_id = 'REVIEW'").id;
  assert.equal(db.get("SELECT status FROM tasks WHERE id = ?", taskId).status, "verifying");
  assert.equal(readPausedReviewerWait(db, taskId)?.provider, "openai");
  assert.deepEqual(launches, []);
  return { db, workflow, paused, launches, taskId };
}

async function assertCompletedWith(ctx, provider) {
  await waitUntil(() => ctx.db.get("SELECT status FROM tasks WHERE id = ?", ctx.taskId).status === "completed", "task completion");
  assert.deepEqual(ctx.launches, [provider]);
  assert.equal(readPausedReviewerWait(ctx.db, ctx.taskId), undefined);
}

async function writeValidFile(request) {
  await writeFile(join(request.context.worktree, "a.mjs"), "export const x = 1;\n");
}

test("switching the Reviewer role to an unpaused provider launches the waiting Review", async (t) => {
  const ctx = await harness(t);
  await setReviewerRole(ctx.db, "orca", "orca-test");
  ctx.paused.delete("openai");
  ctx.workflow.resumeProvider("openai");
  ctx.workflow.retryWaitingReviews();
  await assertCompletedWith(ctx, "orca");
});
