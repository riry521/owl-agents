import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Core } from "../../../packages/core/dist/index.js";
import { openDatabase } from "../../../packages/db/dist/index.js";
import { ExternalCoreAdapter } from "../dist/core.js";
import { createOwlHttpServer } from "../dist/http.js";

const repoRoot = join(import.meta.dirname, "../../..");
const calls = [];
const memoryMode = "pages";
const fakeMemory = {
  search: async (input, ctx) => { calls.push({ op: "search", input, ctx }); return { items: [], stale: false, index_at: null, mode: "fts", note: "0 件。保管庫の状態は health で確認" }; },
  expand: async (input, ctx) => { calls.push({ op: "expand", input, ctx }); return { found: false, ambiguous: false, did_you_mean: [], stale: true }; },
  recall: async (input, ctx) => { calls.push({ op: "recall", input, ctx }); return { items: [], superseded: [], stale: false, index_at: null }; },
  mode: () => memoryMode,
  readIndex: async (input, ctx) => { calls.push({ op: "index", input, ctx }); return { found: false, did_you_mean: [], stale: false }; },
  page: async (input, ctx) => { calls.push({ op: "page", input, ctx }); return { found: false, did_you_mean: [], stale: false }; },
  searchPages: async (input, ctx) => { calls.push({ op: "pages/search", input, ctx }); return { items: [], stale: false, note: "0 件" }; },
  notifyChanged: () => {},
  health: async () => ({ storage: {}, index: {}, embedder: { state: "fake" }, injection: {}, probe_ms: 1 }),
  reindex: async (input) => ({ mode: input.mode }),
  stop: async () => {},
};

async function setup(t, { withMemory = true, withMemorySaver = true, startCore = false, unavailableKnowledgeStorage = false, withGuard = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "owl-memory-http-"));
  if (unavailableKnowledgeStorage) writeFileSync(join(root, "knowledge"), "blocks the knowledge directory");
  const db = openDatabase(join(root, "owl.db"));
  db.migrate(join(repoRoot, "packages/db/migrations"));
  const agentRunner = { runManagerPlan: async () => ({ outcome: "failed" }), runWorker: async () => ({ outcome: "failed" }), runReviewer: async () => ({ outcome: "failed" }), runAdvisor: async () => ({ reply: "" }) };
  const core = new Core({ db, agentRunner, version: "test", owlRoot: root });
  if (startCore) await core.start();
  else core.memory = withMemory ? fakeMemory : { stop: async () => {} };
  if (!withMemorySaver) core.rememberExplicit = undefined;
  const adapter = new ExternalCoreAdapter(core, db, root, join(root, "data"));
  const guardTokens = withGuard ? (await import("../dist/guard-tokens.js")).GuardTokenRegistry.open(join(root, "guard-tokens")) : undefined;
  const prior = process.env.OWL_API_TOKEN;
  process.env.OWL_API_TOKEN = "mem-token";
  const http = createOwlHttpServer({ core: adapter, webOut: root, bind: "127.0.0.1", port: 0, contract: { contract_version: "1.0.0" }, owlRoot: root, ...(guardTokens ? { guardTokens } : {}) });
  t.after(async () => {
    await http.close().catch(() => {});
    if (prior === undefined) delete process.env.OWL_API_TOKEN; else process.env.OWL_API_TOKEN = prior;
    await core.stop({ force: true });
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  try { await http.listen(); } catch (error) {
    if (error?.code === "EPERM" || error?.code === "EACCES") { t.skip("listen not permitted"); return null; }
    throw error;
  }
  const origin = `http://127.0.0.1:${http.server.address().port}`;
  const call = (op, body, headers = {}) => fetch(`${origin}/api/v1/memory/${op}`, {
    method: op === "health" || op === "mode" ? "GET" : "POST",
    headers: { authorization: "Bearer mem-token", "content-type": "application/json", ...headers },
    ...(op === "health" || op === "mode" ? {} : { body: JSON.stringify(body) }),
  });
  return { origin, call, root, guardTokens };
}

test("memory routes validate input, authenticate and answer 503 without core.memory", async (t) => {
  const api = await setup(t);
  if (!api) return;
  for (const [op, body] of [["search", {}], ["search", { query: "x", types: ["nope"] }], ["search", { query: "x", scope: "toString" }], ["expand", {}], ["recall", { limit: 0 }], ["reindex", { mode: "x" }]]) {
    assert.equal((await api.call(op, body)).status, 400, `${op} ${JSON.stringify(body)}`);
  }
  assert.equal((await api.call("search", { query: "x" }, { authorization: "Bearer wrong" })).status, 401);
  assert.equal((await api.call("toString", {})).status, 404);

  const bare = await setup(t, { withMemory: false });
  if (!bare) return;
  assert.equal((await bare.call("health")).status, 503);
});

test("real Core: health has injection, guard tokens authenticate per role, reindex is owner-only", async (t) => {
  const { GuardTokenRegistry } = await import("../dist/guard-tokens.js");
  const root = await mkdtemp(join(tmpdir(), "owl-memory-real-"));
  const db = openDatabase(join(root, "owl.db"));
  db.migrate(join(repoRoot, "packages/db/migrations"));
  const agentRunner = { runManagerPlan: async () => ({ outcome: "failed" }), runWorker: async () => ({ outcome: "failed" }), runReviewer: async () => ({ outcome: "failed" }), runAdvisor: async () => ({ reply: "" }) };
  const core = new Core({ db, agentRunner, version: "test", owlRoot: root });
  const adapter = new ExternalCoreAdapter(core, db, root, join(root, "data"));
  const guardTokens = GuardTokenRegistry.open(join(root, "guard-tokens"));
  const prior = process.env.OWL_API_TOKEN;
  process.env.OWL_API_TOKEN = "mem-token";
  const http = createOwlHttpServer({ core: adapter, webOut: root, bind: "127.0.0.1", port: 0, contract: { contract_version: "1.0.0" }, owlRoot: root, guardTokens });
  t.after(async () => {
    await http.close().catch(() => {});
    if (prior === undefined) delete process.env.OWL_API_TOKEN; else process.env.OWL_API_TOKEN = prior;
    await core.stop({ force: true });
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  try { await http.listen(); } catch (error) {
    if (error?.code === "EPERM" || error?.code === "EACCES") return t.skip("listen not permitted");
    throw error;
  }
  const origin = `http://127.0.0.1:${http.server.address().port}`;
  const call = (op, body, token) => fetch(`${origin}/api/v1/memory/${op}`, {
    method: op === "health" ? "GET" : "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(op === "health" ? {} : { body: JSON.stringify(body) }),
  });

  const owner = await (await call("health", undefined, "mem-token")).json();
  for (const key of ["storage", "index", "embedder", "injection", "probe_ms"]) assert.ok(key in owner, key);

  const seen = [];
  const search = core.memory.search.bind(core.memory);
  core.memory.search = async (input, ctx) => { seen.push(ctx); return search(input, ctx); };
  const lease = guardTokens.issue({ agent_run_id: "run-1", role: "worker" });
  const token = readFileSync(lease.file, "utf8");
  for (const [op, body] of [["search", { query: "x" }], ["expand", { note: "n" }], ["recall", {}], ["health"]]) {
    assert.equal((await call(op, body, token)).status, 200, op);
  }
  assert.equal(seen[0].caller, "worker");
  assert.equal(seen[0].agent_run_id, "run-1");
  assert.equal((await call("reindex", { mode: "diff" }, token)).status, 401);

  lease.release();
  for (const bad of [token, "not-a-token"]) assert.equal((await call("search", { query: "x" }, bad)).status, 401);
});

/** One stdio session of the built memory-mcp.js as `role`, with its guard token file; returns the JSON-RPC replies by id. */
async function mcpSession(origin, role, tokenFile, messages) {
  const env = { ...process.env, OWL_GUARD_API_BASE: `${origin}/api/v1`, OWL_GUARD_TOKEN_FILE: tokenFile, OWL_ROLE: role };
  delete env.OWL_API_TOKEN;
  const child = spawn(process.execPath, [join(repoRoot, "apps/server/dist/memory-mcp.js")], { env });
  let stdout = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stdin.end(messages.map((m) => JSON.stringify(m)).join("\n") + "\n");
  await new Promise((resolve) => child.on("close", resolve));
  return Object.fromEntries(stdout.trim().split("\n").map((l) => JSON.parse(l)).map((r) => [r.id, r]));
}

test("append is Advisor-only: HTTP refuses other roles and bad input without touching the page; MCP lists and routes it only for advisor", async (t) => {
  const { createHash } = await import("node:crypto");
  const { estimatePageTokens } = await import("../../../packages/core/dist/memory/page-format.js");
  const api = await setup(t, { startCore: true, withGuard: true });
  if (!api) return;
  const project = "01HZZZZZZZZZZZZZZZZZZZZZZP";
  const lease = (role) => api.guardTokens.issue({ agent_run_id: `run-${role}`, role });
  const leases = Object.fromEntries(["advisor", "worker", "manager"].map((role) => [role, lease(role)]));
  const post = (body, token) => api.call("append", body, token === null ? { authorization: "" } : { authorization: `Bearer ${token ?? readFileSync(leases.advisor.file, "utf8")}` });
  const input = { project_id: project, section: "落とし穴", text: "月末は固定日時を渡す", theme: "テストの注意" };

  const ok = await post(input);
  assert.equal(ok.status, 200);
  const done = await ok.json();
  assert.equal(done.status, "appended");
  const file = join(api.root, "knowledge", done.page);
  const text = readFileSync(file, "utf8");
  assert.match(text, /^- 月末は固定日時を渡す（会話\d{4}-\d{2}-\d{2}-1） <!-- owl:new /mu);
  assert.equal((await (await post(input)).json()).status, "duplicate");

  const sha = () => createHash("sha256").update(readFileSync(file)).digest("hex");
  const before = sha();
  for (const body of [{ ...input, section: "関連ページ" }, { ...input, section: "更新履歴" }, { ...input, section: "未知" }, { ...input, text: "" }, { ...input, text: "  \n " }, { project_id: project, text: "x" }, { project_id: project, section: "概要" }]) {
    const response = await post(body);
    assert.equal(response.status, 400, JSON.stringify(body));
  }
  for (const role of ["worker", "manager"]) assert.equal((await post({ ...input, text: "別の行" }, readFileSync(leases[role].file, "utf8"))).status, 403, role);
  assert.equal((await post({ ...input, text: "別の行" }, "mem-token")).status, 403, "owner");
  assert.ok((await post({ ...input, text: "別の行" }, null)).status >= 400, "no token");
  assert.equal(sha(), before);

  const list = { jsonrpc: "2.0", id: 2, method: "tools/list" };
  const call = { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "append", arguments: { ...input, text: "MCP 経由の追記" } } };
  const advisor = await mcpSession(api.origin, "advisor", leases.advisor.file, [list, call]);
  assert.deepEqual(advisor[2].result.tools.map((tool) => tool.name), ["index", "page", "search", "append"]);
  assert.ok(estimatePageTokens(advisor[2].result.tools.map((tool) => tool.description).join("")) <= 350);
  assert.equal(JSON.parse(advisor[3].result.content[0].text).status, "appended");
  assert.match(readFileSync(file, "utf8"), /- MCP 経由の追記（会話/u);

  const after = sha();
  for (const role of ["worker", "manager"]) {
    const replies = await mcpSession(api.origin, role, leases[role].file, [list, call]);
    assert.deepEqual(replies[2].result.tools.map((tool) => tool.name), ["index", "page", "search"], role);
    assert.deepEqual(JSON.parse(replies[3].result.content[0].text), { error: "unknown_tool" }, role);
  }
  assert.equal(sha(), after);
});
