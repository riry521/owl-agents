import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { Core } from "../dist/index.js";
import { curationReportFailure } from "../dist/curation-summary.js";
import { LibrarianScheduler } from "../dist/librarian-scheduler.js";
import { MemoryIndex } from "../dist/memory/memory-index.js";
import { PageLibrarian } from "../dist/memory/page-librarian.js";
import { itemsOf } from "../dist/memory/page-operations.js";
import { openDatabase } from "../../db/dist/index.js";

class FakeClock {
  constructor(now) { this.value = new Date(now); this.timers = new Map(); this.nextId = 0; }
  now() { return new Date(this.value); }
  setTimeout(callback, ms) {
    const handle = { id: ++this.nextId, unref: () => undefined };
    this.timers.set(handle, { callback, at: this.value.getTime() + ms });
    return handle;
  }
  clearTimeout(handle) { this.timers.delete(handle); }
  async advanceTo(now) {
    const target = new Date(now).getTime();
    while (true) {
      const next = [...this.timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > target) break;
      this.timers.delete(next[0]);
      this.value = new Date(next[1].at);
      next[1].callback();
      for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    }
    this.value = new Date(target);
  }
}

/** Waits for the run started by the fake clock to finish its file and database work. That work is real file I/O on the thread pool, which a fixed setImmediate loop outruns on a slow machine, so this yields with a short timer up to a generous deadline. */
async function settled(done) {
  const deadline = Date.now() + 30_000;
  while (!done() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.ok(done(), "the scheduled run finished");
}

const PID = "01HZZZZZZZZZZZZZZZZZZZZZZP";
const NEW = "<!-- owl:new 2026-10-03 W9 -->";
const PAGE = `---\nid: 01HZZZZZZZZZZZZZZZZZZZZZZA\ntype: theme\ntitle: テスト\nsummary: テストの要約\nscope: project\nproject_id: ${PID}\nstatus: active\nintegrated_hash: \nintegrated_at: \ncreated: 2026-09-20\nupdated: 2026-10-01\n---\n# テスト\n\n## 概要\nテストの概要。\n\n## 決まりごと\n（なし）\n\n## 落とし穴\n- 新しい落とし穴（W9） ${NEW}\n\n## 手順\n（なし）\n\n## 関連ページ\n（なし）\n\n## 更新履歴\n- 2026-09-28 W812 新規作成\n`;
const PATH = "projects/kotori/テスト.md";

test("the librarian runs once per librarian_times slot, with no run reserved by an append", async () => {
  const root = mkdtempSync(join(tmpdir(), "owl-librarian-scheduler-"));
  const vault = join(root, "vault");
  mkdirSync(join(vault, dirname(PATH)), { recursive: true });
  writeFileSync(join(vault, PATH), PAGE);
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { recursive: true });
  const storage = { isAvailable: () => true, activeDir: () => vault, withRead: async (op) => op(), status: () => ({ available: true, dir: vault, since: null }) };
  const index = new MemoryIndex({ dataDir, storage, watch: false });
  const clock = new FakeClock(new Date(2026, 9, 5, 22, 0));
  const modes = [];
  let proposals = 0;
  const librarian = new PageLibrarian({
    vault: { isAvailable: () => true, activeDir: () => vault, withWrite: (fn) => fn() },
    dataDir,
    index: { refresh: () => index.refreshChanged(), listPages: (query) => index.listPages(query) },
    propose: async () => {
      proposals += 1;
      const h = itemsOf(readFileSync(join(vault, PATH), "utf8")).find((s) => s.section === "落とし穴").items[0].h;
      return { ok: true, output: { operations: [{ op: "move", item: { page: PATH, section: "落とし穴", h }, to: { page: PATH, section: "落とし穴" } }] } };
    },
    model: () => ({ provider: "claude", model: "m", effort: "low" }),
    workExists: () => true,
    logger: { warn: () => undefined },
  });
  assert.equal(librarian.schedule, undefined);
  assert.equal(librarian.stop, undefined);
  const scheduler = new LibrarianScheduler({
    run: async () => { const report = await librarian.run({ run_id: `01HRUN${String(proposals).padStart(20, "0")}`, mode: "nightly" }); modes.push(report.mode); return report; },
    clock,
    maxTickMs: 60_000,
  });
  try {
    await index.start();
    await index.rebuild("manual");
    scheduler.start(["03:00"]);
    // an append during the day (the file changes) reserves nothing
    writeFileSync(join(vault, PATH), PAGE.replace("（なし）\n\n## 落とし穴", `- 追記（W10） <!-- owl:new 2026-10-05 W10 -->\n\n## 落とし穴`));
    await clock.advanceTo(new Date(2026, 9, 6, 2, 59));
    assert.equal(proposals, 0);
    await clock.advanceTo(new Date(2026, 9, 6, 3, 0));
    await settled(() => modes.length === 1);
    assert.equal(proposals, 1);
    assert.deepEqual(modes, ["nightly"]);
    assert.ok(!readFileSync(join(vault, PATH), "utf8").includes("<!-- owl:new 2026-10-03 W9"));
    await clock.advanceTo(new Date(2026, 9, 6, 23, 0));
    assert.equal(proposals, 1);
    await clock.advanceTo(new Date(2026, 9, 7, 3, 0));
    await settled(() => modes.length === 2);
    assert.equal(proposals, 2);
  } finally {
    await scheduler.stop();
    await index.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("runCuration records the real page run: a model failure or a run that organizes nothing is failed, an organized page succeeds", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "owl-librarian-run-"));
  const db = openDatabase(join(root, "owl.db"));
  db.migrate(fileURLToPath(new URL("../../db/migrations", import.meta.url)));
  let answer;
  const core = new Core({ db, agentRunner: { runLibrarianOperations: async () => answer }, version: "test", owlRoot: root });
  t.after(async () => { await core.stop({ force: true }); db.close(); await rm(root, { recursive: true, force: true }); });
  await core.start();
  await db.createWriteLane().transact((tx) => {
    const now = new Date().toISOString();
    tx.run("INSERT OR IGNORE INTO owners (id, display_name, created_at, updated_at) VALUES ('owner:default', 'Owner', ?, ?)", now, now);
    const set = (key, value) => tx.run("INSERT OR REPLACE INTO settings (key, owner_id, schema_version, value_json, updated_at) VALUES (?, 'owner:default', '1.0.0', ?, ?)", key, JSON.stringify(value), now);
    set("memory_mode", "pages");
    set("model_settings", { version: 1, roles: [{ role: "librarian", provider: "claude", model: "m", effort: "low" }] });
  });
  const file = join(core.activeKnowledgeDir(), PATH);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, PAGE);
  const run = async (trigger) => core.getCurationRun((await core.runCuration({ kind: "librarian", trigger, actor: "owner" })).id);

  answer = { ok: false, error: "propose_failed" };
  const failed = await run("manual_api");
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /propose_failed/u);

  answer = { ok: true, output: { operations: [] } };
  const idle = await run("manual_api");
  assert.equal(idle.status, "failed", JSON.stringify(idle));
  assert.equal(idle.report.mode, "manual");
  assert.ok(idle.report.remaining > 0 && idle.report.pages.length === 0, JSON.stringify(idle.report));

  const h = itemsOf(readFileSync(file, "utf8")).find((s) => s.section === "落とし穴").items[0].h;
  answer = { ok: true, output: { operations: [{ op: "move", item: { page: PATH, section: "落とし穴", h }, to: { page: PATH, section: "落とし穴" } }] } };
  const organized = await run("scheduled");
  assert.equal(organized.status, "succeeded", JSON.stringify(organized));
  assert.equal(organized.report.mode, "nightly");
  assert.ok(!readFileSync(file, "utf8").includes("owl:new"));
});

test("a librarian run skipped on purpose is not recorded as failed", () => {
  assert.equal(curationReportFailure("librarian", { skipped: "librarian_running", pages: [], remaining: 3 }, "ja"), null);
});
