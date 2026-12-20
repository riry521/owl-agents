import assert from "node:assert/strict";
import { test } from "node:test";

import { createAgentRunner } from "../../packages/agent-runtime/dist/index.js";
import { createUlid } from "../../packages/db/dist/index.js";
import { formatWorkCompletionSummary } from "../../packages/plugin-sdk/dist/shared/notification-card.js";
import { command, createTestCore } from "../helpers/core.mjs";
import { withNecessity } from "../helpers/necessity.mjs";
import { waitFor } from "../helpers/wait.mjs";

// The final report Manager writes when a Work completes, in three sections: stored once, returned by GET /works/{id},
// checked by final_report_text_checks, and never a reason for the Work not to complete.

const REPORT_MARKER = "You write its final report";

/** A runner whose provider answers the final report prompt with `reportAnswer(prompt, request)` and everything else as a completed final check. */
function providerRunner(reportAnswer, requests) {
  return createAgentRunner({
    adapter: "claude-cli/v1",
    provider: {
      execute: async (request) => {
        const prompt = String(request.prompt ?? request.input ?? JSON.stringify(request));
        let out;
        if (prompt.includes(REPORT_MARKER)) {
          requests.push({ prompt, request });
          out = await reportAnswer(prompt, request);
        } else {
          out = { verdict: { verdict: "complete", summary: "done", missing: [], lessons: [] } };
        }
        return { adapter: request.adapter, stdout: typeof out === "string" ? out : JSON.stringify(out), stderr: "", exit_code: 0, signal: null, format: "plain-text" };
      },
    },
  });
}

/** A running Work whose only Task is completed, finished by the final check once started. */
async function completeWork(t, { reportAnswer, finalReportTextChecks, settings = {}, relaxations = [] }) {
  const requests = [];
  const agentRunner = {};
  const { db, core } = await createTestCore(t, { agentRunner, finalReportTextChecks, dispatcher: { tick_interval_ms: 25, manager_retry_delay_ms: 1 } }, { prefix: "owl-final-report-" });
  const runner = providerRunner(reportAnswer, requests);
  Object.assign(agentRunner, withNecessity({
    ...runner,
    runManagerPlan: async (request) => request.mode === "finalize"
      ? { outcome: "success", report_valid: true, report: { tasks: request.tasks ?? [], event: null, verdict: { verdict: "complete", summary: "All done.", missing: [], lessons: [] } } }
      : { outcome: "failed", message: "unexpected" },
    runWorker: async () => ({ outcome: "failed" }),
    runReviewer: async () => ({ outcome: "failed" }),
    runAdvisor: async () => ({ reply: "" }),
  }));
  const workId = (await core.createWork(command({ title: "Export", summary: "Add an export page", size: "normal", project_id: null }, `create-${createUlid()}`))).data.work_id;
  const now = new Date().toISOString();
  const taskId = createUlid();
  await db.createWriteLane().transact((tx) => {
    for (const [key, value] of Object.entries(settings)) {
      tx.run("INSERT OR REPLACE INTO settings (key, owner_id, schema_version, value_json, updated_at) VALUES (?, 'owner:default', '1.0.0', ?, ?)", key, JSON.stringify(value), now);
    }
    tx.run(
      `INSERT INTO tasks (id, work_id, title, type, status, priority, context, acceptance, state_version, failure_count, same_error_count, review_round, worker_generation, created_at, updated_at, retry_no, manager_task_id)
       VALUES (?, ?, 'Build page', 'code', 'completed', 'normal', '', 'Done.', 0, 0, 0, 0, 0, ?, ?, 0, 'T1')`,
      taskId, workId, now, now,
    );
    relaxations.forEach((relaxation, index) => tx.run(
      `INSERT INTO events (id, sequence, idempotency_key, type, work_id, task_id, payload_json, status, created_at)
       VALUES (?, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM events), ?, 'criteria.relaxed', ?, ?, ?, 'handled', ?)`,
      createUlid(), `relaxed-${index}`, workId, taskId, JSON.stringify({ task_id: taskId, criterion_id: `AC${index + 1}`, ...relaxation }), now,
    ));
    tx.run("UPDATE works SET state = 'running' WHERE id = ?", workId);
  });
  await core.start();
  await core.tick(workId);
  await waitFor(() => db.get("SELECT state FROM works WHERE id = ?", workId)?.state === "completed", { message: "the Work completed" });
  return { db, core, workId, requests };
}

const sectionsOf = (summary, test_results = "All criteria met.", issues = "None.") => ({ summary, test_results, issues });
const reportOf = (core, workId) => core.getWork(workId).data.final_report;

test("a completed Work stores one final report that the work detail returns; an unfinished Work and a Work without one return null", async (t) => {
  const { db, core, workId, requests } = await completeWork(t, { reportAnswer: () => sectionsOf("Built the export page.", "Every criterion is met.", "None.") });
  await waitFor(() => reportOf(core, workId) !== null, { message: "the report was stored" });
  const { created_at, ...sections } = reportOf(core, workId);
  assert.deepEqual(sections, { summary: "Built the export page.", test_results: "Every criterion is met.", issues: "None." });
  assert.match(created_at, /^\d{4}-\d{2}-\d{2}T/u);
  assert.deepEqual(core.getWorkView(workId).work.final_report, reportOf(core, workId), "the view returns the same report");
  assert.equal(requests.length, 1, "the model is asked once");
  assert.equal(db.get("SELECT COUNT(*) AS n FROM work_final_reports WHERE work_id = ?", workId).n, 1);

  const other = (await core.createWork(command({ title: "Other", summary: "x", size: "normal", project_id: null }, `create-${createUlid()}`))).data.work_id;
  assert.equal(reportOf(core, other), null, "a Work that is not completed has none");
  await db.createWriteLane().transact((tx) => tx.run("UPDATE works SET state = 'completed' WHERE id = ?", other));
  assert.equal(reportOf(core, other), null, "a completed Work without a stored text has none");
});

test("what Owl decided and why ends the stored summary, the work.completed payload and the notification, though the model wrote none of it", async (t) => {
  const record = (keeps, extra = {}) => ({ keeps, reason: `why ${keeps}`, ...extra });
  const { db, core, workId } = await completeWork(t, {
    reportAnswer: () => sectionsOf("Built the export page."),
    settings: { language: "ja" },
    relaxations: [
      record("manager-1"), record("owner-1\nsecond line", { owner_criterion: true }), record("manager-2"), record("manager-3"),
      record("carried", { method: "carried" }), record("dropped", { method: "dropped_by_owner" }),
    ],
  });
  await waitFor(() => reportOf(core, workId) !== null, { message: "the report was stored" });
  const lines = [
    "進め方で Owl が決めたこと: 4 件",
    "- Build page: owner-1 second line（理由: why owner-1 second line）",
    "- Build page: manager-1（理由: why manager-1）",
    "- Build page: manager-2（理由: why manager-2）",
    "ほか 1 件は Work の画面で見られます。",
  ];
  assert.equal(reportOf(core, workId).summary, ["Built the export page.", "", ...lines].join("\n"));
  const payload = JSON.parse(db.get("SELECT payload_json FROM events WHERE type = 'work.completed' AND work_id = ?", workId).payload_json);
  assert.deepEqual(payload.owl_decision_lines, lines);
  assert.ok(formatWorkCompletionSummary(payload, "ja").endsWith(lines.join("\n")));
});

