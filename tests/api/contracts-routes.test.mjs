import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { createUlid } from "../../packages/db/dist/index.js";
import { ExternalCoreAdapter } from "../../apps/server/dist/core.js";
import { createTestCore } from "../helpers/core.mjs";
import { startTestHttpServer } from "../helpers/http.mjs";
import { repoRoot } from "../helpers/paths.mjs";

const openapi = readFileSync(join(repoRoot, "contracts/openapi/owl-api-v1.yaml"), "utf8");

/** Return the indented YAML block that starts at `header` (exclusive of following siblings). */
function yamlBlock(text, header) {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line === header);
  assert.notEqual(start, -1, `missing OpenAPI block ${header.trim()}`);
  const indent = header.length - header.trimStart().length;
  const block = [lines[start]];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim().length > 0 && line.length - line.trimStart().length <= indent) break;
    block.push(line);
  }
  return block.join("\n");
}

test("a real GET /tasks/{task_id} response fits the OpenAPI TaskDetail (required keys present, no key outside its properties)", async (t) => {
  const { root, db, core } = await createTestCore(t, {}, { prefix: "owl-api-taskdetail-", start: true });
  const server = await startTestHttpServer(t, { core: new ExternalCoreAdapter(core, db, root, join(root, "data")), webOut: root, owlRoot: root }, { token: "taskdetail-token" });
  if (!server) return t.skip("listen not permitted");
  const created = await core.createWork({ request_id: createUlid(), idempotency_key: `w:${createUlid()}`, expected_version: 0, payload: { title: "w", summary: "s", size: "normal", project_id: null } });
  const taskId = createUlid();
  const now = new Date().toISOString();
  await db.createWriteLane().transact((tx) => tx.run(
    "INSERT INTO tasks (id, work_id, title, type, status, priority, context, acceptance, created_at, updated_at) VALUES (?, ?, 't', 'code', 'waiting', 'normal', '', 'a', ?, ?)",
    taskId, created.data.work_id, now, now,
  ));
  const data = (await (await server.request("GET", `/api/v1/tasks/${taskId}`)).json()).data;

  const detail = yamlBlock(openapi, "    TaskDetail:");
  const properties = [...yamlBlock(detail, "      properties:").matchAll(/^ {8}(\w+):/gmu)].map((m) => m[1]);
  const required = [...yamlBlock(detail, "      required:").matchAll(/^ {8}- (\w+)/gmu)].map((m) => m[1]);
  assert.ok(properties.includes("prerequisite") && properties.includes("stop_reason"));
  for (const key of required) assert.ok(key in data, `missing ${key}`);
  assert.deepEqual(Object.keys(data).filter((key) => !properties.includes(key)), [], "additionalProperties: false");

  // prerequisite and stop_reason must be present in the response and typed as the schema declares.
  assert.ok("prerequisite" in data && "stop_reason" in data);
  assert.match(yamlBlock(detail, "        prerequisite:"), /\$ref: '#\/components\/schemas\/TaskPrerequisite'\n\s+- type: 'null'/u);
  assert.ok(data.prerequisite === null || (typeof data.prerequisite === "object" && !Array.isArray(data.prerequisite)));
  assert.match(yamlBlock(detail, "        stop_reason:"), /type: \[string, 'null'\]/u);
  assert.ok(data.stop_reason === null || typeof data.stop_reason === "string");
  // Properties typed by $ref: ULID/RFC3339 are strings, Version is an integer; depends_on is an array of strings.
  for (const name of properties) {
    const ref = yamlBlock(detail, `        ${name}:`).match(/^        \w+:\n {10}\$ref: '#\/components\/schemas\/(\w+)'/u)?.[1];
    if (ref === "ULID" || ref === "RFC3339") assert.equal(typeof data[name], "string", name);
    if (ref === "Version") assert.ok(Number.isInteger(data[name]), name);
  }
  assert.ok(Array.isArray(data.depends_on) && data.depends_on.every((id) => typeof id === "string"));

  // fixer_escalation is null until the Task moved to the Fixer, then carries the rejection count, in both TaskDetail and TaskSummary.
  assert.ok(properties.includes("fixer_escalation"));
  assert.equal(data.fixer_escalation, null);
  await db.createWriteLane().transact((tx) => tx.run("UPDATE tasks SET fixer_escalated_rejections = 2 WHERE id = ?", taskId));
  const escalated = (await (await server.request("GET", `/api/v1/tasks/${taskId}`)).json()).data;
  assert.deepEqual(escalated.fixer_escalation, { rejections: 2 });
  assert.deepEqual(Object.keys(escalated).filter((key) => !properties.includes(key)), []);
  const listed = (await (await server.request("GET", `/api/v1/works/${created.data.work_id}/tasks`)).json()).data;
  assert.deepEqual(listed.find((task) => task.id === taskId).fixer_escalation, { rejections: 2 });
});
