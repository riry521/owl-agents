import assert from "node:assert/strict";
import { test } from "node:test";
import { createUlid } from "../../packages/db/dist/index.js";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestCore, command } from "../helpers/core.mjs";
import { tempDir } from "../helpers/temp.mjs";
import { waitFor } from "../helpers/wait.mjs";

function commandEnvelope(payload, suffix) {
  return command(payload, `test:${suffix}:${createUlid()}`, 0);
}

function fakeGit(commits = { old: "a".repeat(40), new: "b".repeat(40) }) {
  return {
    async abortIntegrationMerge() { return { ok: true, message: "none" }; },
    async mergeWorkIntoBase(request) {
      return {
        kind: "merged", ok: true, exit_code: 0, recorded: false, message: "merged", worktree_path: "/tmp/integration",
        base_branch: "main", work_branch: `owl/work/${request.work_id}/work`, old_base_commit: commits.old,
        new_base_commit: commits.new, merge_commit: commits.new, verification_commands_run: [],
      };
    },
    async deleteMergedWorkBranches() { return { ok: true, message: "removed", deleted_branches: {} }; },
    async removeWorktree() { return { ok: true, message: "removed" }; },
    async removeIntegrationWorktree() { return { ok: true, message: "removed" }; },
    async removeMergedIntegrationWorktree() { return { ok: true, message: "removed" }; },
    async removeTaskWorktreeAndBranch() { return { ok: true, message: "removed" }; },
    async discardTaskWorktree() { return { ok: true, message: "discarded" }; },
    async discardMergedWorktree() { return { ok: true, message: "discarded" }; },
    async verifyWorkBranch() { return { status: "not_applicable", reason: "empty_plan", work_commit: null, commands: [], failed_command_id: null, message: null }; },
    async listWorkspaces() { return []; },
  };
}

async function openMergeCore(t, postMergeCommand, commits) {
  const agentRunner = {
    runManagerPlan: async (request) => ({
      outcome: "success", report_valid: true,
      report: { tasks: request.tasks ?? [], event: null, verdict: { verdict: "complete", summary: "done", missing: [], lessons: [] } },
    }),
    runWorker: async () => ({ outcome: "failed", message: "unexpected worker call" }),
    runReviewer: async () => ({ outcome: "failed", message: "unexpected reviewer call" }),
    runAdvisor: async () => ({ reply: "" }),
  };
  const { db, core, root } = await createTestCore(t, { git: fakeGit(commits), agentRunner, postMergeCommand: { installDefault: [], ...postMergeCommand }, dispatcher: { tick_interval_ms: 60_000, manager_retry_delay_ms: 1 } }, { prefix: "owl-post-merge-core-", start: true });
  return { db, core, root };
}

/** A finished Work in a new Project. `path` is the project's canonical_path; `argv` its stored command (null = unset). */
async function seedFinishedWork(core, db, path, argv) {
  await core.createProject(commandEnvelope({
    name: `Project ${createUlid()}`, canonical_path: path, base_branch: "main", allowed_roots: [tmpdir()], verification_plan: [],
  }, "project"));
  const projectId = db.get("SELECT id FROM projects ORDER BY created_at DESC, id DESC LIMIT 1").id;
  const created = await core.createWork(commandEnvelope({ title: "Post merge", summary: "Check.", size: "normal", project_id: projectId }, "work"));
  const workId = created.data.work_id;
  const taskId = createUlid();
  const now = new Date().toISOString();
  await db.createWriteLane().transact((tx) => {
    tx.run(
      `INSERT INTO tasks (id, work_id, title, type, status, priority, context, acceptance, state_version, failure_count, same_error_count, review_round, worker_generation, created_at, updated_at, retry_no, manager_task_id)
       VALUES (?, ?, 'Done', 'code', 'completed', 'normal', '', 'Done.', 0, 0, 0, 0, 0, ?, ?, 0, 'T1')`,
      taskId, workId, now, now,
    );
    const runId = createUlid();
    tx.run("INSERT INTO agent_runs (id, work_id, task_id, role, provider, model, status, created_at, updated_at) VALUES (?, ?, ?, 'worker', 'test', 'test', 'completed', ?, ?)", runId, workId, taskId, now, now);
    tx.run("INSERT INTO reports (id, agent_run_id, schema_version, result, payload_json, raw_response_sha256, raw_response_bytes, created_at) VALUES (?, ?, '1', 'success', ?, ?, 0, ?)", createUlid(), runId, JSON.stringify({ kind: "report", result: "success", work_done: "Done." }), "0".repeat(64), now);
    tx.run("UPDATE works SET state = 'running' WHERE id = ?", workId);
    if (argv !== null) tx.run("UPDATE projects SET post_merge_argv_json = ? WHERE id = ?", JSON.stringify(argv), projectId);
    return null;
  });
  return { workId, projectId };
}

/** A git repo whose second commit adds `changed` (paths relative to the repo). Returns both commit ids. */
async function repoWithChange(t, changed) {
  const dir = await tempDir(t, "owl-post-merge-git-");
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  await writeFile(join(dir, "a.txt"), "a");
  git("add", "."); git("commit", "-q", "-m", "one");
  const old = git("rev-parse", "HEAD");
  for (const file of changed) {
    await mkdir(join(dir, file, ".."), { recursive: true });
    await writeFile(join(dir, file), "{}");
  }
  git("add", "."); git("commit", "-q", "--allow-empty", "-m", "two");
  return { dir, commits: { old, new: git("rev-parse", "HEAD") } };
}

/** argv for a node one-liner that appends `label` to the log file, then exits with `exit`. */
const logging = (log, label, exit = 0, extra = "") =>
  [process.execPath, "-e", `require('node:fs').appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(label + "\n")}); ${extra} process.exit(${exit});`];

const resultEvent = (db, workId) => db.get("SELECT type, payload_json FROM events WHERE work_id = ? AND type IN ('work.post_merge_command_succeeded', 'system.alert')", workId);

test("owl root project runs its default command after merge; other unset projects run nothing", async (t) => {
  const scriptDir = await tempDir(t, "owl-post-merge-script-");
  const script = join(scriptDir, "mark.mjs");
  await writeFile(script, "import { writeFileSync } from 'node:fs'; writeFileSync('ran.txt', process.cwd());");
  const { db, core, root } = await openMergeCore(t, { owlRootDefault: [process.execPath, script] });
  const other = await tempDir(t, "owl-post-merge-other-");

  const unset = await seedFinishedWork(core, db, other, null);
  await core.tick(unset.workId);
  const owl = await seedFinishedWork(core, db, root, null);
  await core.tick(owl.workId);

  const event = await waitFor(() => resultEvent(db, owl.workId), { message: "post-merge result" });
  assert.equal(event.type, "work.post_merge_command_succeeded");
  const payload = JSON.parse(event.payload_json);
  assert.equal(payload.default_command, true);
  assert.equal(payload.exit_code, 0);
  assert.equal(db.get("SELECT state FROM works WHERE id = ?", owl.workId).state, "completed");
  assert.equal(await readFile(join(root, "ran.txt"), "utf8"), await realpath(root));
  assert.ok(db.get("SELECT id FROM events WHERE work_id = ? AND type = 'work.post_merge_command_queued'", owl.workId));
  assert.equal(db.get("SELECT COUNT(*) AS n FROM events WHERE work_id = ? AND type LIKE '%post_merge%'", unset.workId).n, 0);
  assert.equal(db.get("SELECT state FROM works WHERE id = ?", unset.workId).state, "completed");
});

test("a failing command records a system.alert with the redacted output tail and leaves the Work completed", async (t) => {
  const { db, core } = await openMergeCore(t, undefined);
  const dir = await tempDir(t, "owl-post-merge-fail-");
  const code = "console.error('build exploded https://user:tok@example.com/x'); process.exit(3);";
  const { workId, projectId } = await seedFinishedWork(core, db, dir, [process.execPath, "-e", code]);
  await core.tick(workId);

  const event = await waitFor(() => resultEvent(db, workId), { message: "post-merge alert" });
  assert.equal(event.type, "system.alert");
  const alert = JSON.parse(event.payload_json);
  assert.equal(alert.kind, "work_post_merge_command_failed");
  assert.equal(alert.exit_code, 3);
  assert.equal(alert.timed_out, false);
  assert.match(alert.stderr_tail, /build exploded/);
  assert.doesNotMatch(alert.stderr_tail, /tok@/);
  assert.match(alert.message, /build exploded/);
  assert.equal(alert.argv[0], process.execPath);
  assert.equal(db.get("SELECT idempotency_key FROM events WHERE work_id = ? AND type = 'system.alert'", workId).idempotency_key, `work-post-merge-failed:${projectId}:${"b".repeat(40)}`);
  assert.equal(db.get("SELECT state FROM works WHERE id = ?", workId).state, "completed");
});

test("createProject and updateProject store a valid post_merge_command and post_merge_install_command and reject invalid ones", async (t) => {
  const { db, core } = await openMergeCore(t, undefined);
  const base = { name: "P", base_branch: "main", allowed_roots: [tmpdir()], verification_plan: [] };
  const created = await core.createProject(commandEnvelope({ ...base, canonical_path: join(tmpdir(), `pm-a-${createUlid()}`), post_merge_command: ["node", "x.js"] }, "ok"));
  assert.deepEqual(created.data.post_merge_command, ["node", "x.js"]);
  assert.equal(db.get("SELECT post_merge_argv_json AS j FROM projects WHERE id = ?", created.data.id).j, JSON.stringify(["node", "x.js"]));
  for (const bad of ["node", ["node", ""], [""], [1]]) {
    await assert.rejects(core.createProject(commandEnvelope({ ...base, canonical_path: join(tmpdir(), `pm-b-${createUlid()}`), post_merge_command: bad }, "bad")), (e) => e.code === "validation_error" || /validation/i.test(String(e.message)));
  }
  await assert.rejects(core.updateProject(commandEnvelope({ project_id: created.data.id, post_merge_command: ["node", ""] }, "upd")));

  // post_merge_install_command is stored, can be turned off with [], and rejects invalid values.
  const createdInstall = await core.createProject(commandEnvelope({ ...base, canonical_path: join(tmpdir(), `pm-i-${createUlid()}`), post_merge_install_command: ["npm", "ci"] }, "ok"));
  assert.deepEqual(createdInstall.data.post_merge_install_command, ["npm", "ci"]);
  const updatedInstall = await core.updateProject(createdInstall.data.id, commandEnvelope({ post_merge_install_command: [] }, "off"));
  assert.deepEqual(updatedInstall.data.post_merge_install_command, []);
  assert.equal(db.get("SELECT post_merge_install_argv_json AS j FROM projects WHERE id = ?", createdInstall.data.id).j, "[]");
  await assert.rejects(core.updateProject(createdInstall.data.id, commandEnvelope({ post_merge_install_command: ["npm", ""] }, "bad")));
});

async function runMergeWith(t, changed, { install, build, projectInstall }) {
  const { dir, commits } = await repoWithChange(t, changed);
  const log = join(await tempDir(t, "owl-post-merge-log-"), "log.txt");
  const { db, core } = await openMergeCore(t, { installDefault: install(log), installRules: [] }, commits);
  const { workId, projectId } = await seedFinishedWork(core, db, dir, build(log));
  if (projectInstall) db.createWriteLane().transact((tx) => { tx.run("UPDATE projects SET post_merge_install_argv_json = ? WHERE id = ?", JSON.stringify(projectInstall(log)), projectId); return null; });
  await core.tick(workId);
  const event = await waitFor(() => resultEvent(db, workId), { message: "post-merge result" });
  const lines = async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean);
  return { event, payload: JSON.parse(event.payload_json), lines };
}

test("a failing install records a system.alert with the stage, skips the build and logs the redacted tail", async (t) => {
  const lines = [];
  const original = console.info;
  console.info = (...args) => { lines.push(args.join(" ")); };
  t.after(() => { console.info = original; });
  const run = await runMergeWith(t, ["package.json"], {
    install: (log) => logging(log, "install", 4, "console.error('install exploded https://user:tok@example.com/x'); console.log('stdout detail');"),
    build: (log) => logging(log, "build"),
  });
  assert.equal(run.event.type, "system.alert");
  assert.equal(run.payload.kind, "work_post_merge_command_failed");
  assert.equal(run.payload.stage, "install");
  assert.equal(run.payload.exit_code, 4);
  assert.match(run.payload.message, /install/);
  assert.deepEqual(await run.lines(), ["install"]);
  const failed = lines.find((line) => /Post-merge command for Work .* failed/.test(line));
  assert.ok(failed, "failure log line");
  assert.match(failed, /stage=install/);
  assert.match(failed, /exit_code=4/);
  assert.match(failed, /install exploded/);
  assert.match(failed, /stdout detail/);
  assert.doesNotMatch(failed, /tok@/);
});

/** argv that logs "label@cwd" so a test sees where each step ran. */

