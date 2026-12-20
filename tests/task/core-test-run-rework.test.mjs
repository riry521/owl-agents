import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { workerPromptInputs } from "../../packages/agent-runtime/dist/worker.js";
import {
  RAW_STDERR_MARKER, RAW_STDOUT_MARKER,  createStubTestRunner, openTestRunCore, plannedTask, workerReport,
} from "../helpers/test-run-core.mjs";
import { waitFor } from "../helpers/wait.mjs";

// Core keeps merging and cleaning up git state after the asserted event; the test must not return (and remove
// its temp root) before the Work ends, or the cleanup races Core's git writes (ENOTEMPTY on Linux CI).
const workEnded = (db) => waitFor(() => db.get("SELECT id FROM works WHERE state IN ('completed', 'cancelled')"), { timeoutMs: 30_000, message: "the Work to end" });

// Task verification runs Project test files through Core's stub runner. The Worker is told which tests
// failed and why in one line, never the raw output, and the re-check runs only what matters.

test("a Task's failed test is reworked from names and error gists, then re-checked with only the failed and related files", async (t) => {
  const workerRequests = [];
  let fixed = false;
  const { run, calls } = createStubTestRunner((file, phase) => file === "tests/b.test.mjs" && phase === "task" && !fixed);
  const agentRunner = {
    runManagerPlan: async (request) => request.mode === "finalize"
      ? { outcome: "success", report_valid: true, report: { tasks: [], event: null, verdict: { verdict: "complete", summary: "Done.", missing: [], lessons: [] } } }
      : { outcome: "success", report_valid: true, report: { event: "work.planned", tasks: [plannedTask("T1")] } },
    runWorker: async (request) => {
      workerRequests.push(request);
      // First attempt breaks b; the rework touches src/b.mjs again, so only b is related to it.
      fixed = workerRequests.length > 1;
      // Attempt 1 changes a, b and c; the rework changes only b.
      const touched = workerRequests.length === 1 ? ["a", "b", "c"] : ["b"];
      for (const name of touched) await writeFile(join(request.context.worktree, `src/${name}.mjs`), `export const ${name} = ${workerRequests.length + 1};\n`);
      return { outcome: "success", report_valid: true, report: workerReport(request.invocation_id, touched.map((name) => `src/${name}.mjs`)) };
    },
    runReviewer: async (request) => ({
      outcome: "success", report_valid: true, report: { kind: "review", invocation_id: request.invocation_id },
      review: { verdict: "pass", findings: [], tests: {} },
    }),
    runAdvisor: async () => ({ reply: "" }),
  };
  const { db, core, projectId, envelope } = await openTestRunCore(t, { agentRunner, runner: run, prefix: "owl-task-core-test-run-" });
  const created = await core.createWork(envelope({ title: "Rework", summary: "x", size: "normal", project_id: projectId }, "work"));
  const workId = created.data.work_id;
  await core.startWork(workId, { ...envelope({ mode: "normal" }, "start"), expected_version: created.version });

  await waitFor(() => workerRequests.length >= 2 && db.all("SELECT id FROM test_runs WHERE scope = 'task'").length >= 2, { timeoutMs: 30_000, message: "the second Task test run" });

  // The rework prompt: failed test name and error gist, no raw output.
  const failure = workerRequests[1].context.verification_failure;
  assert.ok(failure, "the Worker gets the verification failure as fix context");
  const prompt = JSON.stringify(workerPromptInputs(workerRequests[1]));
  const raw = JSON.stringify(failure);
  for (const text of [prompt, raw]) {
    assert.doesNotMatch(text, new RegExp(RAW_STDOUT_MARKER, "u"));
    assert.doesNotMatch(text, new RegExp(RAW_STDERR_MARKER, "u"));
    assert.doesNotMatch(text, /output_tail|\\"stdout\\"|\\"stderr\\"/u);
  }
  const promptFailure = workerPromptInputs(workerRequests[1]).find((slot) => slot.name === "Attempt").value.verification_failure;
  assert.deepEqual(
    promptFailure.test_failures.failures.map(({ file, name, message }) => ({ file, name, message })),
    [{ file: "tests/b.test.mjs", name: "b works", message: "expected 1 to equal 2 in b" }],
  );
  assert.equal(promptFailure.test_failures.omitted_count, 0);

  // First check: b failed; the baseline check of b passed, so the failure is in scope.
  const runs = db.all("SELECT id, status, selection_json FROM test_runs WHERE scope = 'task' ORDER BY rowid");
  assert.equal(runs[0].status, "failed");
  assert.deepEqual(JSON.parse(runs[0].selection_json).files, ["tests/a.test.mjs", "tests/b.test.mjs", "tests/c.test.mjs"]);

  // Re-check: the previously failed file only; the two unrelated passing files are never run again.
  assert.equal(runs[1].status, "passed");
  const second = JSON.parse(runs[1].selection_json);
  assert.deepEqual(second.previous_failed, ["tests/b.test.mjs"]);
  assert.deepEqual(second.files, ["tests/b.test.mjs"]);
  assert.deepEqual(db.all("SELECT file FROM test_run_files WHERE run_id = ?", runs[1].id).map((row) => row.file), ["tests/b.test.mjs"]);
  // a and c passed on the first check and are not touched by the rework: they ran once each, b twice.
  const taskCalls = calls.filter((call) => call.phase === "task").map((call) => call.file);
  assert.equal(taskCalls.filter((file) => file === "tests/a.test.mjs").length, 1);
  assert.equal(taskCalls.filter((file) => file === "tests/c.test.mjs").length, 1);
});

const criterion = (kind) => ({
  id: "AC1", text: "Code works.", check: "Look.", serves: "x", if_omitted: "y", check_weight: "light", weight_reason: "", kind,
});

async function runUntilVerified(t, { kind, taskType = "code", check, workerFiles, testRun, projectCheckArgv, files }) {
  const workerRequests = [];
  const { run } = createStubTestRunner(() => false);
  const agentRunner = {
    runManagerPlan: async (request) => request.mode === "finalize"
      ? { outcome: "success", report_valid: true, report: { tasks: [], event: null, verdict: { verdict: "complete", summary: "Done.", missing: [], lessons: [] } } }
      : { outcome: "success", report_valid: true, report: { event: "work.planned", tasks: [{ ...plannedTask("T1"), type: taskType, ...(kind === undefined ? {} : { acceptance_criteria: [criterion(kind)] }) }] } },
    runWorker: async (request) => {
      workerRequests.push(request);
      const files = workerFiles(workerRequests.length);
      for (const [file, content] of Object.entries(files)) await writeFile(join(request.context.worktree, file), content);
      return { outcome: "success", report_valid: true, report: workerReport(request.invocation_id, Object.keys(files)) };
    },
    runReviewer: async (request) => ({ outcome: "success", report_valid: true, report: { kind: "review", invocation_id: request.invocation_id }, review: { verdict: "pass", findings: [], tests: {} } }),
    runAdvisor: async () => ({ reply: "" }),
  };
  const { db, core, projectId, envelope } = await openTestRunCore(t, { agentRunner, runner: run, prefix: "owl-task-core-check-", ...(files === undefined ? {} : { files }), ...(testRun === undefined ? {} : { testRun }), ...(projectCheckArgv === undefined ? {} : { projectCheckArgv }), ...(check === undefined ? {} : { testPolicy: { check_commands: [check] } }) });
  const created = await core.createWork(envelope({ title: "Check", summary: "x", size: "normal", project_id: projectId }, "work"));
  await core.startWork(created.data.work_id, { ...envelope({ mode: "normal" }, "start"), expected_version: created.version });
  await waitFor(() => db.all("SELECT id FROM events WHERE type = 'verification.completed'").length >= 1, { timeoutMs: 30_000, message: "a verification" });
  const verified = JSON.parse(db.get("SELECT payload_json FROM events WHERE type = 'verification.completed' ORDER BY rowid LIMIT 1").payload_json);
  return { db, workerRequests, verified, removed: () => db.all("SELECT payload_json FROM events WHERE type = 'task.unrequested_tests_removed'").map((row) => JSON.parse(row.payload_json)) };
}

test("a test file added by a Task without a spec_test criterion is removed and logged; kept with one; existing files are untouched", async (t) => {
  for (const kind of [undefined, "work_check"]) {
    const { db, workerRequests, verified, removed } = await runUntilVerified(t, { kind, workerFiles: () => ({ "tests/new.test.mjs": "x\n", "tests/a.test.mjs": "changed\n" }) });
    assert.equal(workerRequests.length, 1, "removal does not send the Task back");
    assert.equal(verified.outcome, "pass");
    assert.deepEqual(removed().map(({ files, reason }) => ({ files, reason })), [{ files: ["tests/new.test.mjs"], reason: "no_spec_test_criterion" }]);
    assert.equal(await readFile(join(workerRequests[0].context.worktree, "tests/new.test.mjs"), "utf8").catch(() => null), null);
    assert.equal(await readFile(join(workerRequests[0].context.worktree, "tests/a.test.mjs"), "utf8"), "changed\n");
    await workEnded(db);
  }
  const { db, workerRequests, removed } = await runUntilVerified(t, { kind: "spec_test", workerFiles: () => ({ "tests/new.test.mjs": "x\n" }) });
  assert.deepEqual(removed(), []);
  assert.equal(await readFile(join(workerRequests[0].context.worktree, "tests/new.test.mjs"), "utf8"), "x\n");
  await workEnded(db);
});

