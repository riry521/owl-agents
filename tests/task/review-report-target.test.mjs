import assert from "node:assert/strict";
import { test } from "node:test";

import { registerReviewBacklogInTransaction } from "../../packages/core/dist/index.js";
import { createUlid } from "../../packages/db/dist/index.js";
import { openTestDatabase } from "../helpers/db.mjs";

const minor = (file, problem, extras = {}) => ({ severity: "minor", subject: "other", file, problem, ...extras });

test("backlog skips minor findings that target the report", async (t) => {
  const { db } = await openTestDatabase(t, { prefix: "owl-review-target-" });
  const now = "2026-09-27T00:00:00.000Z";
  const workId = createUlid();
  const taskId = createUlid();
  const findings = [
    minor("a.ts", "report omits the command", { target: "report" }),
    minor("b.ts", "unused import", { target: "deliverable" }),
    minor("c.ts", "legacy finding"),
  ];
  await db.createWriteLane().transact((tx) => {
    tx.run("INSERT INTO owners (id, display_name, created_at, updated_at) VALUES ('owner:default', 'Owner', ?, ?)", now, now);
    tx.run(
      `INSERT INTO works (id, owner_id, project_id, title, summary, size, state, rules_json, related_work_ids_json, created_at, updated_at)
       VALUES (?, 'owner:default', NULL, 'w', '', 'small', 'running', '[]', '[]', ?, ?)`,
      workId, now, now,
    );
    tx.run(
      `INSERT INTO tasks (id, work_id, title, type, status, priority, context, acceptance, worktree_path, created_at, updated_at)
       VALUES (?, ?, 't', 'code', 'completed', 'normal', '', '', '/repo', ?, ?)`,
      taskId, workId, now, now,
    );
    tx.run(
      `INSERT INTO reviews (id, task_id, round, verdict, findings_json, verification_report_json, created_at)
       VALUES (?, ?, 1, 'pass', ?, '{}', ?)`,
      createUlid(), taskId, JSON.stringify(findings), now,
    );
  });
  await db.createWriteLane().transact((tx) => registerReviewBacklogInTransaction(tx, taskId, now));
  const files = db.all("SELECT file FROM backlog_items ORDER BY file").map((row) => row.file);
  assert.deepEqual(files, ["b.ts", "c.ts"]);
});

