import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";

import { baselineTestRun, listTestFiles, recordTestRunInTransaction, runTestFiles, selectTests } from "../../packages/core/dist/test-runs.js";
import { runCoreTests } from "../../packages/core/dist/core-test-run.js";
import { readTestRunSettings } from "../../packages/shared/dist/test-run-settings.js";
import { git, createTestRepo } from "../helpers/git.mjs";
import { openTestDatabase } from "../helpers/db.mjs";

const execFileAsync = promisify(execFile);
const pass = "import { test } from 'node:test';\ntest('ok', () => {});\n";
const failing = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('boom', () => assert.equal(1, 2));\n";
const files = {
  "tests/a.test.mjs": pass,
  "tests/b.test.mjs": failing,
  "tests/c.test.mjs": pass,
  "src/lib.mjs": "export const x = 1;\n",
  "tests/d.test.mjs": "import { x } from '../src/lib.mjs';\nimport { test } from 'node:test';\ntest('d', () => x);\n",
};
const settings = readTestRunSettings({ test_patterns: ["tests/**/*.test.mjs"], concurrency: 2, flaky_retries: 1 });

// A real `node --test` process behind the injectable runner, so TAP, exit codes and timing are genuine.
const nodeRunner = async (argv, cwd) => {
  const started = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync(argv[0], argv.slice(1), { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME } });
    return { exit_code: 0, timed_out: false, stdout, stderr, duration_ms: Date.now() - started };
  } catch (error) {
    return { exit_code: error.code, timed_out: false, stdout: error.stdout ?? "", stderr: error.stderr ?? "", duration_ms: Date.now() - started };
  }
};

async function seed(db) {
  const now = new Date().toISOString();
  await db.createWriteLane().transact((tx) => {
    tx.run("INSERT INTO owners (id, display_name, created_at, updated_at) VALUES ('o', 'Owner', ?, ?)", now, now);
    tx.run(
      `INSERT INTO projects (id, owner_id, name, canonical_path, base_branch, allowed_roots_json, verification_plan_json, worktree_prepare_argv_json, created_at, updated_at)
       VALUES ('p', 'o', 'P', '/x', 'main', '[]', '[]', '[]', ?, ?)`, now, now,
    );
  });
}

test("a run stores per-file status, commit, duration and failed test names", async (t) => {
  const repo = await createTestRepo(t, { files });
  const { db } = await openTestDatabase(t);
  await seed(db);
  const testFiles = await listTestFiles(repo, settings);
  assert.equal(testFiles.length, 4);
  const execution = await runTestFiles({ root: repo, files: testFiles.slice(0, 3), settings, run: nodeRunner });
  const selection = await selectTests({ scope: "work", root: repo, testFiles, changedFiles: [], previous: null, requiredTests: [], forceFull: "first_work_run", settings });
  const commit = git(repo, "rev-parse", "HEAD");
  await db.createWriteLane().transact((tx) => {
    recordTestRunInTransaction(tx, {
      project_id: "p", work_id: null, task_id: null, agent_run_id: null, scope: "baseline", mode: "full",
      commit_sha: commit, base_commit: null, selection, started_at: new Date().toISOString(), execution, classified: new Map(),
    }, new Date().toISOString());
  });
  const record = baselineTestRun(db, "p", commit);
  assert.equal(record.status, "failed");
  assert.equal(record.commit_sha, commit);
  assert.deepEqual(record.files.map((f) => [f.file, f.status]), [["tests/a.test.mjs", "passed"], ["tests/b.test.mjs", "failed"], ["tests/c.test.mjs", "passed"]]);
  assert.equal(record.files[1].failures[0].name, "boom");
  const row = db.get("SELECT duration_ms, attempts FROM test_run_files WHERE file = 'tests/b.test.mjs'");
  assert.equal(row.attempts, 2);
  assert.ok(row.duration_ms > 0);
});

// Whole-command mode: one run of whole_argv per check, judged by its exit code; prepare runs once before it.

async function wholeRun(t, exitCode, { scope = "work", force_full = null } = {}) {
  const repo = await createTestRepo(t);
  const { db } = await openTestDatabase(t);
  await seed(db);
  const now = new Date().toISOString();
  await db.createWriteLane().transact((tx) => {
    tx.run(
      `INSERT INTO works (id, owner_id, project_id, title, summary, size, state, rules_json, related_work_ids_json, created_at, updated_at)
       VALUES ('w', 'o', 'p', 'W', '', 'normal', 'running', '[]', '[]', ?, ?)`, now, now,
    );
  });
  const calls = [];
  const run = async (argv) => {
    calls.push(argv.join(" "));
    const failed = argv[0] === "suite" && exitCode !== 0;
    return { exit_code: argv[0] === "suite" ? exitCode : 0, timed_out: false, stdout: "", stderr: failed ? "boom\n" : "", duration_ms: 1 };
  };
  const outcome = await runCoreTests(
    { db, writeLane: db.createWriteLane(), workspaceRoot: repo, baselineRunner: run, baselineLocks: new Map() },
    {
      scope, project_id: "p", work_id: "w", task_id: scope === "task" ? "t" : null, agent_run_id: null, root: repo, commit: git(repo, "rev-parse", "HEAD"),
      base_commit: null, repo, changed_files: [], work_changed_files: [], required_tests: [], force_full,
      settings: readTestRunSettings({ mode: "whole", whole_argv: ["suite", "--all"], prepare_argv: ["prep"] }), run,
    },
  );
  return { db, outcome, calls };
}

test("a whole-command run is passed on exit code 0 and failed otherwise, with prepare run once first", async (t) => {
  for (const [exitCode, status] of [[0, "passed"], [1, "failed"]]) {
    const { db, outcome, calls } = await wholeRun(t, exitCode);
    assert.equal(outcome.status, status);
    assert.deepEqual(calls, ["prep", "suite --all"]);
    assert.equal(db.get("SELECT status FROM test_runs WHERE id = ?", outcome.run_id).status, status);
    assert.deepEqual(db.all("SELECT file FROM test_run_files WHERE run_id = ?", outcome.run_id).map((row) => row.file), ["*"]);
  }
});

test("per_file: a Task check runs only the tests related to the change, the Work's first run runs every test file", async (t) => {
  const repo = await createTestRepo(t, { files });
  const { db } = await openTestDatabase(t);
  await seed(db);
  const now = new Date().toISOString();
  await db.createWriteLane().transact((tx) => {
    tx.run(
      `INSERT INTO works (id, owner_id, project_id, title, summary, size, state, rules_json, related_work_ids_json, created_at, updated_at)
       VALUES ('w', 'o', 'p', 'W', '', 'normal', 'running', '[]', '[]', ?, ?)`, now, now,
    );
    tx.run(
      `INSERT INTO tasks (id, work_id, title, type, status, priority, context, acceptance, state_version, failure_count, same_error_count, review_round, worker_generation, created_at, updated_at, retry_no, manager_task_id)
       VALUES ('t', 'w', 'T', 'code', 'running', 'normal', '', 'Done.', 0, 0, 0, 0, 0, ?, ?, 0, 'T1')`, now, now,
    );
  });
  const ran = [];
  const run = async (argv) => {
    ran.push(argv.at(-1));
    return { exit_code: 0, timed_out: false, stdout: "", stderr: "", duration_ms: 1 };
  };
  const check = (scope, force_full, changed = ["src/lib.mjs"], workChanged = ["src/lib.mjs"]) => runCoreTests(
    { db, writeLane: db.createWriteLane(), workspaceRoot: repo, baselineRunner: run, baselineLocks: new Map() },
    {
      scope, project_id: "p", work_id: "w", task_id: scope === "task" ? "t" : null, agent_run_id: null, root: repo, commit: git(repo, "rev-parse", "HEAD"),
      base_commit: null, repo, changed_files: changed, work_changed_files: workChanged, required_tests: [], force_full,
      settings: readTestRunSettings({ test_patterns: ["tests/**/*.test.mjs"], concurrency: 1 }), run,
    },
  );
  const task = await check("task", null);
  assert.deepEqual([task.selection.mode, task.selection.files], ["selected", ["tests/d.test.mjs"]]);
  assert.deepEqual(ran, ["tests/d.test.mjs"]);
  ran.length = 0;
  // A re-check whose newly changed file has no related test selects by the whole Task change set; with no related test there either, nothing runs.
  const recheck = await check("task", null, ["README.md"], ["src/lib.mjs", "README.md"]);
  assert.deepEqual(recheck.selection.files, ["tests/d.test.mjs"]);
  // The since-checked set may be as large as the Task set (a file reverted, another changed): it still falls back to the Task set.
  const equal = await check("task", null, ["old-types.ts", "new-types.ts"], ["src/lib.mjs", "new-types.ts"]);
  assert.deepEqual(equal.selection.files, ["tests/d.test.mjs"]);
  const none = await check("task", null, ["README.md"], ["README.md", "types.ts"]);
  assert.deepEqual([none.selection.files, none.status], [[], "skipped"]);
  ran.length = 0;
  const work = await check("work", "first_work_run");
  assert.deepEqual([work.selection.mode, work.selection.full_reason], ["full", "first_work_run"]);
  assert.deepEqual(work.selection.files, ["tests/a.test.mjs", "tests/b.test.mjs", "tests/c.test.mjs", "tests/d.test.mjs"]);
  assert.deepEqual(ran.sort(), work.selection.files);
});

// setup_cache: the setup runs once per checkout until its inputs change; the hash lives in the git directory.
/** The most files in flight at once when Core resolves a Project that runs by a saved setup record (concurrency unset) and runs `count` files. */