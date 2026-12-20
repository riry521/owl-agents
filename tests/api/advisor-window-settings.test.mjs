import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { ExternalCoreAdapter } from "../../apps/server/dist/core.js";
import { command, createTestCore } from "../helpers/core.mjs";
import { createTestRepo } from "../helpers/git.mjs";
import { startTestHttpServer } from "../helpers/http.mjs";

async function startApi(t) {
  const { root, db, core: durableCore } = await createTestCore(t, { version: "advisor-window-api-test" }, { prefix: "owl-api-advisor-window-" });
  const dataDir = join(root, "data");
  await mkdir(dataDir, { recursive: true });
  const core = new ExternalCoreAdapter(durableCore, db, root, dataDir);
  const token = randomBytes(24).toString("hex");
  const server = await startTestHttpServer(t, { core, db, webOut: root, owlRoot: root, dataDir }, { token });
  if (!server) {
    t.skip("localhost listen is not permitted in this environment");
    return null;
  }
  const request = (method, path, body) => server.request(method, `/api/v1${path}`, body);
  return { db, durableCore, request };
}

async function createProject(api, t, name) {
  const path = await realpath(await createTestRepo(t, { prefix: "owl-api-advisor-window-repo-" }));
  return (await api.durableCore.createProject(command({
    name,
    canonical_path: path,
    base_branch: "main",
    allowed_roots: [path],
    verification_plan: [],
  }, `create-project:${name}`))).data;
}

test("deleting a project removes its window and archives its conversation", async (t) => {
  const api = await startApi(t);
  if (!api) return;
  const project = await createProject(api, t, "Gamma");
  const projectId = project.project_id ?? project.id;
  const hidden = await api.request("GET", `/advisor/windows/${encodeURIComponent(projectId)}/conversation`);
  assert.equal(hidden.status, 404, "a switched-off Project's window is not found by URL");
  assert.equal((await hidden.json()).error.code, "advisor_window_not_found");
  assert.equal(api.db.get("SELECT id FROM advisor_windows WHERE project_id = ?", projectId), undefined, "the lookup creates no window");
  await api.durableCore.updateProject(projectId, command({ advisor_window_enabled: true }, `enable-window:${projectId}`));
  const opened = await (await api.request("GET", `/advisor/windows/${encodeURIComponent(projectId)}/conversation`)).json();
  assert.ok(api.db.get("SELECT id FROM advisor_windows WHERE project_id = ?", projectId));

  const windowId = api.db.get("SELECT id FROM advisor_windows WHERE project_id = ?", projectId).id;
  await api.db.createWriteLane().transact((tx) => tx.run(
    "INSERT INTO advisor_channel_bindings (id, window_id, provider, channel_id, display_name, created_at, updated_at) VALUES ('binding-gamma', ?, 'slack', 'C-GAMMA', 'owl-gamma', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
    windowId,
  ));

  await api.durableCore.deleteProject(projectId, command({ confirmed_work_count: 0 }, "delete-project:gamma"));

  const changed = api.db.all("SELECT payload_json FROM events WHERE type = 'advisor.channel_binding_changed'").map((row) => JSON.parse(row.payload_json));
  assert.deepEqual(changed.map((payload) => [payload.window_id, payload.provider, payload.channel_id, payload.change]), [[windowId, "slack", "C-GAMMA", "unbound"]]);

  assert.equal(api.db.get("SELECT id FROM advisor_windows WHERE project_id = ?", projectId), undefined);
  const conversation = api.db.get("SELECT archived_at, advisor_window_id FROM conversations WHERE id = ?", opened.conversation_id);
  assert.ok(conversation.archived_at);
  assert.equal(conversation.advisor_window_id, null);
  const listed = (await (await api.request("GET", "/advisor/windows")).json()).data;
  assert.deepEqual(listed.map((window) => window.key), ["general"]);
});
