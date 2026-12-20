import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { evaluateWorkerCompletion,   } from "../../packages/core/dist/task-completion-gate.js";
import { WorkflowEngine } from "../../packages/core/dist/workflow-engine.js";
import { openTestDatabase } from "../helpers/db.mjs";
const normal = { hybrid: false, delegated_work_detected: false };

function report(overrides = {}, verification = {}) {
  return {
    kind: "report", schema_version: "1.1.0", invocation_id: "run", result: "success", work_done: "Done.",
    delegation: { decomposition: "x", delegated: [], retained: [] }, changes: [], remaining_issues: [],
    next_action: "none", needs_replanning: false, question_for_manager: null,
    verification: {
      status: "passed", method: "Checked.", checks: [{ name: "build", status: "passed", evidence: "ok" }],
      acceptance: [{ criterion_id: "AC1", criterion: "c", status: "passed", evidence: "e" }],
      integration_check: null, ...verification,
    },
    ...overrides,
  };
}

const integrationPassed = { status: "passed", evidence: "Integrated." };

test("Completion Gate (Normal): a passed success report passes", () => {
  assert.deepEqual(evaluateWorkerCompletion(report(), normal), { passed: true, reasons: [], error_key: null });
});

test("Completion Gate (Hybrid): a passed integration_check is required outside Hybrid runs; Hybrid runs leave delegated work to agent-runtime", () => {
  const hybrid = { hybrid: true, delegated_work_detected: false };
  assert.equal(evaluateWorkerCompletion(report({}, { integration_check: integrationPassed }), hybrid).passed, true);
  // No delegated child and no observed subagent: integration_check is not required even in Hybrid.
  assert.equal(evaluateWorkerCompletion(report(), hybrid).passed, true);
  const delegatedReport = (verification = {}) => report({ delegation: { decomposition: "x", delegated: [{ child_id: "c1", instruction: "i", provider: "p", model: "m" }], retained: [] } }, verification);
  // In a Hybrid run correctReportSemantics lowers a delegated success without a passed integration_check, so the gate does not look.
  assert.equal(evaluateWorkerCompletion(delegatedReport(), hybrid).passed, true);
  assert.equal(evaluateWorkerCompletion(delegatedReport(), normal).error_key, "hybrid_integration_verification_missing");
  assert.equal(evaluateWorkerCompletion(delegatedReport({ integration_check: integrationPassed }), normal).passed, true);
  assert.equal(evaluateWorkerCompletion(delegatedReport({ integration_check: { status: "failed", evidence: "x" } }), normal).error_key, "hybrid_integration_verification_missing");
  assert.equal(evaluateWorkerCompletion(delegatedReport({ integration_check: { status: "blocked", evidence: "x" } }), normal).passed, false);
  const declared = report({ delegation: { decomposition: "x", delegated: [], retained: [], own_subagents_used: true } });
  assert.equal(evaluateWorkerCompletion(declared, hybrid).error_key, "hybrid_integration_verification_missing");
});

async function openWorkflow(t, { hybrid = false, launchHybrid = hybrid, childRuns, criteria } = {}) {
  const { root, db } = await openTestDatabase(t, { prefix: "owl-completion-gate-" });
  // The Task type policy inspects the Task worktree, so the Task owns one valid code file.
  await writeFile(join(root, "a.mjs"), "export const x = 1;\n");
  const now = new Date().toISOString();
  await db.createWriteLane().transact((tx) => {
    tx.run("INSERT INTO owners (id, display_name, created_at, updated_at) VALUES ('owner:default', 'Owner', ?, ?)", now, now);
    tx.run("INSERT INTO works (id, owner_id, title, summary, size, state, rules_json, related_work_ids_json, created_at, updated_at) VALUES ('work-1', 'owner:default', 'Work', '', 'normal', 'running', '[]', '[]', ?, ?)", now, now);
    tx.run(
      `INSERT INTO tasks (id, work_id, title, type, status, priority, context, acceptance, worktree_path, created_at, updated_at)
       VALUES ('task-1', 'work-1', 'Task', 'code', 'running', 'normal', '', '', ?, ?, ?)`, root, now, now);
    tx.run(
      `INSERT INTO artifacts (id, work_id, task_id, path, kind, deliverable, sha256, bytes, mime, version_no, created_at)
       VALUES ('artifact-1', 'work-1', 'task-1', 'a.mjs', 'generated', 1, ?, 1, 'text/javascript', 1, ?)`, "a".repeat(64), now);
    if (hybrid) tx.run("INSERT INTO settings (owner_id, key, value_json, schema_version, updated_at) VALUES ('owner:default', 'hybrid_mode', 'true', '1.0.0', ?)", now);
    if (criteria) tx.run("UPDATE tasks SET acceptance_criteria_json = ? WHERE id = 'task-1'", JSON.stringify(criteria));
  });
  let reviewerRuns = 0;
  const agentRunner = {
    runReviewer: async (request) => {
      reviewerRuns += 1;
      return { outcome: "success", report_valid: true, report: { kind: "review", invocation_id: request.invocation_id }, review: { verdict: "pass", findings: [], tests: {} } };
    },
  };
  const workflow = new WorkflowEngine({ db, agentRunner, childRuns });
  const seedRun = (id, parent = null, origin = null, status = parent ? "exited" : "running") => db.createWriteLane().transact((tx) => tx.run(
    `INSERT INTO agent_runs (id, work_id, task_id, parent_agent_id, role, origin, provider, model, status, created_at, updated_at)
     VALUES (?, 'work-1', 'task-1', ?, ?, ?, 'test', 'test', ?, ?, ?)`,
    id, parent, parent ? "executor" : "worker", origin, status, now, now));
  const count = (sql, ...args) => db.get(sql, ...args).n;
  const events = (type) => count("SELECT COUNT(*) AS n FROM events WHERE task_id = 'task-1' AND type = ?", type);
  const succeed = (runId, body) => workflow.recordWorkerResult("work-1", "task-1", runId, { outcome: "success", report_valid: true, report: body }, 1, null, launchHybrid);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
  return { db, workflow, seedRun, count, events, succeed, settle, reviewerRuns: () => reviewerRuns };
}

test("Workflow: a success claim the gate rejects starts no Reviewer and never reaches verifying", async (t) => {
  const w = await openWorkflow(t);
  await w.seedRun("run-1");
  await w.seedRun("sub-1", "run-1", "observed");
  await w.succeed("run-1", report());
  await w.settle();
  assert.equal(w.reviewerRuns(), 0);
  assert.equal(w.count("SELECT COUNT(*) AS n FROM agent_runs WHERE role = 'reviewer'"), 0);
  assert.equal(w.events("verification.started"), 0);
  assert.equal(w.events("agent.exited"), 0);
  assert.notEqual(w.db.get("SELECT status FROM tasks WHERE id = 'task-1'").status, "verifying");
  const failure = JSON.parse(w.db.get("SELECT payload_json FROM events WHERE task_id = 'task-1' AND type = 'task.failure.classified'").payload_json);
  assert.equal(failure.error_key, "hybrid_integration_verification_missing");
  assert.equal(failure.retry_allowed, true);
  assert.match(failure.gate_reasons.join("; "), /integration_check is not present/u);
  assert.equal(failure.reason, undefined);
});

test("Workflow: a structured verification that passes without a Project starts the Reviewer", async (t) => {
  const w = await openWorkflow(t);
  await w.seedRun("run-1");
  await w.succeed("run-1", report());
  assert.equal(w.events("verification.completed"), 1);
  assert.equal(JSON.parse(w.db.get("SELECT payload_json FROM events WHERE type = 'verification.completed'").payload_json).outcome, "pass");
  assert.equal(w.events("task.failure.classified"), 0);
  assert.equal(w.reviewerRuns(), 1);
});

// Goal criteria: the Task's stored criteria decide what is a goal, never the report's own requirement.
const criterion = (id, requirement) => ({ id, text: `criterion ${id}`, check: "c", serves: "s", if_omitted: "i", check_weight: "light", weight_reason: "", ...(requirement ? { requirement } : {}) });
const GOAL_CRITERIA = [criterion("AC1"), criterion("AC2", "goal")];
const goalUnmet = (id, shortfall_reason) => ({ criterion_id: id, criterion: "c", status: "goal_unmet", evidence: "e", ...(shortfall_reason === undefined ? {} : { shortfall_reason }) });
const passedAc = (id) => ({ criterion_id: id, criterion: "c", status: "passed", evidence: "e" });
const withGoalUnmet = (...items) => report({}, { acceptance: items });

test("Workflow: a goal_unmet goal passes the gate, starts the Reviewer and stores the shortfall on the Task", async (t) => {
  const w = await openWorkflow(t, { criteria: GOAL_CRITERIA });
  await w.seedRun("run-1");
  await w.succeed("run-1", withGoalUnmet(passedAc("AC1"), goalUnmet("AC2", " only 6 branches ")));
  assert.equal(w.events("task.failure.classified"), 0);
  assert.equal(w.reviewerRuns(), 1);
  assert.deepEqual(JSON.parse(w.db.get("SELECT goal_shortfalls_json AS j FROM tasks WHERE id = 'task-1'").j), [
    { criterion_id: "AC2", text: "criterion AC2", reason: "only 6 branches", source: "worker" },
  ]);
});

