import assert from "node:assert/strict";
import { test } from "node:test";

import { DecisionExplainer, toDecisionExplanation } from "../../packages/core/dist/decision-explainer.js";
import { coreTaskDecisionBrief } from "../../packages/core/dist/decision-brief.js";
import { createUlid } from "../../packages/db/dist/index.js";
import { command, createTestCore } from "../helpers/core.mjs";
import { waitFor } from "../helpers/wait.mjs";

const TASK_ID = "01TASKAAAAAAAAAAAAAAAAAAAA";
const TASK_TITLE = "Build the export page";
const PARTIAL = { report: { kind: "report", result: "partial", work_done: "Built half of the page." }, verification: { checked: "partial check" } };

/** An answer that follows the rules; a partial_limit one carries a fix option that rewrites AC1. The model writes neither next_steps nor option_notes: Core owns those texts. */
function answerFor(request, { summary = "The work stopped before it could be finished.", after = "The page exports a CSV file." } = {}) {
  const fix = request.kind === "partial_limit";
  return {
    ok: true,
    explanation: {
      summary,
      cause_kind: fix ? "criteria" : "work",
      options: fix ? [{ label: "Narrow the goal", description: "Rewrites the goal.", instruction: "Rewrite AC1.", criteria_rewrites: [{ criterion_id: "AC1", after, check: "Open the page and export." }] }] : [],
      recommended_option_key: request.decision.recommended ?? (fix ? "fix_1" : request.decision.options[0].key),
    },
  };
}

/** A stopped Task and its open Decision with a pending explanation; the explainer is driven directly, with no dispatcher. */
async function openDecision(t, { kind, textChecks, runner, timeoutSeconds = 30, rewritesMax = 1, noRunner = false, title = TASK_TITLE, partial = PARTIAL }) {
  const { db, core } = await createTestCore(t, {}, { prefix: "owl-text-checks-" });
  const workId = (await core.createWork(command({ title: "Export", summary: "x", size: "normal", project_id: null }, `create-${createUlid()}`))).data.work_id;
  const now = new Date().toISOString();
  // A kind without fix options (merge_failed) is carried by a task_failed brief with its kind swapped.
  const brief = kind === "partial_limit"
    ? coreTaskDecisionBrief(title, { report: { result: "partial" } }, "en")
    : { ...coreTaskDecisionBrief(TASK_TITLE, { error_key: "worker_crashed" }, "en"), explanation: { kind, status: "pending" } };
  const id = createUlid();
  await db.createWriteLane().transact((tx) => {
    tx.run("UPDATE works SET state = 'judgement_waiting' WHERE id = ?", workId);
    tx.run(
      `INSERT INTO tasks (id, work_id, title, type, status, priority, context, acceptance, state_version, failure_count, same_error_count, review_round, worker_generation, created_at, updated_at, retry_no, manager_task_id)
       VALUES (?, ?, ?, 'code', 'judgement_waiting', 'normal', '', 'Done.', 0, 0, 0, 0, 0, ?, ?, 0, 'T1')`,
      TASK_ID, workId, title, now, now,
    );
    const eventId = createUlid();
    tx.run(
      "INSERT INTO events (id, sequence, idempotency_key, type, work_id, task_id, payload_json, status, created_at) VALUES (?, 9000, ?, 'task.failure.classified', ?, ?, ?, 'handled', ?)",
      eventId, eventId, workId, TASK_ID, JSON.stringify(partial), now,
    );
    tx.run(
      `INSERT INTO decisions (id, work_id, scope, status, blocked_task_ids_json, reason, question, tried, current_state, options_json, recommended, allow_free_text, issuer_role, state_version, created_at, explanation_json)
       VALUES (?, ?, 'task', 'open', ?, ?, ?, ?, ?, ?, ?, 1, 'core', 0, ?, ?)`,
      id, workId, JSON.stringify([TASK_ID]), brief.reason, brief.question, brief.tried, brief.current_state, JSON.stringify(brief.options), brief.recommended, now, JSON.stringify(brief.explanation),
    );
  });
  const requests = [];
  const explainer = new DecisionExplainer({
    db,
    writeLane: db.createWriteLane(),
    runner: () => (noRunner ? {} : { runDecisionExplanation: async (request) => { requests.push(request); return runner(request, requests.length); } }),
    roleModel: () => undefined,
    rules: () => null,
    language: () => "en",
    // The routes of an answer, the way Core itself asks them, so the stored sentence names the real destination.
    answerRoutes: (decisionId) => core.decisionAnswerRoutes(decisionId),
    timeoutSeconds: () => timeoutSeconds,
    rewritesMax: () => rewritesMax,
    textChecks: () => textChecks,
    announce: async () => undefined,
  });
  explainer.schedule(id, workId);
  const row = () => db.get("SELECT explanation_json, options_json FROM decisions WHERE id = ?", id);
  await waitFor(() => JSON.parse(row().explanation_json).status !== "pending", { message: "the explanation was written" });
  return { requests, explanation: JSON.parse(row().explanation_json), options: JSON.parse(row().options_json) };
}

const check = (name, run) => ({ name, run });
const quiet = (t) => t.mock.method(console, "error", () => undefined);

test("a rejecting check fails as text_check_failed, and the deadline aborts the signal and fails as timeout", async (t) => {
  quiet(t);
  const rejected = await openDecision(t, { kind: "merge_failed", textChecks: [check("lint", async () => { throw new Error("exit 2"); })], runner: (request) => answerFor(request) });
  assert.deepEqual([rejected.explanation.status, rejected.explanation.error], ["ready", "text_check_failed:lint"]);

  let signal;
  const late = await openDecision(t, {
    kind: "merge_failed",
    timeoutSeconds: 0.2,
    textChecks: [check("lint", (_input, abort) => { signal = abort; return new Promise(() => undefined); })],
    runner: (request) => answerFor(request),
  });
  assert.deepEqual([late.explanation.status, late.explanation.error], ["ready", "timeout"]);
  assert.equal(signal.aborted, true);
});

test("a rewrite limit, an AI error, a timeout and a missing runner each store a fixed-form explanation with a summary and next_steps", async (t) => {
  quiet(t);
  const cases = [
    { name: "limit", options: { textChecks: [check("lint", async () => ({ ok: false, problems: ["Still wrong."] }))], runner: (request) => answerFor(request) }, error: "text_check_rejected:lint" },
    { name: "error", options: { textChecks: [], runner: () => ({ ok: false, error: "provider failed: boom" }) }, error: "provider failed: boom" },
    { name: "timeout", options: { textChecks: [], timeoutSeconds: 0.2, runner: () => new Promise(() => undefined) }, error: "timeout" },
    { name: "no runner", options: { textChecks: [], noRunner: true, runner: () => undefined }, error: "runner_unavailable" },
  ];
  for (const { name, options, error } of cases) {
    const { explanation } = await openDecision(t, { kind: "merge_failed", ...options });
    assert.deepEqual([explanation.status, explanation.plain, explanation.error], ["ready", true, error], name);
    assert.ok(explanation.summary.trim() !== "" && explanation.next_steps.trim() !== "", name);
    // DecisionView shows summary and next_steps of a ready explanation, so a fixed-form one reaches the screen like the AI's.
    const shown = toDecisionExplanation(JSON.stringify(explanation));
    assert.deepEqual([shown.status, shown.summary, shown.next_steps], ["ready", explanation.summary, explanation.next_steps], name);
    assert.doesNotMatch(explanation.summary + explanation.next_steps, /provider failed|text_check|runner_unavailable|timeout/, name);
  }
});

