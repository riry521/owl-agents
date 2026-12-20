import assert from "node:assert/strict";
import { copyFile, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { NoopGitGateway, registerReviewBacklogInTransaction } from "../../packages/core/dist/index.js";
import { createUlid, openDatabase } from "../../packages/db/dist/index.js";
import { command, createTestCore } from "../helpers/core.mjs";
import { migrationsDir } from "../helpers/paths.mjs";
import { disablePlanQuality } from "../helpers/plan-quality.mjs";
import { tempDir } from "../helpers/temp.mjs";
import os from "node:os";
// Some runners start tests with an empty environment; child processes need PATH and HOME.
process.env.PATH ||= [process.execPath.replace(/\/[^/]+$/u, ""), "/usr/bin", "/bin"].join(":");
process.env.HOME ||= os.homedir();

async function setup(t, agentRunner = {}) {
  let root;
  const git = Object.assign(new NoopGitGateway(), { prepareWorktree: async () => ({ ok: true, worktree_path: root }) });
  const created = await createTestCore(t, {
    agentRunner,
    git,
    version: "review-backlog-test",
    dispatcher: { tick_interval_ms: 10, manager_retry_delay_ms: 1 },
  }, { prefix: "owl-review-backlog-", start: true });
  root = created.root;
  const { db, core } = created;
  assert.ok(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'backlog_items'"));
  await disablePlanQuality(db);
  return { root, db, core };
}

async function createWork(core, suffix, projectId = null) {
  return (await core.createWork(command({
    title: `Work ${suffix}`,
    summary: "",
    size: "small",
    project_id: projectId,
  }, `create:${suffix}`))).data.work_id;
}

async function createProject(root, core, suffix) {
  const canonicalPath = join(root, `project-${suffix}`);
  await mkdir(canonicalPath, { recursive: true });
  return (await core.createProject(command({
    name: `Project ${suffix}`,
    canonical_path: canonicalPath,
    base_branch: "main",
    allowed_roots: [root],
    verification_plan: [],
  }, `project:${suffix}`))).data.id;
}

async function seedTaskAndReviews(db, workId, { type = "code", worktreePath = "/repo", reviews }) {
  const taskId = createUlid();
  const reviewIds = [];
  const now = "2026-09-27T00:00:00.000Z";
  await db.createWriteLane().transact((tx) => {
    tx.run(
      `INSERT INTO tasks (id, work_id, title, type, status, priority, context, acceptance, worktree_path, created_at, updated_at)
       VALUES (?, ?, 'Backlog test task', ?, 'completed', 'normal', '', '', ?, ?, ?)`,
      taskId, workId, type, worktreePath, now, now,
    );
    for (const review of reviews) {
      const reviewId = createUlid();
      reviewIds.push(reviewId);
      tx.run(
        `INSERT INTO reviews (id, task_id, round, verdict, findings_json, verification_report_json, created_at)
         VALUES (?, ?, ?, ?, ?, '{}', ?)`,
        reviewId, taskId, review.round, review.verdict ?? "pass", JSON.stringify(review.findings), now,
      );
    }
  });
  return { taskId, reviewIds };
}

async function register(db, taskId) {
  return db.createWriteLane().transact((tx) => registerReviewBacklogInTransaction(tx, taskId, "2026-09-27T01:00:00.000Z"));
}

function minor(file, problem, extras = {}) {
  return { severity: "minor", subject: "other", file, problem, ...extras };
}

test("registration stores only the latest review round's minor findings", async (t) => {
  const { db, core } = await setup(t);
  const workId = await createWork(core, "dedupe");
  const { taskId, reviewIds } = await seedTaskAndReviews(db, workId, {
    reviews: [
      { round: 0, verdict: "fix_required", findings: [
        minor("apps/a.ts", "Unused import X.", { line: 2, reason: "old reason", fix: "old fix" }),
        minor("apps/b.ts", "Different finding"),
        minor("apps/a.ts", "Another issue"),
        { severity: "major", subject: "other", file: "apps/a.ts", problem: "Major finding" },
      ] },
      { round: 1, findings: [
        minor("/repo/apps\\a.ts", "unused import x", { line: 20, reason: "new reason", fix: "new fix" }),
      ] },
    ],
  });

  assert.equal(await register(db, taskId), 1);
  assert.equal(await register(db, taskId), 0, "reprocessing the Task is idempotent");
  const items = core.listBacklogItems({ work_id: workId }).items;
  assert.equal(items.length, 1);
  const duplicate = items.find((item) => item.problem === "unused import x");
  assert.equal(duplicate.file, "apps/a.ts");
  assert.equal(duplicate.line, 20);
  assert.equal(duplicate.review_round, 1);
  assert.equal(duplicate.review_id, reviewIds[1]);
  assert.equal(duplicate.reason, "new reason");
  assert.equal(duplicate.suggestion, "new fix");
  assert.equal(duplicate.project_id, null);
  const matchingOccurrences = db.all("SELECT findings_json FROM reviews WHERE task_id = ?", taskId)
    .flatMap((review) => JSON.parse(review.findings_json))
    .filter((finding) => ["apps/a.ts", "/repo/apps\\a.ts"].includes(finding.file) && ["Unused import X.", "unused import x"].includes(finding.problem));
  assert.equal(matchingOccurrences.length, 2, "the same minor appeared in two review rounds");
  assert.equal(items.filter((item) => item.problem === "unused import x").length, 1, "both occurrences share one backlog item");

  await core.dismissBacklogItems(command({ item_ids: [duplicate.id] }, "dismiss-dedupe"));
  assert.equal(await register(db, taskId), 0);
  assert.equal(core.listBacklogItems({ work_id: workId }).items.find((item) => item.id === duplicate.id).status, "dismissed");
});

async function seedItem(db, core, workId, suffix) {
  const task = await seedTaskAndReviews(db, workId, { reviews: [{ round: 0, findings: [minor(`${suffix}.ts`, `Problem ${suffix}`)] }] });
  await register(db, task.taskId);
  return core.listBacklogItems({ work_id: workId }).items.find((item) => item.file === `${suffix}.ts`);
}

function setWorkState(db, workId, state) {
  return db.createWriteLane().transact((tx) => tx.run(
    "UPDATE works SET state = ?, state_version = state_version + 1 WHERE id = ?", state, workId,
  ));
}

test("issue-work links in_progress, completion makes done, cancel returns open", async (t) => {
  const { root, db, core } = await setup(t);
  const project = await createProject(root, core, "lifecycle");
  const source = await createWork(core, "source", project);
  const doneItem = await seedItem(db, core, source, "a");
  const cancelItem = await seedItem(db, core, source, "b");
  const issue = async (item, suffix) => (await core.issueBacklogWork(command({ item_ids: [item.id], title: suffix, summary: "", size: "small" }, `issue-${suffix}`))).data.work_id;
  const doneWork = await issue(doneItem, "done");
  const cancelWork = await issue(cancelItem, "cancel");
  assert.deepEqual(core.listBacklogItems({ status: "in_progress" }).items.map((item) => item.id).sort(), [doneItem.id, cancelItem.id].sort());
  assert.equal(core.listBacklogItems({ issued_work_id: doneWork }).items.length, 1);

  await db.createWriteLane().transact((tx) => tx.run(
    "INSERT INTO tasks (id, work_id, title, type, status, priority, context, acceptance, created_at, updated_at) VALUES (?, ?, 'T', 'code', 'completed', 'normal', '', '', '2026-09-27T00:00:00.000Z', '2026-09-27T00:00:00.000Z')",
    createUlid(), doneWork,
  ));
  await setWorkState(db, doneWork, "running");
  assert.equal(await core.workflowEngine().completeWorkIfReady(doneWork, "complete"), true);
  const completed = core.listBacklogItems({ issued_work_id: doneWork }).items[0];
  assert.deepEqual([completed.status, completed.issued_work_id], ["done", doneWork]);

  const other = await seedTaskAndReviews(db, source, { reviews: [{ round: 0, findings: [] }] });
  await db.createWriteLane().transact((tx) => tx.run(
    `INSERT INTO backlog_items (id, work_id, task_id, project_id, review_id, review_round, file, line, problem, reason, suggestion, status, issued_work_id, dedupe_key, created_at, updated_at)
     SELECT 'dup-open', work_id, ?, project_id, ?, review_round, file, line, problem, reason, suggestion, 'open', NULL, dedupe_key, created_at, updated_at
       FROM backlog_items WHERE id = ?`,
    other.taskId, other.reviewIds[0], cancelItem.id,
  ));
  const version = db.get("SELECT state_version FROM works WHERE id = ?", cancelWork).state_version;
  await core.cancelWork(cancelWork, command({ reason: "no longer needed" }, "cancel", version));
  const returned = core.listBacklogItems({ work_id: source }).items.find((item) => item.id === cancelItem.id);
  assert.deepEqual([returned.status, returned.issued_work_id], ["open", null]);
});

test("backlog rows created before the issued-work migration keep status and issued_work_id", async (t) => {
  const root = await tempDir(t, "owl-backlog-old-");
  const oldMigrations = join(root, "old-migrations");
  await mkdir(oldMigrations);
  const db = openDatabase(join(root, "old.sqlite")); // helpers-exempt: the database is migrated only up to an older version first
  t.after(() => db.close());
  for (const filename of (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql") && Number(name.slice(0, 3)) < 26)) {
    await copyFile(join(migrationsDir, filename), join(oldMigrations, filename));
  }
  db.migrate(oldMigrations);
  const source = createUlid();
  const taskId = createUlid();
  const reviewId = createUlid();
  const now = "2026-09-27T00:00:00.000Z";
  const workIds = { completed: createUlid(), running: createUlid(), cancelled: createUlid() };
  await db.createWriteLane().transact((tx) => {
    tx.run("INSERT OR IGNORE INTO owners (id, display_name, created_at, updated_at) VALUES ('owner:default', 'Owner', ?, ?)", now, now);
    for (const [id, state] of [[source, "completed"], ...Object.entries(workIds).map(([state, id]) => [id, state])]) {
      tx.run("INSERT INTO works (id, title, summary, size, state, state_version, owner_id, rules_json, related_work_ids_json, created_at, updated_at) VALUES (?, 'W', '', 'small', ?, 1, 'owner:default', '{}', '[]', ?, ?)", id, state, now, now);
    }
    tx.run("INSERT INTO tasks (id, work_id, title, type, status, priority, context, acceptance, created_at, updated_at) VALUES (?, ?, 'T', 'code', 'completed', 'normal', '', '', ?, ?)", taskId, source, now, now);
    tx.run("INSERT INTO reviews (id, task_id, round, verdict, findings_json, verification_report_json, created_at) VALUES (?, ?, 0, 'pass', '[]', '{}', ?)", reviewId, taskId, now);
    const rows = [
      ["open", "open", null], ["dismissed", "dismissed", null],
      ["done-completed", "done", workIds.completed], ["done-running", "done", workIds.running], ["done-cancelled", "done", workIds.cancelled],
    ];
    for (const [key, status, issued] of rows) {
      tx.run(
        `INSERT INTO backlog_items (id, work_id, task_id, project_id, review_id, review_round, file, line, problem, reason, suggestion, status, issued_work_id, dedupe_key, created_at, updated_at)
         VALUES (?, ?, ?, NULL, ?, 0, 'f.ts', 0, 'p', '', '', ?, ?, ?, ?, ?)`,
        `item-${key}`, source, taskId, reviewId, status, issued, key, now, now,
      );
    }
  });
  assert.equal(db.migrate(migrationsDir).applied[0], "026");
  const rows = Object.fromEntries(db.all("SELECT id, status, issued_work_id FROM backlog_items").map((row) => [row.id, row]));
  assert.deepEqual(rows["item-open"], { id: "item-open", status: "open", issued_work_id: null });
  assert.deepEqual(rows["item-dismissed"], { id: "item-dismissed", status: "dismissed", issued_work_id: null });
  assert.deepEqual([rows["item-done-completed"].status, rows["item-done-completed"].issued_work_id], ["done", workIds.completed]);
  assert.deepEqual([rows["item-done-running"].status, rows["item-done-running"].issued_work_id], ["done", workIds.running]);
  assert.deepEqual([rows["item-done-cancelled"].status, rows["item-done-cancelled"].issued_work_id], ["done", workIds.cancelled]);
  assert.equal(db.all("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'backlog_items' AND name LIKE 'backlog_items_%'").length, 4);
});
