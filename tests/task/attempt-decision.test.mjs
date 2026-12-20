import assert from "node:assert/strict";
import { test } from "node:test";

import { TRANSIENT_RETRY_LIMIT,  reduceTask } from "../../packages/core/dist/index.js";
import {
  DEFAULT_ATTEMPT_POLICY_CONFIG,   evaluate, normalizeErrorKey, 
} from "../../packages/core/dist/attempt-policy.js";
import { DEFAULT_REVIEW_LIMIT_SETTINGS } from "../../packages/shared/dist/review-limit-settings.js";

// reduceTask attaches an Attempt Policy decision (action / reason) to every
// transition that is a decision, and reduceTaskInTransaction records it as one
// task.attempt_decided event. The transition itself is unchanged.

function taskRow(overrides = {}) {
  const now = "2026-09-24T00:00:00.000Z";
  return {
    id: "task-1", work_id: "work-1", parent_task_id: null, title: "A", type: "code", status: "running",
    review_override: "true", priority: "normal", context: "", acceptance: "Done.", state_version: 3,
    failure_count: 0, same_error_count: 0, last_error_key: null, last_error_generation: null,
    review_round: 0, reviewer_failure_count: 0, total_review_attempts: 0, worker_generation: 1,
    manager_task_id: "T1", retry_no: 0, next_attempt_at: null, worktree_path: null, worktree_state: null,
    last_failure_class: null, paused_from: null, created_at: now, updated_at: now, ...overrides,
  };
}

const det = (extra = {}) => ({ failure_class: "deterministic", error_key: "e", retry_allowed: true, ...extra });
const reviewer = { role: "reviewer", report_present: false, error_key: "reviewer_failed:x" };

// [name, row, event, payload, status, manager_trigger, action, reason]
const cases = [
  ["transient", { retry_no: 0 }, "task.failure.classified", { failure_class: "transient", retry_no: 1 }, "ready", false, "retry", "transient_failure"],
  ["rate limit", {}, "task.rate_limited", { provider: "p" }, "ready", false, "retry", "rate_limited"],
  ["deterministic retry", {}, "task.failure.classified", det(), "ready", false, "retry", "deterministic_failure"],
  ["escalated transient", {}, "task.failure.classified", det({ escalated_from: "transient" }), "ready", false, "retry", "transient_budget_exhausted"],
  ["deterministic threshold", { failure_count: 2 }, "task.failure.classified", det(), "failed", true, "replan", "deterministic_threshold"],
  ["retry not allowed", {}, "task.failure.classified", det({ retry_allowed: false }), "judgement_waiting", false, "owner_decision", "retry_not_allowed"],
  ["crash", {}, "agent.crashed", { report_present: false, error_key: "c" }, "ready", false, "retry", "crash"],
  ["crash threshold", { failure_count: 2 }, "agent.crashed", { report_present: false, error_key: "c" }, "failed", true, "replan", "crash_threshold"],
  ["worker replan", {}, "task.replan_requested", {}, "failed", true, "replan", "worker_replan_requested"],
  ["worker question", {}, "task.replan_requested", { question: "q" }, "failed", true, "replan", "worker_question"],
  ["acceptance defect", {}, "task.acceptance_defect_reported", { source: "worker" }, "failed", true, "replan", "acceptance_defect"],
  ["external blocker", {}, "task.external_blocker_reported", {}, "failed", true, "replan", "external_blocker"],
  ["reviewer crash", { status: "verifying" }, "agent.crashed", reviewer, "review_fix_waiting", false, "fix", "reviewer_crash"],
  ["reviewer crash threshold", { status: "verifying", reviewer_failure_count: 99 }, "agent.crashed", reviewer, "failed", true, "replan", "reviewer_crash_threshold"],
  ["verification failed", { status: "verifying" }, "verification.completed", { outcome: "fail" }, "review_fix_waiting", false, "fix", "verification_failed"],
  ["verification exhausted", { status: "verifying", review_round: 99 }, "verification.completed", { outcome: "fail" }, "failed", true, "replan", "verification_exhausted"],
  ["verified without review", { status: "verifying" }, "verification.completed", { outcome: "pass", review_required: false }, "completed", false, "complete", "verified_without_review"],
  ["review passed", { status: "verifying" }, "review.passed", { merge_exit_code: 0 }, "completed", false, "complete", "review_passed"],
  ["integration conflict", { status: "verifying" }, "review.passed", { merge_exit_code: 1, task_branch: "t", work_branch: "w" }, "failed", true, "replan", "integration_conflict"],
  ["integration commit failure", { status: "verifying" }, "review.passed", { merge_exit_code: 1, task_branch: "t", work_branch: "w", failure_kind: "commit_failure" }, "failed", true, "replan", "integration_commit_failed"],
  ["work sync conflict", { status: "ready" }, "task.conflict", { task_branch: "t", work_branch: "w" }, "failed", true, "replan", "work_sync_conflict"],
  ["review fix", { status: "verifying" }, "review.failed", { verdict: "fix_required" }, "review_fix_waiting", false, "fix", "review_fix_required"],
  ["review replan", { status: "verifying" }, "review.failed", { verdict: "replan_required" }, "failed", true, "replan", "review_replan_required"],
  ["review budget exceeded", { status: "verifying", total_review_attempts: 999 }, "review.failed", { verdict: "fix_required" }, "judgement_waiting", false, "owner_decision", "review_budget_exceeded"],
  ["dependency failed", { status: "waiting" }, "task.dependency_failed", { failed_dependency_task_id: "d" }, "failed", false, "fail", "dependency_failed"],
  ["dependency restored", { status: "failed" }, "task.dependency_restored", { restored_dependency_task_id: "d" }, "waiting", false, "wait", "dependency_restored"],
  ["replanned ready", { status: "failed" }, "task.replanned", { base_plan_version: 1, current_plan_version: 1, dependencies_completed: true }, "ready", false, "retry", "replanned"],
  ["replanned waiting", { status: "failed" }, "task.replanned", { base_plan_version: 1, current_plan_version: 1, dependencies_completed: false }, "waiting", false, "wait", "dependency_incomplete"],
  ["manager cannot continue", { status: "failed" }, "decision.opened", { issuer: "manager" }, "judgement_waiting", false, "owner_decision", "manager_cannot_continue"],
  ["no progress", { status: "ready" }, "decision.opened", { issuer: "core" }, "judgement_waiting", false, "owner_decision", "no_progress_limit"],
  ["blocked by decision", {}, "decision.opened", { blocks_task: true }, "judgement_waiting", false, "owner_decision", "blocked_by_decision"],
];

const COUNTERS = ["failure_count", "same_error_count", "reviewer_failure_count", "total_review_attempts", "review_round", "retry_no"];
const failure = { failure_count: 1, same_error_count: 1 };
const rescheduled = ["deterministic_retry_scheduled"];
const manager = ["manager_trigger_required"];
const reviewed = { total_review_attempts: 1 };
// name -> [side_effects, counters that change (all other counters stay as they were)]
const unchanged = {
  "transient": [["transient_retry_scheduled"], { retry_no: 1 }],
  "rate limit": [["provider_pause_scheduled"], {}],
  "deterministic retry": [rescheduled, failure],
  "escalated transient": [rescheduled, failure],
  "deterministic threshold": [manager, { failure_count: 3, same_error_count: 1 }],
  "retry not allowed": [["core_decision_required"], failure],
  "crash": [rescheduled, failure],
  "crash threshold": [manager, { failure_count: 3, same_error_count: 1 }],
  "worker replan": [manager, {}],
  "worker question": [manager, {}],
  "acceptance defect": [manager, {}],
  "external blocker": [manager, {}],
  "reviewer crash": [["replacement_worker_reserved"], { reviewer_failure_count: 1 }],
  "reviewer crash threshold": [manager, { reviewer_failure_count: 100 }],
  "verification failed": [["replacement_worker_reserved"], { review_round: 1 }],
  "verification exhausted": [manager, {}],
  "verified without review": [["dependencies_unlock"], {}],
  "review passed": [["git_merge_recorded", "worktree_removal_recorded"], reviewed],
  "integration conflict": [["git_merge_aborted", ...manager], { ...failure, ...reviewed }],
  "integration commit failure": [["git_commit_failed", ...manager], { ...failure, ...reviewed }],
  "work sync conflict": [["git_merge_aborted", ...manager], failure],
  "review fix": [["replacement_worker_reserved"], { ...reviewed, review_round: 1 }],
  "review replan": [manager, reviewed],
  "review budget exceeded": [["core_decision_required"], { total_review_attempts: 1000 }],
  "dependency failed": [["dependency_failure_cascaded"], {}],
  "dependency restored": [[], {}],
  "replanned ready": [["plan_revision_incremented"], {}],
  "replanned waiting": [["plan_revision_incremented"], {}],
  "manager cannot continue": [["decision_opened"], {}],
  "no progress": [["decision_opened"], {}],
  "blocked by decision": [["decision_opened"], {}],
};

test("decision: every transition carries its Attempt Policy decision", () => {
  for (const [name, row, event, payload, status, managerTrigger, action, reason] of cases) {
    const before = taskRow(row);
    const result = reduceTask(before, { event, payload });
    assert.equal(result.next.status, status, name);
    assert.equal(result.manager_trigger, managerTrigger, name);
    const [effects, changed] = unchanged[name];
    assert.deepEqual(result.side_effects, effects, name);
    for (const key of COUNTERS) assert.equal(result.next[key], key in changed ? changed[key] : before[key], `${name}: ${key}`);
    assert.deepEqual(result.decision, { action, reason, from: before.status, to: result.next.status }, name);
  }
});

test("decision: transient retries stop at the shared limit", () => {
  const classified = (retryNo) => ({ event: "task.failure.classified", payload: { failure_class: "transient", retry_no: retryNo } });
  assert.equal(reduceTask(taskRow(), classified(TRANSIENT_RETRY_LIMIT)).decision.reason, "transient_failure");
  assert.throws(() => reduceTask(taskRow(), classified(TRANSIENT_RETRY_LIMIT + 1)));
});

// AttemptPolicy.evaluate: the pure decision function. Observations carry the Task row as `task`.

const cfg = (over = {}) => ({ ...DEFAULT_ATTEMPT_POLICY_CONFIG, ...over });
const key64 = "e".repeat(64);
const decisionOf = (result) => {
  assert.equal(result.outcome, "decision");
  return result.decision;
};
const reviewFailed = (task, over = {}) => ({
  kind: "review_failed", task: taskRow({ status: "verifying", ...task }), verdict: "fix_required", reviewAttemptsBase: undefined, lineage: null, ...over,
});

test("transient failure: bounds and the configured limit", () => {
  const observe = (retryNo) => ({ kind: "transient_failure", task: taskRow(), retryNo, nextAttemptAt: "2026-09-24T00:00:30.000Z" });
  assert.deepEqual(evaluate(observe(0), cfg()), { outcome: "reject", message: "The transient retry number must be a positive integer." });
  const atLimit = decisionOf(evaluate(observe(TRANSIENT_RETRY_LIMIT), cfg()));
  assert.deepEqual([atLimit.to, atLimit.action, atLimit.reason], ["ready", "retry", "transient_failure"]);
  assert.deepEqual(atLimit.patch, { retry_no: TRANSIENT_RETRY_LIMIT, next_attempt_at: "2026-09-24T00:00:30.000Z" });
  assert.deepEqual(evaluate(observe(TRANSIENT_RETRY_LIMIT + 1), cfg()), { outcome: "reject", message: "The transient retry budget is exhausted." });
  assert.equal(evaluate(observe(2), cfg({ transientRetryLimit: 1 })).outcome, "reject");
});

test("deterministic failure: retry_not_allowed wins, thresholds decide retry or fail, config moves the line", () => {
  const observe = (task, over = {}) => ({
    kind: "deterministic_failure", task: taskRow(task), errorKey: key64, retryAllowed: true, escalatedFromTransient: false, ...over,
  });
  const blocked = decisionOf(evaluate(observe({ failure_count: 5 }, { retryAllowed: false }), cfg()));
  assert.deepEqual([blocked.to, blocked.reason, blocked.managerTrigger, blocked.patch.paused_from], ["judgement_waiting", "retry_not_allowed", false, null]);
  const retry = decisionOf(evaluate(observe({ failure_count: 1 }), cfg()));
  assert.deepEqual([retry.to, retry.reason], ["ready", "deterministic_failure"]);
  assert.equal(decisionOf(evaluate(observe({ failure_count: 1 }, { escalatedFromTransient: true }), cfg())).reason, "transient_budget_exhausted");
  const total = decisionOf(evaluate(observe({ failure_count: 2 }), cfg()));
  assert.deepEqual([total.to, total.action, total.reason, total.managerTrigger], ["failed", "replan", "deterministic_threshold", true]);
  // The same error_key twice no longer stops by itself: only the failure total does.
  const repeated = { failure_count: 1, same_error_count: 1, last_error_key: key64, last_error_generation: 1 };
  assert.equal(decisionOf(evaluate(observe(repeated), cfg())).reason, "deterministic_failure");
  assert.equal(decisionOf(evaluate(observe({ failure_count: 2 }), cfg({ deterministicFailureLimit: 4 }))).reason, "deterministic_failure");
});

test("worker crash: retry below the threshold, crash_threshold at it, counters land in the patch", () => {
  const observe = (task) => ({ kind: "worker_crash", task: taskRow(task), errorKey: "c" });
  const retry = decisionOf(evaluate(observe({ failure_count: 1 }), cfg()));
  assert.deepEqual([retry.to, retry.action, retry.reason], ["ready", "retry", "crash"]);
  assert.equal(retry.patch.failure_count, 2);
  assert.equal(retry.patch.same_error_count, 1);
  assert.equal(retry.patch.last_error_key, normalizeErrorKey("c"));
  const stop = decisionOf(evaluate(observe({ failure_count: 2 }), cfg()));
  assert.deepEqual([stop.to, stop.reason, stop.managerTrigger], ["failed", "crash_threshold", true]);
});

test("verification failure: fix while review_round < plan_review_rounds, then exhausted", () => {
  const observe = (review_round) => ({ kind: "verification_failed", task: taskRow({ status: "verifying", review_round }) });
  const planRounds = DEFAULT_REVIEW_LIMIT_SETTINGS.plan_review_rounds;
  const fix = decisionOf(evaluate(observe(planRounds - 1), cfg()));
  assert.deepEqual([fix.to, fix.reason, fix.patch.review_round], ["review_fix_waiting", "verification_failed", planRounds]);
  const done = decisionOf(evaluate(observe(planRounds), cfg()));
  assert.deepEqual([done.to, done.reason, done.managerTrigger], ["failed", "verification_exhausted", true]);
});

test("review failure: over the budget asks the Owner, at the budget fails, and the base is subtracted", () => {
  const limit = DEFAULT_REVIEW_LIMIT_SETTINGS.total_review_attempts;
  const over = decisionOf(evaluate(reviewFailed({ total_review_attempts: limit }), cfg()));
  assert.deepEqual([over.to, over.reason, over.reviewBudget, over.patch.paused_from], ["judgement_waiting", "review_budget_exceeded", { attempts: limit + 1, limit }, null]);
  const at = decisionOf(evaluate(reviewFailed({ total_review_attempts: limit - 1 }), cfg()));
  assert.deepEqual([at.to, at.reason, at.managerTrigger, at.reviewBudget], ["failed", "review_budget_reached", true, { attempts: limit, limit }]);
  const rebased = decisionOf(evaluate(reviewFailed({ total_review_attempts: limit + 2 }, { reviewAttemptsBase: 3 }), cfg()));
  assert.equal(rebased.reviewBudget.attempts, limit);
  assert.equal(rebased.reason, "review_budget_reached");
});

