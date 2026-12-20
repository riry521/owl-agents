import assert from "node:assert/strict";
import { copyFile, readdir, writeFile } from "node:fs/promises";
import {  join } from "node:path";
import { test } from "node:test";

import {  reduceTask } from "../../packages/core/dist/index.js";
import { reduceTaskInTransaction } from "../../packages/core/dist/state-reducer.js";
import { openTestDatabase } from "../helpers/db.mjs";
import { createUlid, openDatabase } from "../../packages/db/dist/index.js";
import { createTestCore, command } from "../helpers/core.mjs";
import { withNecessity } from "../helpers/necessity.mjs";
import { migrationsDir } from "../helpers/paths.mjs";
import { tempDir } from "../helpers/temp.mjs";
import { waitFor } from "../helpers/wait.mjs";
import { readManagerTrigger } from "../../packages/core/dist/replan-queue-store.js";

// Reviewer failures are counted in tasks.reviewer_failure_count, which
// Worker starts and successes never reset, and a Manager replan gives the
// Task its review rounds back without colliding with its earlier reviews
// rows (reviews.round is a per-Task sequence).

function commandEnvelope(payload, suffix, expectedVersion = 0) {
  return command(payload, `test:${suffix}:${createUlid()}`, expectedVersion);
}

async function openCore(t, agentRunner, git) {
  const { root, db, core } = await createTestCore(t, { agentRunner: withNecessity(agentRunner), git, dispatcher: { tick_interval_ms: 25 } }, { prefix: "owl-reviewer-budget-" });
  if (git) git.prepareWorktree = async () => ({ ok: true, worktree_path: root });
  await core.start();
  return { db, core };
}

async function startWork(core, suffix) {
  const created = await core.createWork(commandEnvelope({ title: suffix, summary: "Exercise the Reviewer budget.", size: "normal", project_id: null }, `${suffix}-create`));
  await core.startWork(created.data.work_id, commandEnvelope({ mode: "normal" }, `${suffix}-start`, created.version));
  return created.data.work_id;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function workerReport(invocationId) {
  return {
    kind: "report",
    schema_version: "1.1.0",
    invocation_id: invocationId,
    result: "success",
    work_done: "Done.",
    changes: [],
    verification: { status: "passed", acceptance: [{ criterion_id: "AC1", criterion: "c", status: "passed", evidence: "ok" }], checks: [], method: "Checked.", integration_check: null },
    remaining_issues: [],
    next_action: "none",
    needs_replanning: false,
    question_for_manager: null,
  };
}

const planTask = (overrides = {}) => ({ id: "T1", title: "A", type: "code", acceptance: "Done; verified by the test.", depends_on: [], required_sections: [], required_tests: [], replaces: [], review: true, ...overrides });

const reviewerContractInvalid = () => ({
  outcome: "failed",
  failure_class: "deterministic",
  error_key: "contract_invalid",
  retry_allowed: true,
  message: "Reviewer contract invalid",
});

test("a Reviewer that always fails stops the Task after three Reviewer failures and triggers a Manager replan", async (t) => {
  // A successful Worker pass resets the Worker failure counters, so without
  // a separate reviewer_failure_count a Reviewer that always fails would let
  // Worker/Reviewer rounds repeat without ever stopping.
  let workerCalls = 0;
  let reviewerCalls = 0;
  const replanSnapshots = [];
  let db;
  const agentRunner = {
    runManagerPlan: async (request) => {
      if ((request.mode ?? request.context?.mode) === "plan") {
        return { outcome: "success", report_valid: true, report: { event: "work.planned", tasks: [planTask()] } };
      }
      if (request.mode === "replan") {
        replanSnapshots.push(db.get("SELECT status, reviewer_failure_count FROM tasks WHERE manager_task_id = 'T1'"));
        return { outcome: "failed", message: "The Manager stops here in this test." };
      }
      return { outcome: "failed", message: `unexpected manager ${request.mode}` };
    },
    runWorker: async (request) => {
      workerCalls += 1;
      await writeFile(join(request.context.worktree, "out.mjs"), "export {};\n");
      return { outcome: "success", report_valid: true, report: workerReport(request.invocation_id) };
    },
    runReviewer: async () => {
      reviewerCalls += 1;
      return reviewerContractInvalid();
    },
    runAdvisor: async () => ({ reply: "" }),
  };
  const opened = await openCore(t, agentRunner);
  db = opened.db;
  const workId = await startWork(opened.core, "reviewer-loop");

  assert.ok(await waitFor(() => replanSnapshots.length > 0), "the Manager replan is triggered");
  await sleep(400); // a regression would keep looping here
  assert.equal(reviewerCalls, 3, "the Reviewer runs exactly three times");
  assert.ok(workerCalls <= 4, `Worker invocations are bounded (got ${workerCalls})`);
  assert.deepEqual(replanSnapshots, [{ status: "failed", reviewer_failure_count: 3 }]);

  const task = db.get("SELECT id, reviewer_failure_count, total_review_attempts, failure_count, same_error_count, last_error_key, review_round FROM tasks WHERE work_id = ? AND manager_task_id = 'T1'", workId);
  assert.equal(task.reviewer_failure_count, 3);
  // A Reviewer crash is not a verdict: it never counts as a review attempt.
  assert.equal(task.total_review_attempts, 0);
  // Worker counters are left to describe Worker failures only.
  assert.equal(task.failure_count, 0);
  assert.equal(task.same_error_count, 0);
  assert.equal(task.last_error_key, null);
  // A Reviewer failure produced no finding, so it consumed no review round.
  assert.equal(task.review_round, 0);
  assert.ok(readManagerTrigger(db, task.id), "a manager-trigger row exists");
  assert.equal(db.get("SELECT COUNT(*) AS n FROM events WHERE task_id = ? AND type = 'review.failed'", task.id).n, 3);
});

function taskRow(overrides = {}) {
  const now = "2026-09-24T00:00:00.000Z";
  return {
    id: "task-1",
    work_id: "work-1",
    parent_task_id: null,
    title: "A",
    type: "code",
    status: "verifying",
    review_override: "true",
    priority: "normal",
    context: "",
    acceptance: "Done.",
    state_version: 3,
    failure_count: 0,
    same_error_count: 0,
    last_error_key: null,
    last_error_generation: null,
    review_round: 0,
    reviewer_failure_count: 0,
    total_review_attempts: 0,
    worker_generation: 1,
    manager_task_id: "T1",
    retry_no: 0,
    next_attempt_at: null,
    worktree_path: null,
    worktree_state: null,
    last_failure_class: null,
    paused_from: null,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

test("task.replanned resets review_round and the Reviewer budget; Decision and completion reset the Reviewer budget", () => {
  const replanned = reduceTask(
    taskRow({ status: "failed", review_round: 2, reviewer_failure_count: 3, failure_count: 1, same_error_count: 1, last_error_key: "a".repeat(64), last_error_generation: 1 }),
    { event: "task.replanned", payload: { base_plan_version: 4, current_plan_version: 4, dependencies_completed: true } },
  );
  assert.equal(replanned.next.status, "ready");
  assert.equal(replanned.next.review_round, 0);
  assert.equal(replanned.next.reviewer_failure_count, 0);
  assert.equal(replanned.next.failure_count, 0);
  assert.equal(replanned.next.lead_designer_start_round, null);

  const resolved = reduceTask(
    taskRow({ status: "judgement_waiting", reviewer_failure_count: 2 }),
    { event: "decision.resolved", payload: { winner_commit: true, dependencies_completed: true } },
  );
  assert.equal(resolved.next.status, "ready");
  assert.equal(resolved.next.reviewer_failure_count, 0);

  const restored = reduceTask(
    taskRow({ status: "failed", reviewer_failure_count: 2 }),
    { event: "task.dependency_restored", payload: { restored_dependency_task_id: "task-0" } },
  );
  assert.equal(restored.next.status, "waiting");
  assert.equal(restored.next.reviewer_failure_count, 0);

  const merged = reduceTask(taskRow({ reviewer_failure_count: 2 }), { event: "review.passed", payload: { merge_exit_code: 0 } });
  assert.equal(merged.next.status, "completed");
  assert.equal(merged.next.reviewer_failure_count, 0);

  // A fix_required review and a verification failure leave it alone.
  const fix = reduceTask(taskRow({ reviewer_failure_count: 2 }), { event: "review.failed", payload: { verdict: "fix_required" } });
  assert.equal(fix.next.status, "review_fix_waiting");
  assert.equal(fix.next.reviewer_failure_count, 2);
});

test("the first review_budget_exceeded opens no Decision and queues a budget_exhausted Manager replan; the 3rd one opens it", async (t) => {
  const { db } = await openTestDatabase(t, { prefix: "owl-review-budget-recovery-" });
  const lane = db.createWriteLane();
  const now = "2026-09-24T00:00:00.000Z";
  await lane.transact((tx) => {
    tx.run("INSERT OR IGNORE INTO owners (id, display_name, created_at, updated_at) VALUES ('owner:default', 'Owner', ?, ?)", now, now);
    tx.run(`INSERT INTO works (id, owner_id, project_id, title, summary, size, state, rules_json, related_work_ids_json, created_at, updated_at)
            VALUES ('W', 'owner:default', NULL, 'W', 'x', 'normal', 'running', '[]', '[]', ?, ?)`, now, now);
    tx.run(`INSERT INTO tasks (id, work_id, title, type, status, priority, context, acceptance, state_version, failure_count, same_error_count,
              review_round, worker_generation, total_review_attempts, created_at, updated_at, retry_no, manager_task_id, review_override)
            VALUES ('T1', 'W', 'T1', 'code', 'verifying', 'normal', '', 'Done.', 0, 0, 0, 0, 1, 999, ?, ?, 0, 'T1', 'true')`, now, now);
  });
  const fail = () => lane.transact((tx) => reduceTaskInTransaction(tx, "T1", { event: "review.failed", payload: { verdict: "fix_required" } }));
  const recoveries = () => db.all("SELECT payload_json FROM events WHERE type = 'recovery.started' ORDER BY sequence").map((row) => JSON.parse(row.payload_json));
  const decisions = () => db.get("SELECT COUNT(*) AS n FROM decisions WHERE work_id = 'W'").n;

  await fail();
  assert.equal(db.get("SELECT status FROM tasks WHERE id = 'T1'").status, "failed");
  assert.equal(decisions(), 0, "the first budget stop opens no Decision");
  assert.equal(readManagerTrigger(db, "T1").budget_recovery, true);
  assert.deepEqual(recoveries().map((r) => [r.kind, r.action]), [["budget_exhausted", "replan_different_approach"]]);

  // A replan gives the budget back and keeps the recovery count; here the Task simply hits the budget again.
  for (const expected of [2, 2]) {
    await lane.transact((tx) => tx.run("UPDATE tasks SET status = 'verifying', total_review_attempts = 999 WHERE id = 'T1'"));
    await fail();
    assert.equal(recoveries().length, expected);
  }
  assert.equal(decisions(), 1, "the 3rd budget stop opens exactly one Decision");
  assert.match(db.get("SELECT tried FROM decisions WHERE work_id = 'W'").tried.split("\n")[0], /^自動で試したこと: 2回/u);
});

test("migration 010 adds reviewer_failure_count = 0 to Tasks of a pre-010 database", async (t) => {
  const before = await tempDir(t, "owl-migrations-pre010-");
  for (const file of await readdir(migrationsDir)) {
    if (file < "010") await copyFile(join(migrationsDir, file), join(before, file));
  }
  const root = await tempDir(t, "owl-pre010-db-");
  const db = openDatabase(join(root, "owl.db")); // helpers-exempt: the database must start at a pre-010 schema, so it is not fully migrated
  t.after(() => db.close());
  db.migrate(before);
  assert.equal(db.all("PRAGMA table_info(tasks)").some((column) => column.name === "reviewer_failure_count"), false);
  const now = "2026-09-24T00:00:00.000Z";
  await db.createWriteLane().transact((transaction) => {
    transaction.run("INSERT INTO owners (id, display_name, created_at, updated_at) VALUES ('owner', 'Owner', ?, ?)", now, now);
    transaction.run(
      `INSERT INTO works (id, owner_id, title, summary, size, state, state_version, plan_revision, rules_json, related_work_ids_json, created_at, updated_at)
       VALUES ('W', 'owner', 'Legacy', 'Legacy Work.', 'normal', 'running', 1, 0, '{"schema_version":"1.0.0","rules":[]}', '[]', ?, ?)`,
      now, now,
    );
    transaction.run(
      `INSERT INTO tasks (id, work_id, title, type, status, priority, context, acceptance, state_version, review_round, created_at, updated_at)
       VALUES ('T', 'W', 'Legacy Task', 'code', 'review_fix_waiting', 'normal', '', 'Done.', 2, 1, ?, ?)`,
      now, now,
    );
  });

  const result = db.migrate(migrationsDir);
  // Later migrations (011+) apply after it; this test pins only 010.
  assert.equal(result.applied[0], "010");
  assert.deepEqual(db.get("SELECT status, review_round, reviewer_failure_count FROM tasks WHERE id = 'T'"), {
    status: "review_fix_waiting",
    review_round: 1,
    reviewer_failure_count: 0,
  });
  const column = db.all("PRAGMA table_info(tasks)").find((entry) => entry.name === "reviewer_failure_count");
  assert.equal(column.notnull, 1);
  assert.equal(column.dflt_value, "0");
});
