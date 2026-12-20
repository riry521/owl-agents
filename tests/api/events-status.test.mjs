import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import { ExternalCoreAdapter } from "../../apps/server/dist/core.js";
import { tempDir } from "../helpers/temp.mjs";

function frame(sequence, type = "work.updated") {
  return {
    kind: "event",
    event_id: `01J${String(sequence).padStart(23, "0")}`,
    sequence,
    cursor: String(sequence),
    type,
    schema_version: "1.0.0",
    work_id: null,
    task_id: null,
    agent_run_id: null,
    created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, sequence)).toISOString(),
    payload: { n: sequence },
  };
}

/** Minimal durable Core double with an ascending history. */
function durableCore(total) {
  const history = [];
  for (let sequence = 1; sequence <= total; sequence += 1) {
    history.push(frame(sequence));
  }
  return {
    history,
    core: {
      subscribe: () => () => {},
      status: () => ({ services: [{ name: "owl-core", state: "running", pid: 1 }], mvp_scope: "core", version: "1.0.0" }),
      listEventsAfter(cursor = 0, limit) {
        const after = history.filter((event) => event.sequence > Number(cursor));
        return limit === undefined ? after : after.slice(0, limit);
      },
      start: async () => {},
      stop: async () => {},
    },
    db: {
      get(sql) {
        assert.match(sql, /MAX\(sequence\)/u);
        return { max_sequence: total };
      },
    },
  };
}

test("integration.saved/deleted are process-local control signals and never collide with durable sequences", async (t) => {
  const root = await tempDir(t, "owl-api-integration-events-");
  const durable = durableCore(7);
  let publish = null;
  durable.core.subscribe = (handler) => {
    publish = handler;
    return () => { publish = null; };
  };
  const adapter = new ExternalCoreAdapter(durable.core, durable.db, root, join(root, "data"));
  t.after(() => adapter.shutdown({ force: true, timeoutMs: 0 }).catch(() => undefined));
  const published = [];
  const control = [];
  adapter.subscribe((event) => published.push(event));
  adapter.subscribeControl((signal) => control.push(signal));

  await adapter.deleteIntegration("slack", { request_id: "r", idempotency_key: "i", expected_version: 0 });
  const durableEvent = frame(8, "work.created");
  durable.history.push(durableEvent);
  publish(durableEvent);

  assert.deepEqual(control, [{ type: "integration.deleted", provider: "slack" }]);
  // Only the real durable event reaches WebSocket/SDK subscribers, so their cursor cannot skip sequence 8.
  assert.deepEqual(published.map((event) => [event.sequence, event.type]), [[8, "work.created"]]);
  assert.deepEqual(adapter.eventsAfter(7).map((event) => event.sequence), [8]);
});
