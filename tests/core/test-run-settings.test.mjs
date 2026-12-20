import assert from "node:assert/strict";
import { test } from "node:test";

import { readTestRunSettings } from "../../packages/shared/dist/test-run-settings.js";
import { spawnTestCommand } from "../../packages/core/dist/nightly-tests.js";
import { listTestFiles, recordTestRunInTransaction, runTestFiles, selectTests } from "../../packages/core/dist/test-runs.js";
import { command as envelope, createTestCore } from "../helpers/core.mjs";
import { createTestRepo, git } from "../helpers/git.mjs";
import { join } from "node:path";

const command = (payload, key) => envelope(payload, `test-run-settings:${key}`);
const pass = "import { test } from 'node:test';\ntest('ok', () => {});\n";
const failing = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('boom', () => assert.equal(1, 2));\n";

async function setup(t, projectPath = null) {
  const ctx = await createTestCore(t, { version: "test-run-settings" }, { prefix: "owl-test-run-settings-" });
  const created = await ctx.core.createProject(command({
    name: "P", canonical_path: projectPath ?? join(ctx.root, "p"), base_branch: "main", allowed_roots: [projectPath ?? ctx.root], verification_plan: [],
  }, "create"));
  return { ...ctx, projectId: created.data.id, created };
}

test("real node --test files run through spawnTestCommand and their per-file results are stored", async (t) => {
  const repo = await createTestRepo(t, { files: { "tests/a.test.mjs": pass, "tests/b.test.mjs": failing } });
  const { db, projectId } = await setup(t);
  const settings = readTestRunSettings({ test_patterns: ["tests/**/*.test.mjs"], file_argv: ["node", "--test", "--test-reporter=tap", "{file}"], concurrency: 2, flaky_retries: 0 });
  const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" };
  const run = (argv, cwd, timeoutMs, limit) => spawnTestCommand(argv, cwd, env, timeoutMs, limit);
  const testFiles = await listTestFiles(repo, settings);
  const execution = await runTestFiles({ root: repo, files: testFiles, settings, run });
  assert.equal(execution.status, "completed");
  const selection = await selectTests({ scope: "work", root: repo, testFiles, changedFiles: [], previous: null, requiredTests: [], forceFull: "first_work_run", settings });
  await db.createWriteLane().transact((tx) => {
    recordTestRunInTransaction(tx, {
      project_id: projectId, work_id: null, task_id: null, agent_run_id: null, scope: "baseline", mode: "full",
      commit_sha: git(repo, "rev-parse", "HEAD"), base_commit: null, selection, started_at: new Date().toISOString(), execution, classified: new Map(),
    }, new Date().toISOString());
  });
  const rows = Object.fromEntries(db.all("SELECT file, status FROM test_run_files").map((row) => [row.file, row.status]));
  assert.deepEqual(rows, { "tests/a.test.mjs": "passed", "tests/b.test.mjs": "failed" });
});

test("deleting a Work removes its test_runs and test_run_files", async (t) => {
  const repo = await createTestRepo(t);
  const { core, db, projectId } = await setup(t, repo);
  const created = await core.createWork(command({ title: "W", summary: "", size: "small", project_id: projectId }, "work"));
  const workId = created.data.work_id;
  const now = "2026-09-25T00:00:00.000Z";
  await db.createWriteLane().transact((tx) => {
    tx.run("UPDATE works SET state = 'completed', state_version = 1, completed_at = ?, updated_at = ? WHERE id = ?", now, now, workId);
  });
  await core.archiveWork(workId, envelope({}, "test-run-settings:archive", 1));
  await db.createWriteLane().transact((tx) => {
    tx.run(
      `INSERT INTO test_runs (id, project_id, work_id, scope, mode, commit_sha, status, started_at, finished_at) VALUES ('r1', ?, ?, 'work', 'full', 'abc', 'passed', ?, ?)`,
      projectId, workId, now, now,
    );
    tx.run("INSERT INTO test_run_files (run_id, file, status) VALUES ('r1', 'tests/a.test.mjs', 'passed')");
  });
  await core.deleteWork(workId, envelope({}, "test-run-settings:delete", 1));
  assert.equal(db.get("SELECT id FROM test_runs WHERE id = 'r1'"), undefined);
  assert.equal(db.get("SELECT run_id FROM test_run_files WHERE run_id = 'r1'"), undefined);
});
