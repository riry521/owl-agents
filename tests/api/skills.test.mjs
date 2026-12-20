import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { createUlid } from "../../packages/db/dist/index.js";
import { ExternalCoreAdapter } from "../../apps/server/dist/core.js";
import { command, createTestCore } from "../helpers/core.mjs";
import { startTestHttpServer } from "../helpers/http.mjs";

const apiRoot = "/api/v1";
const token = "skill-api-owner-token";

async function startServer(t) {
  const { root, db, core: durableCore } = await createTestCore(t, {
    agentRunner: {
      runManagerPlan: async () => ({ outcome: "failed" }),
      runWorker: async () => ({ outcome: "failed" }),
      runReviewer: async () => ({ outcome: "failed" }),
      runAdvisor: async () => ({ reply: "" }),
      runCurator: async () => ({ ok: false, error: "curator_unavailable" }),
    },
    version: "test",
  }, { prefix: "owl-api-skills-" });
  const now = new Date().toISOString();
  await db.createWriteLane().transact((tx) => {
    tx.run("INSERT INTO owners (id, display_name, created_at, updated_at) VALUES ('owner:default', 'Owner', ?, ?)", now, now);
    tx.run("INSERT INTO works (id, owner_id, title, summary, size, state, rules_json, related_work_ids_json, created_at, updated_at) VALUES ('work-origin', 'owner:default', 'Release work', '', 'normal', 'ready', '[]', '[]', ?, ?)", now, now);
  });

  await durableCore.start();
  const core = new ExternalCoreAdapter(durableCore, db, root, join(root, "data"));
  const server = await startTestHttpServer(t, { core, db, webOut: root, owlRoot: root }, { token });
  if (!server) throw new Error("localhost listen is unavailable");

  const base = `${server.baseUrl}${apiRoot}`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const get = (path, options = {}) => fetch(`${base}${path}`, { headers: options.auth === false ? {} : headers });
  const write = (method, path, payload) => fetch(`${base}${path}`, {
    method,
    headers,
    body: JSON.stringify(command(payload, `idempotency-${createUlid()}`)),
  });
  return { base, db, durableCore, get, write, root };
}

async function rawGet(host, port, path) {
  return new Promise((resolvePromise, reject) => {
    const request = httpRequest({ host, port, path, method: "GET", headers: { authorization: `Bearer ${token}` } }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolvePromise({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
    });
    request.on("error", reject);
    request.end();
  });
}

function revisionInput(name, body) {
  return {
    name,
    files: {
      "SKILL.md": `---\nname: ${name}\ndescription: Release guidance.\nscope: global\ntags: [release]\n---\n${body}\n`,
      "references/checklist.md": "Checklist content.\n",
      "scripts/check.sh": "#!/bin/sh\necho \"東京 🌱\"\n",
    },
    meta: { description: "Release guidance.", tags: ["release"], scope: "global" },
    actor: "user",
    action: "create",
    reason: "Added through the Skill Box API test.",
    trial: true,
    source_work_id: "work-origin",
  };
}

test("skill routes show broken skills and reject invalid requests", async (t) => {
  const api = await startServer(t);
  await api.durableCore.skillBox.applyRevision(revisionInput("release-procedure", "# Release v1"));
  await api.durableCore.skillBox.applyRevision(revisionInput("broken-procedure", "# Broken"));
  await api.write("PATCH", "/skills/release-procedure", { state: "stale" });
  const stateRevision = api.durableCore.skillBox.listRevisions("release-procedure").find((revision) => revision.snapshot_json === null);
  assert.ok(stateRevision);

  const noSnapshot = await api.write("POST", "/skills/release-procedure/restore", { revision_id: stateRevision.id });
  assert.equal(noSnapshot.status, 400);
  assert.equal((await noSnapshot.json()).error.code, "validation_error");
  const unknownRevision = await api.get(`/skills/release-procedure/revisions/${createUlid()}`);
  assert.equal(unknownRevision.status, 404);
  const missingFile = await api.get("/skills/release-procedure/files/references/missing.md");
  assert.equal(missingFile.status, 404);
  await mkdir(join(api.root, "skills", "release-procedure", "references", "nested"));
  const directoryFile = await api.get("/skills/release-procedure/files/references/nested");
  assert.equal(directoryFile.status, 404);
  assert.equal((await directoryFile.json()).error.code, "skill_file_not_found");

  const address = new URL(api.base);
  for (const path of ["../SKILL.md", "references%2F..%2F..%2Fx", "%2e%2e/SKILL.md", "references/%2e%2e"]) {
    const response = await rawGet(address.hostname, Number(address.port), `${apiRoot}/skills/release-procedure/files/${path}`);
    assert.equal(response.status, 400, path);
  }
  assert.equal((await api.get("/skills", { auth: false })).status, 401);

  for (const payload of [{ state: "deleted" }, { scope: "team" }, { state: "active", scope: "team" }]) {
    const response = await api.write("PATCH", "/skills/release-procedure", payload);
    assert.equal(response.status, 400, JSON.stringify(payload));
  }
  assert.equal(api.durableCore.skillBox.getSkill("release-procedure").state, "stale");
  const badSettings = await api.write("PUT", "/settings/skills", { mode: "conservative" });
  assert.equal(badSettings.status, 400);

  const emptyTrial = await api.get("/skills?trial=");
  assert.equal(emptyTrial.status, 200);
  assert.equal((await emptyTrial.json()).data.length, 2);
  const wildcard = await api.get("/skills?q=%25");
  assert.equal(wildcard.status, 200);
  assert.equal((await wildcard.json()).data.length, 0);

  await rm(join(api.root, "skills", "broken-procedure"), { recursive: true, force: true });
  await api.db.createWriteLane().transact((tx) => {
    tx.run("UPDATE skills SET broken_reason = 'skill_directory_missing' WHERE name = 'broken-procedure'");
  });
  const listed = (await (await api.get("/skills")).json()).data;
  assert.equal(listed.find((skill) => skill.name === "broken-procedure")?.broken_reason, "skill_directory_missing");
  const brokenDetail = await api.get("/skills/broken-procedure");
  assert.equal(brokenDetail.status, 200);
  const brokenData = (await brokenDetail.json()).data;
  assert.deepEqual(brokenData.files, {});
  assert.equal(brokenData.skill.broken_reason, "skill_directory_missing");
});
