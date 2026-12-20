import assert from "node:assert/strict";
import { test } from "node:test";

import { ExternalCoreAdapter } from "../../apps/server/dist/core.js";
import { startTestHttpServer } from "../helpers/http.mjs";
import { createTestCore } from "../helpers/core.mjs";

async function startServer(t) {
  const { root, db, core: realCore } = await createTestCore(t, { version: "test" }, { prefix: "owl-api-knowledge-automation-" });
  const token = "test-knowledge-automation-token";
  const core = new ExternalCoreAdapter(realCore, db, root, root);
  const calls = [];
  core.runCuration = async () => { calls.push("run"); return { id: "run-1", status: "succeeded", summary: "ok", error: null, report: { ok: true } }; };
  const server = await startTestHttpServer(t, { core, db, webOut: root, owlRoot: root, dataDir: root }, { token });
  if (!server) {
    t.skip("localhost listen is not permitted in this environment");
    return null;
  }
  const base = `${server.baseUrl}/api/v1`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  return {
    calls,
    get: (authorized = true) => fetch(`${base}/settings/knowledge-automation`, { headers: authorized ? headers : {} }),
    put: (payload, key, options = {}) => fetch(`${base}/settings/knowledge-automation`, {
      method: "PUT",
      headers: { ...headers, ...options.headers },
      body: JSON.stringify({
        request_id: `knowledge-automation-${key}`,
        idempotency_key: `knowledge-automation:${key}`,
        expected_version: 0,
        payload,
      }),
    }),
    postLibrarian: () => fetch(`${base}/librarian/run`, { method: "POST", headers }),
  };
}

test("knowledge automation settings reject invalid payloads, require Owner and retain manual librarian runs", async (t) => {
  const api = await startServer(t);
  if (!api) return;

  const unauthorized = await api.get(false);
  assert.equal(unauthorized.status, 401);

  const invalidPayloads = [
    { librarian_times: ["9:00"], research_autosave: true },
    { librarian_times: Array.from({ length: 25 }, (_, hour) => `01:${String(hour).padStart(2, "0")}`), research_autosave: true },
    { librarian_times: ["03:00"], research_autosave: true, extra: "key" },
    { librarian_times: ["03:00"], research_autosave: "true" },
  ];
  for (const [index, payload] of invalidPayloads.entries()) {
    const response = await api.put(payload, `invalid-${index}`);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, "validation_error");
  }

  const csrf = await api.put(
    { librarian_times: [], research_autosave: true },
    "csrf",
    { headers: { origin: "http://evil.example" } },
  );
  assert.equal(csrf.status, 403);

  const manual = await api.postLibrarian();
  assert.equal(manual.status, 200);
  assert.deepEqual((await manual.json()).data, { run_id: "run-1", status: "succeeded", summary: "ok", report: { ok: true } });
  assert.deepEqual(api.calls, ["run"]);
});
