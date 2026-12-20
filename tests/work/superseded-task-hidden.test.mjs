import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { createUlid } from "../../packages/db/dist/index.js";
import { createTestCore } from "../helpers/core.mjs";
import { migrationsDir } from "../helpers/paths.mjs";

// Tasks a Manager replan retired (superseded_at) leave the Work's Task list
// and progress. Owner-cancelled Tasks stay; rows are never deleted.

test("superseded Tasks are hidden from listTasks and getWork progress", async (t) => {
  const { db, core } = await createTestCore(t, {}, { prefix: "owl-superseded-" });
  const now = new Date().toISOString();
  const ids = {};
  let sequence = 0;
  await db.createWriteLane().transact((tx) => {
    tx.run("INSERT OR IGNORE INTO owners (id, display_name, created_at, updated_at) VALUES ('owner:default','owner:default',?,?)", now, now);
    const work = (name, state) => {
      const id = (ids[name] = createUlid());
      tx.run(
        `INSERT INTO works (id, owner_id, project_id, title, summary, size, state, state_version, plan_revision, rules_json, related_work_ids_json, created_at, updated_at)
         VALUES (?, 'owner:default', NULL, 'W', 'x', 'normal', ?, 0, 0, ?, '[]', ?, ?)`,
        id, state, JSON.stringify({ schema_version: "1.0.0", rules: [] }), now, now,
      );
      return id;
    };
    const task = (workId, name, status, supersededAt = null) => {
      const id = (ids[name] = createUlid());
      tx.run(
        `INSERT INTO tasks (id, work_id, title, type, status, priority, context, acceptance, state_version, failure_count, same_error_count, review_round, worker_generation, created_at, updated_at, retry_no, manager_task_id, superseded_at)
         VALUES (?, ?, ?, 'code', ?, 'normal', '', 'Done.', 0, 0, 0, 0, 0, ?, ?, 0, ?, ?)`,
        id, workId, name, status, now, now, name, supersededAt,
      );
    };
    const running = work("running", "running");
    for (const [name, status] of [["run", "running"], ["done", "completed"], ["wait", "judgement_waiting"], ["fail", "failed"]]) task(running, name, status);
    task(running, "old", "cancelled", now);
    const cancelled = work("cancelled", "cancelled");
    task(cancelled, "cdone", "completed");
    task(cancelled, "cowner", "cancelled");
    task(cancelled, "cold", "cancelled", now);
    // A pre-migration superseded Task is found from its event by the backfill.
    task(running, "legacy", "cancelled");
    // A cancel-operation Task from before the migration has no event; it is cancelled in a Work that is not.
    task(running, "legacyCancel", "cancelled");
    sequence += 1;
    tx.run(
      `INSERT INTO events (id, sequence, idempotency_key, type, work_id, task_id, agent_run_id, payload_json, status, attempt_no, created_at)
       VALUES (?, ?, 'k:1', 'task.superseded', ?, NULL, NULL, ?, 'handled', 0, ?)`,
      createUlid(), sequence, running, JSON.stringify({ task_ids: [ids.legacy] }), now,
    );
    return null;
  });
  const backfill = (await readFile(join(migrationsDir, "046_task_superseded_at.sql"), "utf8")).split("\nUPDATE").pop();
  await db.createWriteLane().transact((tx) => { tx.run(`UPDATE${backfill}`); return null; });

  const listed = (workId) => core.listTasks(workId, {}).data.map((item) => item.id).sort();
  assert.deepEqual(listed(ids.running), [ids.run, ids.done, ids.wait, ids.fail].sort());
  assert.deepEqual(listed(ids.cancelled), [ids.cdone, ids.cowner].sort());
  const progress = (workId) => core.getWork(workId).data.progress;
  assert.deepEqual([progress(ids.running).total_tasks, progress(ids.running).completed_tasks], [4, 1]);
  assert.deepEqual([progress(ids.cancelled).total_tasks, progress(ids.cancelled).completed_tasks], [2, 1]);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM tasks").n, 10);
});

