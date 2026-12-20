import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { ExternalCoreAdapter } from "../../apps/server/dist/core.js";
import { KnowledgeBase } from "../../packages/core/dist/knowledge-base.js";
import { KnowledgeNotes } from "../../packages/core/dist/knowledge-notes.js";
import { createTestCore } from "../helpers/core.mjs";
import { startTestHttpServer } from "../helpers/http.mjs";
import { clip } from "../helpers/seed-knowledge.mjs";
import { tempDir } from "../helpers/temp.mjs";

const WORK_A = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const PROJECT = "01ARZ3NDEKTSV4RRFFQ69G5FAY";

async function setup(t, options = {}) {
  const root = await tempDir(t, "owl-knowledge-notes-");
  const notes = new KnowledgeNotes(new KnowledgeBase(root), options);
  return { root, notes };
}

test("parse(render(note)) preserves the full note including Rule promotion", async (t) => {
  const { notes } = await setup(t);
  const note = {
    id: "01ARZ3NDEKTSV4RRFFQ69G5FAZ",
    title: "SQLite retry policy",
    slug: "sqlite-retry-policy",
    tags: ["database", "retry"],
    sources: [WORK_A],
    links: ["01ARZ3NDEKTSV4RRFFQ69G5FBA"],
    project_ids: [PROJECT],
    created: "2026-09-26T09:00:00.000Z",
    updated: "2026-09-26T10:30:00.000Z",
    summary: "Retry database operations with bounded backoff.",
    claims: [{
      fingerprint: "9f86d081884c7d65",
      kind: "fact",
      text: "test",
      sources: [WORK_A],
    }],
    promotions: [{
      date: "2026-09-26",
      proposal_id: "01ARZ3NDEKTSV4RRFFQ69G5FBB",
      status: "applied",
      path: "rules/system/retry.yaml#owl-01ARZ3NDEKTSV4RRFFQ69G5FBB",
    }],
  };

  assert.deepEqual(notes.parse(notes.render(note)), note);
});

test("policies are read-only over HTTP while other knowledge folders remain writable", async (t) => {
  const root = await tempDir(t, "owl-knowledge-policies-readonly-");
  const webOut = join(root, ".web.out");
  await mkdir(webOut, { recursive: true });
  const { core: durableCore, db } = await createTestCore(t, { agentRunner: {}, version: "test", owlRoot: root, dataDir: root }, { start: true });
  const core = new ExternalCoreAdapter(durableCore, db, root, root);
  const api = await startTestHttpServer(t, { core, db, webOut, owlRoot: root }, { token: "knowledge-policies-readonly-owner-token" });
  if (!api) return t.skip("localhost listen is unavailable");
  const request = (method, path, body) => api.request(method, `/api/v1${path}`, body);
  const legacy = await new KnowledgeBase(root).create({ folder: "policies", filename: "legacy.md", tags: [], body: "移行済みポリシー本文" });
  const legacyPath = `/knowledge/${encodeURIComponent(legacy.path)}`;

  for (const [method, path, body] of [
    ["POST", "/knowledge", { folder: "policies/archive", filename: "new.md", body: "禁止" }],
    ["PUT", legacyPath, { body: "更新禁止" }],
    ["DELETE", legacyPath],
  ]) {
    const response = await request(method, path, body);
    assert.equal(response.status, 400, `${method} ${path} should be rejected`);
    const { error } = await response.json();
    assert.equal(error.code, "validation_error");
    assert.match(error.message, /移行済み.*読み取り専用/u);
  }
  const kept = await request("GET", legacyPath);
  assert.equal((await kept.json()).data.body.trim(), "移行済みポリシー本文");

  const created = await request("POST", "/knowledge", {
    folder: "global",
    filename: "new.md",
    tags: [],
    ...clip("切り抜きの例"),
  });
  assert.equal(created.status, 201, await created.clone().text());
});
