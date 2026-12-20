import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { Core } from "../../../packages/core/dist/index.js";
import { openDatabase } from "../../../packages/db/dist/index.js";
import { ExternalCoreAdapter } from "../dist/core.js";
import { createOwlHttpServer } from "../dist/http.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const page = (id) => `| Claude API ID | \`${id}\` |\n`;

test("POST /settings/provider-models/refresh re-reads Anthropic and agy, and reports failed providers", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "owl-model-refresh-"));
  const dataDir = join(root, "data");
  await mkdir(dataDir, { recursive: true });
  const agy = join(root, "agy");
  await writeFile(agy, "#!/bin/sh\nprintf 'agy-fresh-1\\tFresh\\n'\n");
  await chmod(agy, 0o755);
  const db = openDatabase(join(dataDir, "owl.db"));
  db.migrate(join(repoRoot, "packages/db/migrations"));
  const core = new Core({ db, agentRunner: {}, version: "test", owlRoot: root, dataDir });
  const http = createOwlHttpServer({ core: new ExternalCoreAdapter(core, db, root, dataDir), webOut: root, bind: "127.0.0.1", port: 0, contract: { contract_version: "1.0.0" }, owlRoot: root });
  const realFetch = globalThis.fetch;
  const savedEnv = { ...process.env };
  process.env.OWL_API_TOKEN = "refresh-token";
  // Only the external CLIs are fake; Owl's refresh, route and catalog code run for real.
  const codex = join(root, "codex");
  await writeFile(codex, [
    "#!/usr/bin/env node",
    'const rl = require("node:readline").createInterface({ input: process.stdin });',
    'rl.on("line", (line) => {',
    "  const m = JSON.parse(line);",
    '  if (m.method === "initialize") console.log(JSON.stringify({ id: m.id, result: {} }));',
    '  if (m.method === "model/list") console.log(JSON.stringify({ id: m.id, result: { data: [{ model: "codex-fresh-1" }] } }));',
    "});",
    "",
  ].join("\n"));
  await chmod(codex, 0o755);
  const opencode = join(root, "opencode");
  await writeFile(opencode, [
    "#!/usr/bin/env node",
    'if (process.argv[2] === "--version") { console.log("2.1.0"); process.exit(0); }',
    'const http = require("node:http");',
    'const send = (res, body) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(body)); };',
    "const server = http.createServer((req, res) => {",
    '  if (req.url === "/api/info") return send(res, { version: "2.1.0" });',
    '  if (req.url === "/api/plugin") return send(res, { data: [] });',
    '  if (req.url === "/api/model") return send(res, { data: [{ providerID: "fakeprov", modelID: "oc-fresh-1", name: "OC", enabled: true }] });',
    "  res.statusCode = 404; res.end();",
    "});",
    'server.listen(0, "127.0.0.1", () => console.log(JSON.stringify({ url: "http://127.0.0.1:" + server.address().port })));',
    'process.stdin.on("end", () => process.exit(0));',
    "process.stdin.resume();",
    "",
  ].join("\n"));
  await chmod(opencode, 0o755);
  process.env.OWL_CODEX_EXECUTABLE = codex;
  process.env.OWL_OPENCODE_EXECUTABLE = opencode;
  process.env.OWL_AGY_EXECUTABLE = agy;
  let anthropicBody = page("claude-fresh-9");
  let anthropicFails = false;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith("http://127.0.0.1")) return realFetch(url, init);
    return anthropicFails ? new Response("x", { status: 500 }) : new Response(anthropicBody);
  };
  t.after(async () => {
    globalThis.fetch = realFetch;
    process.env = savedEnv;
    await http.close().catch(() => {});
    await core.stop({ force: true }).catch(() => {});
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  try { await http.listen(); } catch (error) {
    if (error?.code === "EPERM" || error?.code === "EACCES") { t.skip("listen not permitted"); return; }
    throw error;
  }
  const url = `http://127.0.0.1:${http.server.address().port}/api/v1/settings/provider-models/refresh`;
  const post = async () => (await (await realFetch(url, { method: "POST", headers: { authorization: "Bearer refresh-token" } })).json()).data;

  const first = await post();
  assert.ok(first.models.anthropic.includes("claude-fresh-9"));
  assert.ok(first.models.agy.includes("agy-fresh-1"));
  assert.ok(first.models.openai.includes("codex-fresh-1"));
  assert.ok(JSON.stringify(first.models.opencode).includes("oc-fresh-1"));
  assert.deepEqual(first.failed_providers, []);

  anthropicBody = page("claude-newer-10");
  anthropicFails = true;
  const second = await post();
  assert.deepEqual(second.failed_providers, ["anthropic"]);
  assert.ok(second.models.openai.includes("codex-fresh-1"));
  assert.ok(second.models.anthropic.includes("claude-fresh-9"));
  assert.ok(second.models.agy.includes("agy-fresh-1"));
});
