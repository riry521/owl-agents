import assert from "node:assert/strict";
import { chmod, mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { createUlid } from "../../packages/db/dist/index.js";
import { MemoryIndex } from "../../packages/core/dist/memory/memory-index.js";
import { PageLibrarian } from "../../packages/core/dist/memory/page-librarian.js";
import { PageRouter } from "../../packages/core/dist/memory/page-router.js";
import { createTestCore } from "../helpers/core.mjs";
import { tempDir } from "../helpers/temp.mjs";

const NOW = new Date("2026-10-05T12:00:00Z");

const conversation = (n) => `---
id: ${createUlid()}
type: conversation-log
title: 会話 2026-10-04-${n}
conversation_id: ${createUlid()}
session_id: ${createUlid()}
compaction_index: 1
cause: owl
summary_source: provider
extraction: pending
created: 2026-10-04
---
# 会話 2026-10-04-${n}

## 話したこと
- （司書待ち）

## 決まったこと
- （司書待ち）

## 学んだこと
- （司書待ち）

## 反映先
- （司書待ち）

## 原文
会話 ${n} の要約です。
`;

const clipping = (n) => `---
id: ${createUlid()}
type: clipping
title: 資料 ${n}
source_url: https://example.com/${n}
retrieved_at: 2026-10-01T05:00:00Z
retrieved_by: research-recorder
summary: 資料 ${n} の要約。
created: 2026-10-01
---
# 資料 ${n}

## 出典
- URL: https://example.com/${n}
- 取得: 2026-10-01（research-recorder）

## 要点
- 要点 ${n}

## 関係する Project
- （なし）
`;

/** A vault with `conversations` pending logs and `clippings` unused clippings; each file is `ageSeconds(i)` old. */

async function setup(t, { conversations, clippings = 0, batch, propose, wrapRouter = (router) => router }) {
  const parent = await tempDir(t, "owl-librarian-batch-");
  const vault = join(parent, "vault");
  const dataDir = join(parent, "data");
  await mkdir(join(vault, "conversations", "2026-10"), { recursive: true });
  await mkdir(join(vault, "research"), { recursive: true });
  await mkdir(dataDir, { recursive: true });
  const files = [];
  const write = async (rel, text, i) => {
    const file = join(vault, rel);
    await writeFile(file, text);
    const at = new Date(NOW.getTime() - (10_000 - i) * 1000);
    await utimes(file, at, at);
    files.push(rel);
  };
  for (let i = 0; i < conversations; i += 1) await write(`conversations/2026-10/${i}.md`, conversation(i), i);
  for (let i = 0; i < clippings; i += 1) await write(`research/c${i}.md`, clipping(i), conversations + i);
  const storage = { isAvailable: () => true, activeDir: () => vault, withRead: async (op) => op(), status: () => ({ available: true, dir: vault, since: null }) };
  const index = new MemoryIndex({ dataDir, storage, watch: false });
  const requests = [];
  const librarian = new PageLibrarian({
    vault: { isAvailable: () => true, activeDir: () => vault, withWrite: (fn) => fn() }, dataDir,
    index: { refresh: () => index.refreshChanged(), listPages: (query) => index.listPages(query) },
    router: wrapRouter(new PageRouter({ knowledgeDir: () => vault, withWrite: (fn) => fn(), now: () => NOW })),
    propose: async (request) => { requests.push(request); return propose(request); },
    model: () => ({ provider: "claude", model: "m", effort: "low" }), batch: () => batch.current, now: () => NOW, logger: { warn: () => undefined },
  });
  t.after(async () => { await index.stop(); });
  await index.start();
  await index.rebuild("manual");
  return { vault, dataDir, files, librarian, requests, run: () => librarian.run({ run_id: createUlid(), mode: "nightly" }) };
}

const takeAll = (request) => ({
  ok: true,
  output: {
    operations: [
      ...request.conversations.map((c) => ({ op: "take_conversation", conversation: c.path, h: c.h, items: [{ kind: "fact", text: `事実 ${c.path}` }] })),
      ...request.clippings.map((c) => ({ op: "set_usage", clipping: c.path, h: c.h, text: `使いどころ ${c.path}` })),
    ],
  },
});
const sent = (request) => [...request.conversations, ...request.clippings].map((x) => x.path);

test("a write failure on one entry leaves only that entry pending, and an input that cannot fit the limit is not sent", async (t) => {
  const batch = { current: { max_items: 10, max_input_tokens: 60000 } };
  const env = await setup(t, { conversations: 1, batch, propose: async (request) => takeAll(request) });
  await mkdir(join(env.vault, "conversations", "2026-11"), { recursive: true });
  const second = "conversations/2026-11/late.md";
  await writeFile(join(env.vault, second), conversation("late"));
  await chmod(join(env.vault, "conversations", "2026-11"), 0o555); // the second entry cannot be written
  const failed = await env.librarian.run({ run_id: createUlid(), mode: "nightly" });
  await chmod(join(env.vault, "conversations", "2026-11"), 0o755);
  assert.equal(failed.applied, 1);
  assert.deepEqual(failed.rejected.map((r) => r.code), ["write_failed"]);
  assert.doesNotMatch(await readFile(join(env.vault, env.files[0]), "utf8"), /extraction: pending/u);
  assert.match(await readFile(join(env.vault, second), "utf8"), /extraction: pending/u);

  await env.run();
  assert.deepEqual(sent(env.requests[1]), [second]);

  await writeFile(join(env.vault, "conversations", "2026-11", "next.md"), conversation("next"));
  batch.current = { max_items: 10, max_input_tokens: 1 };
  const before = env.requests.length;
  assert.match((await env.run()).error, /^input_over_limit/u);
  assert.equal(env.requests.length, before);
});

const themePage = (id, title) => `---
id: ${id}
type: theme
title: ${title}
summary: ${title}の要約
scope: common
status: active
integrated_hash:
integrated_at:
created: 2026-09-20
updated: 2026-10-01
---
# ${title}

## 概要
${title}の概要。

## 決まりごと
（なし）

## 落とし穴
（なし）

## 手順
（なし）

## 関連ページ
（なし）

## 更新履歴
- 2026-09-28 W812 新規作成
`;

test("a batch 2 failure keeps batch 1 results and settled inputs and restores only theme / index", async (t) => {
  const themeA = "common/a.md";
  const indexPath = "common/_index.md";
  const requests = [];
  const afterBatch1 = {};
  let vault;
  const read = (rel) => readFile(join(vault, rel), "utf8");
  // The real Core, so the real PageRouter and IndexBuilder run; only the model is fake.
  const { core, db } = await createTestCore(t, { agentRunner: { runLibrarianOperations: async (request) => {
    requests.push(request);
    const out = takeAll(request);
    for (const op of out.output.operations) op.items = [{ kind: "decision", text: `決定 ${op.conversation}` }];
    out.output.operations.push({ op: "link", from: themeA, to: requests.length === 1 ? "common/b.md" : "common/c.md", relation: `関連 batch ${requests.length}` });
    if (requests.length === 2) {
      afterBatch1.theme = await read(themeA);
      afterBatch1.index = await read(indexPath);
      // A directory where Home.md belongs makes batch 2's index rebuild fail after it rewrote the common index.
      await rm(join(vault, "Home.md"), { force: true });
      await mkdir(join(vault, "Home.md"));
    }
    return out;
  } } }, { start: true });
  const at = NOW.toISOString();
  await db.createWriteLane().transact((tx) => {
    tx.run("INSERT OR IGNORE INTO owners (id, display_name, created_at, updated_at) VALUES ('owner:default', 'Owner', ?, ?)", at, at);
    const set = (key, value) => tx.run("INSERT OR REPLACE INTO settings (key, owner_id, schema_version, value_json, updated_at) VALUES (?, 'owner:default', '1.0.0', ?, ?)", key, JSON.stringify(value), at);
    set("memory_mode", "pages");
    set("memory_librarian_batch", { max_items: 2, max_input_tokens: 60000, max_batches: 2 });
    set("model_settings", { version: 1, roles: [{ role: "librarian", provider: "claude", model: "m", effort: "low" }] });
  });
  vault = core.activeKnowledgeDir();
  const logs = [0, 1, 2, 3].map((i) => `conversations/2026-10/${i}.md`);
  await mkdir(join(vault, "conversations", "2026-10"), { recursive: true });
  await mkdir(join(vault, "common"), { recursive: true });
  for (const [i, rel] of logs.entries()) await writeFile(join(vault, rel), conversation(i));
  const originalTheme = themePage(createUlid(), "テーマ A");
  await writeFile(join(vault, themeA), originalTheme);
  await writeFile(join(vault, "common/b.md"), themePage(createUlid(), "テーマ B"));
  await writeFile(join(vault, "common/c.md"), themePage(createUlid(), "テーマ C"));

  const run = await core.runCuration({ kind: "librarian", trigger: "manual_api", actor: "owner" });
  const { report } = core.getCurationRun(run.id);
  assert.match(report.error, /^write_failed:/u, JSON.stringify(report));
  assert.equal(requests.length, 2);
  for (const rel of logs) assert.doesNotMatch(await read(rel), /extraction: pending/u, "settled inputs stay");
  assert.notEqual(afterBatch1.theme, originalTheme, "batch 1 wrote the theme page");
  assert.match(afterBatch1.theme, /関連 batch 1/u);
  assert.equal(await read(themeA), afterBatch1.theme, "the theme page is restored to batch 1's content");
  assert.equal(await read(indexPath), afterBatch1.index, "only the failed batch's index write is undone");
  assert.equal((await core.memoryPendingStats()).pending_conversations, 0);
});

test("a rejected take_conversation does not undo lines another writer added to a theme page after the router wrote", async (t) => {
  const batch = { current: { max_items: 2, max_input_tokens: 60000, max_batches: 1 } };
  const notes = "common/その他の注意.md";
  let vault;
  let calls = 0;
  // The real router writes both lines; before the second one another writer edits the page and the folder turns read-only.
  const wrapRouter = (router) => ({ route: async (input) => {
    calls += 1;
    if (calls === 2) {
      await writeFile(join(vault, notes), (await readFile(join(vault, notes), "utf8")).replace("## 決まりごと\n", "## 決まりごと\n- 別の書き手が足した行\n"));
      await chmod(join(vault, "common"), 0o555);
    }
    return router.route(input);
  } });
  const env = await setup(t, {
    conversations: 1, batch, wrapRouter,
    propose: async (request) => ({ ok: true, output: { operations: request.conversations.map((c) => ({ op: "take_conversation", conversation: c.path, h: c.h, items: [{ kind: "fact", text: "一つ目" }, { kind: "fact", text: "二つ目" }] })) } }),
  });
  vault = env.vault;
  await mkdir(join(vault, "common"), { recursive: true });
  await writeFile(join(vault, notes), themePage(createUlid(), "その他の注意"));
  const report = await env.run();
  await chmod(join(vault, "common"), 0o755);
  assert.equal(calls, 2);
  assert.ok(report.rejected.some((r) => r.code.startsWith("route_failed")), JSON.stringify(report.rejected));
  assert.match(await readFile(join(vault, notes), "utf8"), /別の書き手が足した行/u);
  assert.match(await readFile(join(vault, notes), "utf8"), /一つ目/u);
});
