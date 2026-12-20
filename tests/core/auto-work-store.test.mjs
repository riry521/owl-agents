import assert from "node:assert/strict";
import { test } from "node:test";

import { NoopGitGateway } from "../../packages/core/dist/index.js";
import { AutoWorkStore } from "../../packages/core/dist/auto-work/store.js";
import { createTestCore } from "../helpers/core.mjs";

async function setup(t) {
  const { db } = await createTestCore(t, { git: new NoopGitGateway(), version: "auto-work-store" }, { prefix: "owl-auto-work-store-", start: true });
  const now = new Date().toISOString();
  await db.createWriteLane().transact((tx) => {
    tx.run("INSERT OR IGNORE INTO owners (id, display_name, created_at, updated_at) VALUES ('owner:default', 'owner:default', ?, ?)", now, now);
    for (const id of ["proj1", "proj2"]) {
      tx.run(
        `INSERT INTO projects (id, owner_id, name, canonical_path, base_branch, allowed_roots_json,
           verification_plan_json, worktree_prepare_argv_json, created_at, updated_at)
         VALUES (?, 'owner:default', ?, ?, 'main', '[]', '[]', '[]', ?, ?)`,
        id, id, `/tmp/${id}`, now, now,
      );
    }
  });
  return { db, store: new AutoWorkStore(db) };
}

const item = (id, updatedAt, overrides = {}) => ({
  item_type: "issue", item_id: id, issue_number: Number(id), updated_at: updatedAt, created_in_window: true, payload: { id, updatedAt }, ...overrides,
});

test("the ledger records items once, re-queues newer updates, and counts by state", async (t) => {
  const { store } = await setup(t);
  await store.recordItems("proj1", "owner/name", [item("3", "2026-11-01T03:00:00Z"), item("1", "2026-11-01T01:00:00Z"), item("2", "2026-11-01T02:00:00Z", { item_type: "comment", created_in_window: false })]);
  assert.deepEqual(store.listPendingItems("proj1", "issue", 10).map((row) => row.item_id), ["1", "3"]);
  assert.equal(store.listPendingItems("proj1", "issue", 1).length, 1);
  assert.equal(store.getItem("proj1", "comment", "2").created_in_window, false);
  assert.deepEqual(store.getItem("proj1", "issue", "1").payload, { id: "1", updatedAt: "2026-11-01T01:00:00Z" });

  await store.markItemProcessed("proj1", "issue", "1", "event-1");
  const processed = store.getItem("proj1", "issue", "1");
  assert.equal(processed.state, "processed");
  assert.equal(processed.payload, null);
  assert.equal(processed.event_id, "event-1");
  assert.ok(processed.processed_at);

  // The same or an older update returned again is ignored; a newer one is pending again and keeps created_in_window.
  await store.recordItems("proj1", "owner/name", [item("1", "2026-11-01T01:00:00Z"), item("1", "2026-11-01T00:00:00Z")]);
  assert.equal(store.getItem("proj1", "issue", "1").state, "processed");
  await store.recordItems("proj1", "owner/name", [item("1", "2026-11-01T05:00:00Z", { created_in_window: false })]);
  const requeued = store.getItem("proj1", "issue", "1");
  assert.equal(requeued.state, "pending");
  assert.equal(requeued.updated_at, "2026-11-01T05:00:00Z");
  assert.equal(requeued.created_in_window, true);
  assert.equal(requeued.event_id, "event-1");

  assert.deepEqual(store.countItems("proj1", "issue"), { pending: 2, processed: 0, failed: 0 });
  assert.deepEqual(store.countItems("proj2", "issue"), { pending: 0, processed: 0, failed: 0 });
});

test("cleanup removes only processed items older than the cutoff", async (t) => {
  const { store } = await setup(t);
  await store.recordItems("proj1", "owner/name", [item("1", "2026-11-01T01:00:00Z"), item("2", "2026-11-01T02:00:00Z"), item("3", "2026-11-01T01:30:00Z"), item("4", "2026-11-01T03:00:00Z")]);
  await store.markItemProcessed("proj1", "issue", "1", null);
  await store.markItemProcessed("proj1", "issue", "2", null);
  await store.markItemAttemptFailed("proj1", "issue", "3", "x", 1);
  const removed = await store.deleteProcessedBefore("proj1", "2026-11-01T02:00:00Z");
  assert.equal(removed, 1);
  assert.equal(store.getItem("proj1", "issue", "1"), null);
  assert.equal(store.getItem("proj1", "issue", "2").state, "processed");
  assert.equal(store.getItem("proj1", "issue", "3").state, "failed");
  assert.equal(store.getItem("proj1", "issue", "4").state, "pending");
});
