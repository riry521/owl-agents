import assert from "node:assert/strict";
import { mkdir,  writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { evaluateTaskTypePolicy,  } from "../../packages/core/dist/task-verification-policy.js";
import { DEFAULT_VERIFICATION_POLICY_SETTINGS,   } from "../../packages/shared/dist/verification-policy-settings.js";
import { createUlid } from "../../packages/db/dist/index.js";
import { createTestCore } from "../helpers/core.mjs";
import { withNecessity } from "../helpers/necessity.mjs";
import { tempDir } from "../helpers/temp.mjs";
import { waitFor } from "../helpers/wait.mjs";

function workerReport(invocationId, files) {
  return {
    kind: "report", invocation_id: invocationId, result: "success", work_done: "Done.",
    changes: files.map((file) => ({ file, action: "added" })), remaining_issues: [], next_action: "none",
    needs_replanning: false, question_for_manager: null, schema_version: "1.1.0",
    verification: {
      status: "passed", method: "Checked.", checks: [], integration_check: null,
      acceptance: [{ criterion_id: "AC1", criterion: "Done.", status: "passed", evidence: "Looked." }],
    },
  };
}

/**
 * Run one Task of `type` in a Work without a Project. The Worker writes `files`, claims `claimed`
 * (default: the same files) and reports a passed verification. Returns the first verification.completed payload.
 */
async function verify(t, { type, files, claimed = Object.keys(files), spec = {}, storedSpecJson, policySettings, beforeWorkerReturns }) {
  let db;
  let core;
  const agentRunner = withNecessity({
    runManagerPlan: async (request) => request.context?.mode === "plan"
      ? { outcome: "success", report_valid: true, report: { event: "work.planned", tasks: [
          { id: "T1", title: "Do it", type, acceptance: "Done.", depends_on: [], replaces: [], review: false, ...spec },
        ] } }
      : { outcome: "success", report_valid: true, report: { event: "work.completed", summary: "Done." } },
    runWorker: async (request) => {
      // The plan schema cannot produce a broken spec, so corrupt the stored row the way a damaged DB would.
      if (storedSpecJson !== undefined) {
        await db.createWriteLane().transact((transaction) => {
          // json_valid is a CHECK on this column, so it has to be bypassed to store a broken value.
          transaction.run("PRAGMA ignore_check_constraints = ON");
          transaction.run("UPDATE tasks SET verification_spec_json = ?", storedSpecJson);
          transaction.run("PRAGMA ignore_check_constraints = OFF");
        });
      }
      for (const [name, content] of Object.entries(files)) {
        await mkdir(dirname(join(request.context.worktree, name)), { recursive: true });
        await writeFile(join(request.context.worktree, name), content);
      }
      await beforeWorkerReturns?.({ core, db });
      return { outcome: "success", report_valid: true, report: workerReport(request.invocation_id, claimed) };
    },
    runReviewer: async (request) => ({
      outcome: "success", report_valid: true, report: { kind: "review", invocation_id: request.invocation_id },
      review: { verdict: "pass", findings: [], tests: {} },
    }),
    runAdvisor: async () => ({ reply: "" }),
  });
  const made = await createTestCore(t, { agentRunner, dispatcher: { tick_interval_ms: 25 } }, { prefix: "owl-type-policy-" });
  core = made.core;
  db = made.db;
  const now = new Date().toISOString();
  await db.createWriteLane().transact((transaction) => {
    transaction.run("INSERT INTO owners (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)", "owner:default", "Owner", now, now);
    if (policySettings) transaction.run(
      "INSERT INTO settings (key, owner_id, schema_version, value_json, updated_at) VALUES ('verification_policy', 'owner:default', '1.0.0', ?, ?)",
      JSON.stringify(policySettings), now,
    );
  });
  await core.start();
  const created = await core.createWork({
    request_id: createUlid(), idempotency_key: "test:create", expected_version: 0,
    payload: { title: "Policy", summary: "x", size: "normal", project_id: null },
  });
  await core.startWork(created.data.work_id, { request_id: createUlid(), idempotency_key: "test:start", expected_version: created.version, payload: { mode: "normal" } });
  const event = await waitFor(() => db.get("SELECT payload_json FROM events WHERE work_id = ? AND type = 'verification.completed' ORDER BY rowid LIMIT 1", created.data.work_id));
  assert.ok(event, "verification.completed was recorded");
  // The pipeline keeps writing under the Core root after this event; the fixture removes the root right after the test.
  await core.workflowEngine().drainPipelines();
  return JSON.parse(event.payload_json);
}

const outcomeOf = (payload) => [payload.outcome, payload.verification.source, payload.verification.error_key];

test("code: the Worker's claim alone does not pass; a file that passes the syntax check does", async (t) => {
  assert.deepEqual(outcomeOf(await verify(t, { type: "code", files: {}, claimed: ["a.mjs"] })), ["fail", "task_type_policy", "verification_claimed_change_missing"]);
  assert.deepEqual(outcomeOf(await verify(t, { type: "code", files: { "a.mjs": "export const x = ;\n" } })), ["fail", "task_type_policy", "code_check_failed"]);
  assert.deepEqual(outcomeOf(await verify(t, { type: "code", files: { "a.mjs": "export const x = 1;\n" } })), ["pass", "task_type_policy", null]);
});

test("doc: needs a non-empty document with every required section", async (t) => {
  assert.deepEqual(outcomeOf(await verify(t, { type: "doc", files: {}, claimed: ["a.md"] })), ["fail", "task_type_policy", "verification_claimed_change_missing"]);
  assert.deepEqual(outcomeOf(await verify(t, { type: "doc", files: { "a.md": "  \n" } })), ["fail", "task_type_policy", "doc_empty"]);
  const spec = { required_sections: ["Overview", "Ｓｅｔｔｉｎｇｓ"] };
  assert.deepEqual(outcomeOf(await verify(t, { type: "doc", files: { "a.md": "# Overview\ntext\n" }, spec })), ["fail", "task_type_policy", "doc_section_missing"]);
  assert.deepEqual(outcomeOf(await verify(t, { type: "doc", files: { "a.md": "# overview\n## Settings\n" }, spec })), ["pass", "task_type_policy", null]);
});

test("test: the named test must actually run and pass", async (t) => {
  assert.deepEqual(outcomeOf(await verify(t, { type: "test", files: {}, claimed: ["a.test.mjs"] })), ["fail", "task_type_policy", "verification_claimed_change_missing"]);
  const failing = "import {test} from 'node:test'; import assert from 'node:assert'; test('x', () => assert.equal(1, 2));\n";
  const passing = "import {test} from 'node:test'; import assert from 'node:assert'; test('x', () => assert.equal(1, 1));\n";
  assert.deepEqual(outcomeOf(await verify(t, { type: "test", files: { "a.test.mjs": failing } })), ["fail", "task_type_policy", "test_failed"]);
  assert.deepEqual(outcomeOf(await verify(t, { type: "test", files: { "a.test.mjs": passing }, spec: { required_tests: ["b.test.mjs"] } })), ["fail", "task_type_policy", "test_required_not_executed"]);
  assert.deepEqual(outcomeOf(await verify(t, { type: "test", files: { "a.test.mjs": passing }, spec: { required_tests: ["a.test.mjs"] } })), ["pass", "task_type_policy", null]);
});

test("a Task with nothing Core can check fails instead of passing", async (t) => {
  assert.deepEqual(outcomeOf(await verify(t, { type: "code", files: { "notes.xyz": "x" } })), ["fail", "task_type_policy", "code_unchecked"]);
});

test("a Task that only deleted files passes; one that changed nothing still fails", async (t) => {
  const dir = await tempDir(t, "owl-type-policy-delete-");
  const base = { root: dir, files: [], spec: {}, mode: "sole", settings: DEFAULT_VERIFICATION_POLICY_SETTINGS, runCommand: async () => ({ passed: true, exit_code: 0, stdout: "" }) };
  for (const type of ["code", "doc", "config", "test"]) {
    const deleted = await evaluateTaskTypePolicy({ ...base, type, deletedFiles: ["old.txt"], claimedChanges: [{ file: "old.txt", action: "削除（1行）" }] });
    assert.equal(deleted.passed, true, type);
    assert.equal(deleted.error_key, null);
    const nothing = await evaluateTaskTypePolicy({ ...base, type, deletedFiles: [], claimedChanges: [] });
    assert.equal(nothing.passed, false, type);
    assert.equal(nothing.error_key, "verification_no_output");
  }
  const missing = await evaluateTaskTypePolicy({ ...base, type: "code", deletedFiles: ["old.txt"], claimedChanges: [{ file: "ghost.txt", action: "added" }] });
  assert.equal(missing.error_key, "verification_claimed_change_missing");
});

