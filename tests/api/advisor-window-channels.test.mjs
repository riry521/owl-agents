import assert from "node:assert/strict";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { ExternalCoreAdapter } from "../../apps/server/dist/core.js";
import { GuardTokenRegistry } from "../../apps/server/dist/guard-tokens.js";
import { command, createTestCore } from "../helpers/core.mjs";
import { createTestRepo } from "../helpers/git.mjs";
import { startTestHttpServer } from "../helpers/http.mjs";

const token = "channels-owner-token";

function fakeAdmin() {
  const calls = [];
  return {
    calls,
    createChannel: async (name) => { calls.push(["create", name]); return { channel_id: "C-NEW", name, bot_is_member: true }; },
    renameChannel: async (id, name) => { calls.push(["rename", id, name]); return { channel_id: id, name, bot_is_member: true }; },
    describeChannel: async (id) => { calls.push(["describe", id]); return { channel_id: id, name: `existing-${id}`, bot_is_member: true }; },
  };
}

async function startApi(t, admins = {}, { guard = false } = {}) {
  const { root, db, core: durableCore } = await createTestCore(t, { version: "advisor-window-channels-test" }, { prefix: "owl-api-window-channels-" });
  const dataDir = join(root, "data");
  await mkdir(dataDir, { recursive: true });
  const guardTokens = guard ? GuardTokenRegistry.open(join(root, "guard-tokens")) : undefined;
  if (guardTokens) t.after(() => guardTokens.clear());
  const core = new ExternalCoreAdapter(durableCore, db, root, dataDir);
  const channelAdmins = { channelAdmin: (provider) => admins[provider] ?? null };
  const server = await startTestHttpServer(t, { core, db, webOut: root, owlRoot: root, dataDir, channelAdmins, guardTokens }, { token });
  if (!server) {
    t.skip("localhost listen is not permitted in this environment");
    return null;
  }
  const request = (method, path, body, authorization = token) => fetch(`${server.baseUrl}/api/v1${path}`, {
    method,
    headers: { "content-type": "application/json", authorization: `Bearer ${authorization}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const project = async (name) => {
    const path = await realpath(await createTestRepo(t, { prefix: "owl-api-window-channels-repo-" }));
    const created = (await durableCore.createProject(command({ name, canonical_path: path, base_branch: "main", allowed_roots: [path], verification_plan: [] }, `create-project:${name}`))).data;
    return { ...created, project_id: created.project_id ?? created.id };
  };
  return { request, project, guardTokens };
}

const channelsPath = (key, provider = "") => `/advisor/windows/${key}/channels${provider ? `/${provider}` : ""}`;
const send = (api, method, key, provider, payload, idempotencyKey) =>
  api.request(method, channelsPath(key, provider), command(payload, idempotencyKey));
const errorOf = async (response) => (await response.json()).error;

test("channel routes reject the general window and unknown projects, and an Advisor guard token cannot create, bind or rename", async (t) => {
  {
    const api = await startApi(t, { slack: fakeAdmin() });
    if (!api) return;
    const general = await send(api, "POST", "general", "slack", { name: "x" }, "general-1");
    assert.equal(general.status, 422);
    assert.equal((await errorOf(general)).code, "validation_error");
    const unknown = await send(api, "POST", "no-such-project", "slack", { name: "x" }, "unknown-1");
    assert.equal(unknown.status, 404);
    assert.equal((await errorOf(unknown)).code, "advisor_window_not_found");
  }
  {
    const slack = fakeAdmin();
    const api = await startApi(t, { slack }, { guard: true });
    if (!api) return;
    const project = await api.project("Guarded");
    const lease = api.guardTokens.issue({ agent_run_id: "run-advisor", role: "advisor" });
    const advisorToken = (await readFile(lease.file, "utf8")).trim();
    for (const [method, payload] of [["POST", { name: "x" }], ["PUT", { channel_id: "C1" }], ["PATCH", { name: "y" }]]) {
      const response = await api.request(method, channelsPath(project.project_id, "slack"), command(payload, `advisor-${method}`), advisorToken);
      assert.equal(response.status, 403, method);
    }
    assert.deepEqual(slack.calls, []);
  }
});
