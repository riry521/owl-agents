import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import { createUlid } from "../../packages/db/dist/index.js";
import { ExternalCoreAdapter } from "../../apps/server/dist/core.js";
import { createTestCore } from "../helpers/core.mjs";
import { startTestHttpServer } from "../helpers/http.mjs";

async function setup(t) {
  const { root, db, core } = await createTestCore(t, { dispatcher: { tick_interval_ms: 600_000 } }, { prefix: "owl-api-work-prereq-", start: true });
  const adapter = new ExternalCoreAdapter(core, db, root, join(root, "data"));
  const server = await startTestHttpServer(t, { core: adapter, webOut: root, owlRoot: root }, { token: "work-prereq-token" });
  if (!server) {
    t.skip("listen not permitted");
    return null;
  }
  const versionOf = (workId) => db.get("SELECT state_version FROM works WHERE id = ?", workId).state_version;
  const send = (method, path, payload, workId) => server.request(method, `/api/v1${path}`, {
    request_id: createUlid(), idempotency_key: `k:${createUlid()}`, expected_version: workId ? versionOf(workId) : 0, payload,
  });
  const create = async (title, prerequisiteIds, projectId = null) => {
    const payload = { title, summary: "s", size: "small", project_id: projectId };
    if (prerequisiteIds) payload.prerequisite_work_ids = prerequisiteIds;
    return send("POST", "/works", payload);
  };
  return { db, send, create };
}

test("create, replace and release over HTTP refuse bad prerequisites with 4xx", async (t) => {
  const api = await setup(t);
  if (!api) return;
  const missing = await api.create("x", [createUlid()]);
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error.code, "prerequisite_work_not_found");

  const b = (await (await api.create("b")).json()).data.work_id;
  const a = (await (await api.create("a", [b])).json()).data.work_id;

  const self = await api.send("PUT", `/works/${a}/prerequisites`, { prerequisite_work_ids: [a] }, a);
  assert.equal(self.status, 400);
  assert.equal((await self.json()).error.code, "validation_error");
  const cycle = await api.send("PUT", `/works/${b}/prerequisites`, { prerequisite_work_ids: [a] }, b);
  assert.equal(cycle.status, 409);
  assert.equal((await cycle.json()).error.code, "prerequisite_cycle");
  const duplicate = await api.send("PUT", `/works/${a}/prerequisites`, { prerequisite_work_ids: [b, b] }, a);
  assert.equal(duplicate.status, 400);

  const notReady = await api.send("POST", `/works/${a}/prerequisites/release`, {}, a);
  assert.equal(notReady.status, 409, "a memo Work is not waiting");

  const started = await api.send("POST", `/works/${a}/start`, { mode: "normal" }, a);
  assert.equal(started.status, 200);
  const startedData = (await started.json()).data;
  assert.equal(startedData.state, "ready");
  assert.equal(startedData.waiting_for_prerequisites, true);

  const released = await api.send("POST", `/works/${a}/prerequisites/release`, {}, a);
  assert.equal(released.status, 200);
  assert.equal((await released.json()).data.state, "running");
  assert.equal(api.db.get("SELECT state FROM works WHERE id = ?", a).state, "running");
});
