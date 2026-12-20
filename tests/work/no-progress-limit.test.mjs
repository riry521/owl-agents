import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { createUlid } from "../../packages/db/dist/index.js";
import { DEFAULT_PROGRESS_GUARD_SETTINGS } from "../../packages/shared/dist/progress-guard-settings.js";
import { createTestCore, command } from "../helpers/core.mjs";
import { withNecessity } from "../helpers/necessity.mjs";
import { waitFor } from "../helpers/wait.mjs";

// A Task whose Worker keeps asking the Manager a question (a prerequisite is
// missing) must not loop forever: after progress_guard.no_progress_limit
// consecutive results without progress Core starts neither the Worker nor the
// Manager again and the Work waits for the Owner.

const QUESTION = "The file page-format.ts does not exist yet; wait for it to land on main?";

const envelope = (payload, suffix, expectedVersion = 0) => command(payload, `test:${suffix}:${createUlid()}`, expectedVersion);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const workerReport = (invocationId, question) => ({
  kind: "report",
  schema_version: "1.1.0",
  invocation_id: invocationId,
  result: question ? "partial" : "success",
  work_done: "Done.",
  changes: [],
  verification: { status: "passed", acceptance: [{ criterion_id: "AC1", criterion: "c", status: "passed", evidence: "ok" }], checks: [], method: "Checked.", integration_check: null },
  remaining_issues: [],
  next_action: "none",
  needs_replanning: false,
  question_for_manager: question ?? null,
});

const planTask = () => ({ id: "T1", title: "A", type: "code", acceptance: "Done; verified by the test.", depends_on: [], required_sections: [], required_tests: [], replaces: [], review: false });

/** Every Worker run asks QUESTION until `succeedAfter` runs have happened; the Manager retries T1. */
function questionRunner({ succeedAfter = Infinity } = {}) {
  const state = { workerCalls: 0, replans: 0 };
  return {
    state,
    runManagerPlan: async (request) => {
      const mode = request.mode ?? request.context?.mode;
      if (mode === "plan") return { outcome: "success", report_valid: true, report: { event: "work.planned", tasks: [planTask()] } };
      if (mode === "replan") {
        state.replans += 1;
        return { outcome: "success", report_valid: true, report: { event: "task.replanned", tasks: [planTask()] } };
      }
      return { outcome: "failed", message: `unexpected manager ${mode}` };
    },
    runWorker: async (request) => {
      state.workerCalls += 1;
      const question = state.workerCalls > succeedAfter ? null : QUESTION;
      if (question === null) {
        await mkdir(join(request.context.worktree, "src"), { recursive: true });
        await writeFile(join(request.context.worktree, "src/feature.mjs"), "export const f = 1;\n");
      }
      return { outcome: "success", report_valid: true, report: workerReport(request.invocation_id, question) };
    },
    runReviewer: async () => {
      const review = { verdict: "pass", summary: "Looks right.", findings: [], tests: { ran: false, command: "none", passed: 0, failed: 0 } };
      return { outcome: "success", report_valid: true, report: review, review };
    },
    runAdvisor: async () => ({ reply: "" }),
  };
}

async function openCore(t, runner, limit) {
  const { db, core } = await createTestCore(t, { agentRunner: withNecessity(runner), dispatcher: { tick_interval_ms: 25 } }, { prefix: "owl-no-progress-" });
  await core.start();
  if (limit !== undefined) await core.setProgressGuardSettings({ ...DEFAULT_PROGRESS_GUARD_SETTINGS, no_progress_limit: limit });
  return { db, core };
}

async function startWork(core, suffix) {
  const created = await core.createWork(envelope({ title: suffix, summary: "Exercise the no-progress limit.", size: "normal", project_id: null }, `${suffix}-create`));
  await core.startWork(created.data.work_id, envelope({ mode: "normal" }, `${suffix}-start`, created.version));
  return created.data.work_id;
}

const workState = (db, workId) => db.get("SELECT state FROM works WHERE id = ?", workId)?.state;
const task = (db, workId) => db.get("SELECT id, status, no_progress_count FROM tasks WHERE work_id = ?", workId);

test("repeated questions stop at the default limit: Worker and Manager stop, the Work waits with the reason", async (t) => {
  const runner = questionRunner();
  const { db, core } = await openCore(t, runner);
  const workId = await startWork(core, "default-limit");
  const limit = DEFAULT_PROGRESS_GUARD_SETTINGS.no_progress_limit;

  assert.ok(await waitFor(() => workState(db, workId) === "judgement_waiting"), `the Work waits (state=${workState(db, workId)})`);
  await sleep(300); // a regression would keep launching
  assert.ok(runner.state.workerCalls <= limit, `Worker launches ${runner.state.workerCalls} <= ${limit}`);
  assert.ok(runner.state.replans <= limit - 1, `Manager replans ${runner.state.replans} <= ${limit - 1}`);
  assert.equal(runner.state.workerCalls, limit);
  assert.equal(task(db, workId).status, "judgement_waiting");

  const decision = db.get("SELECT * FROM decisions WHERE work_id = ? AND status = 'open'", workId);
  assert.ok(decision, "an Owner Decision is open");
  const text = JSON.stringify(decision);
  assert.ok(text.includes(task(db, workId).id), "the Decision names the Task id");
  assert.ok(text.includes(`${limit}`), "the Decision states the count");
  assert.ok(text.includes("page-format.ts"), "the Decision carries the last question");

  const event = db.get("SELECT payload_json FROM events WHERE work_id = ? AND type = 'task.no_progress_limited'", workId);
  assert.ok(event, "task.no_progress_limited was recorded");
  const payload = JSON.parse(event.payload_json);
  assert.equal(payload.count, limit);
  assert.equal(payload.limit, limit);
  assert.equal(payload.last_question, QUESTION);
  assert.ok(payload.reason.includes(task(db, workId).id));
});
