import assert from "node:assert/strict";
import { test } from "node:test";

import { noProgressLimitBrief } from "../../packages/core/dist/decision-brief.js";
import { createUlid } from "../../packages/db/dist/index.js";
import { DECISION_ANSWER_ROUTE_TEXTS, DECISION_FIX_OPTION_KINDS, coreDecisionTexts } from "../../packages/shared/dist/index.js";
import { command, createTestCore } from "../helpers/core.mjs";
import { waitFor } from "../helpers/wait.mjs";

const TASK_ID = "01TASKAAAAAAAAAAAAAAAAAAAA";
const TASK_TITLE = "Build the export page";

/** A Core whose runner answers every explanation request with `explain(request)`; requests are collected. */
async function openCore(t, explain) {
  const requests = [];
  const agentRunner = {
    runManagerPlan: async () => ({ outcome: "failed" }),
    runWorker: async () => ({ outcome: "failed" }),
    runReviewer: async () => ({ outcome: "failed" }),
    runAdvisor: async () => ({ reply: "" }),
    runDecisionExplanation: async (request) => {
      requests.push(request);
      return explain(request);
    },
  };
  const opened = await createTestCore(t, { agentRunner, dispatcher: { tick_interval_ms: 25 } }, { prefix: "owl-explanation-kinds-" });
  return { ...opened, requests };
}

/** A Work that waits for the Owner, with the Tasks the Decisions will stop; nothing drives it. */
async function seedWork(core, db, { tasks = 1, firstTaskId = TASK_ID } = {}) {
  const created = await core.createWork(command({ title: "Export", summary: "x", size: "normal", project_id: null }, `create-${createUlid()}`));
  const workId = created.data.work_id;
  const now = new Date().toISOString();
  const taskIds = [];
  await db.createWriteLane().transact((tx) => {
    tx.run("UPDATE works SET state = 'judgement_waiting' WHERE id = ?", workId);
    for (let index = 0; index < tasks; index += 1) {
      const id = index === 0 ? firstTaskId : createUlid();
      taskIds.push(id);
      tx.run(
        `INSERT INTO tasks (id, work_id, title, type, status, priority, context, acceptance, state_version, failure_count, same_error_count, review_round, worker_generation, created_at, updated_at, retry_no, manager_task_id)
         VALUES (?, ?, ?, 'code', 'judgement_waiting', 'normal', '', 'Done.', 0, 0, 0, 0, 0, ?, ?, 0, ?)`,
        id, workId, index === 0 ? TASK_TITLE : `Second task ${index}`, now, now, `T${index + 1}`,
      );
    }
  });
  return { workId, taskIds };
}

const rowOf = (db, id) => {
  const row = db.get("SELECT explanation_json, options_json, recommended, state_version, status FROM decisions WHERE id = ?", id);
  return { explanation: JSON.parse(row.explanation_json), options: JSON.parse(row.options_json), recommended: row.recommended, stateVersion: row.state_version, status: row.status };
};

/** What a model that follows the rules would answer: a note for every option, Core's recommendation or the first key, fix options only where allowed. The model writes neither next_steps nor option_notes: Core owns those texts. */
function answerFor(request, { cause = "work" } = {}) {
  const fix = DECISION_FIX_OPTION_KINDS.includes(request.kind);
  return {
    ok: true,
    explanation: {
      summary: "The work stopped before it could be finished.",
      cause_kind: cause,
      options: fix ? [{ label: "Try a smaller step", description: "Splits the work into a smaller step.", instruction: "Do a smaller step and retry the Task.", criteria_rewrites: cause === "criteria" ? [{ criterion_id: "AC1", after: "Done in a smaller step.", check: "Run the page once." }] : [] }] : [],
      recommended_option_key: request.decision.recommended ?? (fix ? "fix_1" : request.decision.options[0].key),
    },
  };
}

/** The texts Core writes beside a ready explanation: from where decisionAnswerRoutes says an answer goes, and the options the Decision had when the explanation was asked for. */
async function coreExplanationTexts(core, decisionId, options) {
  const routes = await core.decisionAnswerRoutes(decisionId);
  return coreDecisionTexts(
    {
      free_text_to: routes.free_text,
      options: options.map((option) => ({ ...option, words_to: option.key === "retry" ? routes.retry : "unspecified" })),
    },
    await core.getLanguage(),
  );
}

test("a no_progress limit that is reached hands a retry answer to the Manager: the note says so, and a bare retry answer fails the Task with owner_to_manager", async (t) => {
  const { db, core, requests } = await openCore(t, (request) => answerFor(request));
  const { workId, taskIds } = await seedWork(core, db);
  const taskId = taskIds[0];
  // The state the flow leaves behind: the no_progress count reached the limit, and Core opened the Work-scope Decision for the Task.
  const count = 3;
  const brief = noProgressLimitBrief({ taskId, taskTitle: TASK_TITLE, count, limit: count, gate: "worker", recent: ["Nothing changed."] }, "en");
  const id = createUlid();
  const now = new Date().toISOString();
  await db.createWriteLane().transact((tx) => {
    tx.run("UPDATE tasks SET no_progress_count = ? WHERE id = ?", count, taskId);
    tx.run(
      `INSERT INTO decisions (id, work_id, scope, status, blocked_task_ids_json, reason, question, tried, current_state, options_json, recommended, allow_free_text, issuer_role, state_version, created_at, explanation_json)
       VALUES (?, ?, 'work', 'open', ?, ?, ?, ?, ?, ?, ?, 1, 'core', 0, ?, ?)`,
      id, workId, JSON.stringify([taskId]), brief.reason, brief.question, brief.tried, brief.current_state, JSON.stringify(brief.options), brief.recommended, now, JSON.stringify(brief.explanation),
    );
  });
  await core.start();
  await waitFor(() => rowOf(db, id).explanation.status === "ready", { message: "the explanation was written" });

  // A retry answer belongs to the Manager, and the stored note for the retry option ends with the Manager's sentence.
  const routes = await core.decisionAnswerRoutes(id);
  assert.equal(routes.retry, "manager");
  const language = await core.getLanguage();
  const coreTexts = await coreExplanationTexts(core, id, brief.options);
  const { explanation, options, stateVersion } = rowOf(db, id);
  assert.equal(explanation.next_steps, coreTexts.next_steps);
  assert.deepEqual(explanation.option_notes, coreTexts.option_notes);
  const retryNote = explanation.option_notes.find((note) => note.key === "retry");
  assert.ok(retryNote, "the retry option carries a note");
  assert.ok(retryNote.note.endsWith(DECISION_ANSWER_ROUTE_TEXTS[language].option_words.manager));

  // The Web sends only the option label; retryBelongsToManager sends it to the Manager instead of the Worker.
  const retryLabel = options.find((option) => option.key === "retry").label;
  await core.answerDecision(id, command({ answer: retryLabel, option_key: "retry", source_message_id: null }, `answer-${id}`, stateVersion));
  assert.equal(db.get("SELECT status FROM tasks WHERE id = ?", taskId).status, "failed", "the Task goes back to failed for the Manager's replan (owner_to_manager)");
  assert.notEqual(requests.length, 0);
});
