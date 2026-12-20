import assert from "node:assert/strict";
import { test } from "node:test";


import { createUlid } from "../../packages/db/dist/index.js";
import { command as baseCommand, createTestCore } from "../helpers/core.mjs";
import { readOwnerReplan } from "../../packages/core/dist/replan-queue-store.js";

const command = (payload, suffix, expectedVersion = 0, idempotencyKey = `work-update:${suffix}`) => baseCommand(payload, idempotencyKey, expectedVersion);

async function setup(t) {
  const { db, core } = await createTestCore(t, { version: "work-update-test", dispatcher: { tick_interval_ms: 60_000 } }, { prefix: "owl-work-update-" });
  return { db, core };
}

async function createWorkInState(core, db, state, suffix) {
  const created = await core.createWork(command({ title: `Work ${suffix}`, summary: "Old summary", size: "small", project_id: null }, `create:${suffix}`));
  const workId = created.data.work_id;
  await db.createWriteLane().transact((transaction) => {
    transaction.run("UPDATE works SET state = ?, state_version = 1 WHERE id = ?", state, workId);
  });
  return workId;
}

function ownerReplan(db, workId) {
  return readOwnerReplan(db, workId) ?? null;
}

test("updating a running Work changes its fields without changing state_version and queues a work_update replan", async (t) => {
  const { db, core } = await setup(t);
  const workId = await createWorkInState(core, db, "running", "running");

  const response = await core.updateWork(workId, command({ title: "Renamed Work", summary: "New summary" }, "running", 1));

  assert.deepEqual(response.data, {
    work_id: workId,
    title: "Renamed Work",
    summary: "New summary",
    state: "running",
    changed_fields: ["title", "summary"],
    replan_queued: true,
  });
  assert.equal(response.version, 1);
  assert.deepEqual({ ...db.get("SELECT title, summary, state_version FROM works WHERE id = ?", workId) }, {
    title: "Renamed Work", summary: "New summary", state_version: 1,
  });
  assert.equal(db.get("SELECT COUNT(*) AS n FROM events WHERE type = 'work.updated' AND work_id = ?", workId).n, 1);
  assert.equal(db.get("SELECT state FROM works WHERE id = ?", workId).state, "running");
  assert.deepEqual(ownerReplan(db, workId), {
    status: "queued",
    kind: "work_update",
    answer: 'The Owner renamed the Work from "Work running" to "Renamed Work".\nThe Owner rewrote the Work summary. New summary:\nNew summary',
    requests: [{ kind: "work_update", changed_fields: ["title", "summary"], previous_title: "Work running", previous_summary: "Old summary" }],
    message_ids: [],
    processing_message_ids: [],
  });
});

test("updating a cancelled, missing or stale-version Work is rejected without changing its title", async (t) => {
  const { db, core } = await setup(t);
  const cancelled = await createWorkInState(core, db, "cancelled", "cancelled");
  await assert.rejects(
    core.updateWork(cancelled, command({ title: "Must stay unchanged" }, "cancelled", 1)),
    (error) => error.code === "invalid_state_transition",
  );
  assert.equal(db.get("SELECT title FROM works WHERE id = ?", cancelled).title, "Work cancelled");
  assert.equal(db.get("SELECT COUNT(*) AS n FROM events WHERE type = 'work.updated' AND work_id = ?", cancelled).n, 0);

  await assert.rejects(
    core.updateWork(createUlid(), command({ title: "Missing" }, "missing", 0)),
    (error) => error.code === "work_not_found",
  );

  const running = await createWorkInState(core, db, "running", "stale-version");
  await assert.rejects(
    core.updateWork(running, command({ title: "Stale update" }, "stale-version", 0)),
    (error) => error.code === "version_conflict",
  );
  assert.equal(db.get("SELECT title FROM works WHERE id = ?", running).title, "Work stale-version");
});

