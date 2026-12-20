import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import { ExternalCoreAdapter } from "../../apps/server/dist/core.js";
import { createUlid } from "../../packages/db/dist/index.js";
import { createTestCore } from "../helpers/core.mjs";
import { startTestHttpServer } from "../helpers/http.mjs";
import { loadOpenApi, schemaErrors } from "../helpers/openapi.mjs";

const token = "screen-views-token";
const openapi = loadOpenApi();
const viewErrors = (value, name) => schemaErrors(openapi, value, `#/components/schemas/${name}`);

function seed(db) {
  const now = new Date().toISOString();
  const later = new Date(Date.now() + 1000).toISOString();
  const ids = { workA: createUlid(), workB: createUlid() };
  ids.taskA = createUlid();
  ids.taskASuperseded = createUlid();
  ids.taskB = createUlid();
  ids.runOld = createUlid();
  ids.runNew = createUlid();
  ids.runB = createUlid();
  ids.reportOld = createUlid();
  ids.reportNew = createUlid();
  ids.reportB = createUlid();
  ids.decisionAOpen = createUlid();
  ids.decisionAResolved = createUlid();
  ids.decisionBOpen = createUlid();
  db.createWriteLane().transact((tx) => {
    tx.run("INSERT OR IGNORE INTO owners (id, display_name, created_at, updated_at) VALUES ('owner:default', 'Owner', ?, ?)", now, now);
    for (const [id, title] of [[ids.workA, "Work A"], [ids.workB, "Work B"]]) {
      tx.run(
        `INSERT INTO works (id, owner_id, project_id, title, summary, size, state, rules_json, related_work_ids_json, created_at, updated_at)
         VALUES (?, 'owner:default', NULL, ?, '', 'normal', 'running', '[]', '[]', ?, ?)`,
        id, title, now, now,
      );
    }
    for (const [id, workId, superseded] of [[ids.taskA, ids.workA, null], [ids.taskASuperseded, ids.workA, now], [ids.taskB, ids.workB, null]]) {
      tx.run(
        `INSERT INTO tasks (id, work_id, title, type, status, priority, context, acceptance, superseded_at, created_at, updated_at)
         VALUES (?, ?, 'Task', 'code', 'running', 'normal', '', '', ?, ?, ?)`,
        id, workId, superseded, now, now,
      );
    }
    for (const [id, workId, taskId] of [[ids.runOld, ids.workA, ids.taskA], [ids.runNew, ids.workA, ids.taskA], [ids.runB, ids.workB, ids.taskB]]) {
      tx.run(
        `INSERT INTO agent_runs (id, work_id, task_id, role, provider, model, status, created_at, updated_at)
         VALUES (?, ?, ?, 'worker', 'claude', 'test-model', 'completed', ?, ?)`,
        id, workId, taskId, now, now,
      );
    }
    for (const [id, runId, summary, at] of [[ids.reportOld, ids.runOld, "old", now], [ids.reportNew, ids.runNew, "new", later], [ids.reportB, ids.runB, "other work", later]]) {
      tx.run(
        `INSERT INTO reports (id, agent_run_id, schema_version, result, payload_json, raw_response_sha256, raw_response_bytes, created_at)
         VALUES (?, ?, '1', 'success', ?, ?, 0, ?)`,
        id, runId, JSON.stringify({ kind: "report", work_done: summary }), "0".repeat(64), at,
      );
    }
    for (const [id, workId, status, blocked] of [
      [ids.decisionAOpen, ids.workA, "open", [ids.taskA, ids.taskASuperseded]],
      [ids.decisionAResolved, ids.workA, "resolved", []],
      [ids.decisionBOpen, ids.workB, "open", [ids.taskB]],
    ]) {
      tx.run(
        `INSERT INTO decisions
           (id, work_id, scope, status, blocked_task_ids_json, reason, question, tried, current_state, options_json, recommended, allow_free_text, issuer_role, state_version, created_at)
         VALUES (?, ?, 'task', ?, ?, 'r', 'q', 't', 's', '[]', NULL, 1, 'core', 0, ?)`,
        id, workId, status, JSON.stringify(blocked), now,
      );
    }
    return null;
  });
  return ids;
}

async function openApi(t) {
  const { root, db, core } = await createTestCore(t, {}, { prefix: "owl-screen-views-" });
  const adapter = new ExternalCoreAdapter(core, db, root, join(root, "data"));
  t.after(() => adapter.shutdown({ force: true, timeoutMs: 0 }).catch(() => undefined));
  const api = await startTestHttpServer(t, { core: adapter, db, webOut: root, owlRoot: root }, { token });
  if (!api) return null;
  const get = async (route) => {
    const response = await fetch(`${api.baseUrl}/api/v1${route}`, { headers: { authorization: `Bearer ${token}` } });
    return { status: response.status, body: await response.json() };
  };
  return { db, core, adapter, get, ids: seed(db) };
}

test("GET /works/{id}/view returns only that Work's decisions, the newest report per Task and no superseded Task", async (t) => {
  const api = await openApi(t);
  if (!api) return t.skip("localhost listen is unavailable");
  const { ids } = api;

  const { status, body } = await api.get(`/works/${ids.workA}/view`);
  assert.equal(status, 200);
  assert.equal(typeof body.request_id, "string");
  assert.equal(body.version, body.data.work.state_version);
  assert.deepEqual(body.data.decisions.map((d) => d.id).sort(), [ids.decisionAOpen, ids.decisionAResolved].sort());
  assert.deepEqual(body.data.decisions.map((d) => d.status).sort(), ["open", "resolved"]);
  assert.deepEqual(body.data.reports.map((r) => r.id), [ids.reportNew]);
  assert.equal(body.data.reports[0].task_id, ids.taskA);
  assert.deepEqual(body.data.tasks.map((task) => task.id), [ids.taskA]);
  assert.deepEqual(viewErrors(body.data, "WorkView"), []);

  assert.equal((await api.get(`/works/${createUlid()}/view`)).status, 404);
});

test("GET /decisions/{id}/view returns the decision, its Work and blocked Tasks including superseded ones", async (t) => {
  const api = await openApi(t);
  if (!api) return t.skip("localhost listen is unavailable");
  const { ids } = api;

  const { status, body } = await api.get(`/decisions/${ids.decisionAOpen}/view`);
  assert.equal(status, 200);
  assert.equal(body.version, body.data.decision.state_version);
  assert.equal(body.data.decision.id, ids.decisionAOpen);
  assert.equal(body.data.work.id, ids.workA);
  assert.deepEqual(body.data.blocked_tasks.map((task) => task.id).sort(), [ids.taskA, ids.taskASuperseded].sort());
  assert.deepEqual(viewErrors(body.data, "DecisionView"), []);

  assert.equal((await api.get(`/decisions/${createUlid()}/view`)).status, 404);

  const open = await api.get("/decisions?status=open");
  assert.deepEqual(open.body.data.map((d) => d.id).sort(), [ids.decisionAOpen, ids.decisionBOpen].sort());
});

test("backlog, tokens and settings views return what the existing GET routes return and no secret values", async (t) => {
  const api = await openApi(t);
  if (!api) return t.skip("localhost listen is unavailable");
  const secret = "typesafe-secret-value-1234567890";
  await api.adapter.setTypesafeApiKey(secret);
  const data = async (route) => (await api.get(route)).body.data;

  const backlog = await api.get("/backlog/view");
  assert.equal(backlog.status, 200);
  const list = await api.get("/backlog");
  assert.deepEqual(backlog.body.data.items, list.body.data);
  assert.equal(backlog.body.data.next_offset, list.body.next_offset);
  assert.deepEqual(backlog.body.data.projects, await data("/projects"));
  assert.deepEqual(viewErrors(backlog.body.data, "BacklogView"), []);

  const tokens = await api.get("/tokens/view?period=30d&top=5");
  assert.equal(tokens.status, 200);
  const withoutUntil = ({ until, ...rest }) => rest; // the report stamps the time it was built
  assert.deepEqual(withoutUntil(tokens.body.data.report), withoutUntil(await data("/token-usage?period=30d&top=5")));
  assert.deepEqual(tokens.body.data.plan_usage_settings, await data("/settings/plan-usage"));
  assert.deepEqual(tokens.body.data.projects, backlog.body.data.projects);
  const withoutGeneratedAt = ({ generated_at, ...rest }) => rest; // plan usage stamps the time it was read
  assert.deepEqual(withoutGeneratedAt(tokens.body.data.plan_usage), withoutGeneratedAt(await data("/plan-usage")));
  assert.deepEqual(viewErrors(tokens.body.data, "TokensView"), []);

  const settings = await api.get("/settings/view");
  assert.equal(settings.status, 200);
  const routes = {
    models: "/settings/models",
    providers: "/settings/providers",
    hybrid: "/settings/hybrid",
    child_runs: "/settings/child-runs",
    language: "/settings/language",
    remake_limits: "/settings/remake-limits",
    fixer_escalation: "/settings/fixer-escalation",
    knowledge_automation: "/settings/knowledge-automation",
    advisor_persona: "/settings/advisor-persona",
    advisor_folders: "/settings/advisor-folders",
    integrations: "/settings/integrations",
    typesafe: "/settings/typesafe",
    knowledge_storage: "/settings/knowledge-storage",
  };
  for (const [key, route] of Object.entries(routes)) assert.deepEqual(settings.body.data[key], await data(route), key);
  assert.deepEqual(settings.body.data.system_status, (await api.get("/system/status")).body);
  assert.deepEqual(viewErrors(settings.body.data, "SettingsView"), []);
  assert.ok(!JSON.stringify(settings.body).includes(secret));
  assert.notEqual(settings.body.data.typesafe.typesafe_api_key, "");
});
