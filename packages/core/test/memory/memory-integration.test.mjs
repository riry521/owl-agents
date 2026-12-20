import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { KnowledgeBase } from "../../dist/knowledge-base.js";
import { KnowledgeLocation, KNOWLEDGE_MARKER_FILE } from "../../dist/knowledge-location.js";
import { clippingText } from "./clipping-text.mjs";
import { MemoryService } from "../../dist/memory/memory-service.js";

// Wired like Core (used by the disconnect/direct-edit tests): KnowledgeLocation -> MemoryService, KnowledgeBase writes notify the index,
// LearningPipeline's onNotesChanged is `() => memory.notifyChanged()`.
function setup(locationOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), "owl-memory-integration-"));
  const vault = join(root, "vault");
  const away = join(root, "vault-away");
  const dataDir = join(root, "data");
  mkdirSync(join(vault, "research"), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(vault, KNOWLEDGE_MARKER_FILE), '{"format":1,"layout":"pages-v1"}\n');
  let raw = vault;
  const persistence = { read: () => raw, write: (v) => { raw = v; } };
  let memory;
  const hooks = { beforeRead: null };
  const location = new KnowledgeLocation({
    ...locationOptions,
    owlRoot: root,
    dataDir,
    persistence,
    onAvailable: () => memory?.onStorageAvailable(),
    onUnavailable: () => memory?.onStorageUnavailable(),
    onSwitched: () => { void memory?.onStorageSwitched(); },
  });
  memory = new MemoryService({
    dataDir,
    storage: {
      isAvailable: () => location.isAvailable(),
      activeDir: () => location.activeDir(),
      withRead: async (op) => { await hooks.beforeRead?.(); return location.withRead(op); },
      waitUntilAvailable: () => location.waitUntilAvailable(),
      status: () => {
        const s = location.status();
        return { available: s.state !== "unavailable", dir: s.path, since: s.state === "unavailable" ? s.checked_at : null };
      },
    },
    indexOptions: { notifyDebounceMs: 20 },
  });
  const kb = new KnowledgeBase(root, {
    rootDir: () => location.activeDir(),
    requireRoot: () => location.hasEverBeenAvailable(),
    searcher: (q, tags) => memory.searchKnowledgeCompat(q, tags),
  });
  const note = (rel, title, body, dir = vault) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), clippingText(title, body));
  };
  const titles = async (query) => (await memory.search({ query, include_raw: true })).items.map((i) => i.title);
  const waitTitles = async (query, pred, ms = 5000) => {
    const end = Date.now() + ms;
    let last = [];
    while (Date.now() < end) {
      last = await titles(query).catch(() => []);
      if (pred(last)) return last;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.fail(`timed out waiting for index (${query}); last=${JSON.stringify(last)}`);
  };
  const stop = async () => {
    await location.stop().catch(() => undefined);
    await memory.stop().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  };
  return { vault, away, location, memory, hooks, kb, note, titles, waitTitles, stop };
}

async function started(locationOptions) {
  const t = setup(locationOptions);
  try {
    await t.location.initialize();
    await t.memory.start();
  } catch (error) {
    await t.stop();
    throw error;
  }
  return t;
}

test("direct vault add, modify and delete are reflected within 5s", async () => {
  const t = await started();
  try {
    t.note("research/direct.md", "Direct note", "axolotl-first-body");
    await t.waitTitles("axolotl-first-body", (r) => r.includes("Direct note"));
    t.note("research/direct.md", "Direct note", "platypus-second-body");
    await t.waitTitles("platypus-second-body", (r) => r.includes("Direct note"));
    await t.waitTitles("axolotl-first-body", (r) => r.length === 0);
    unlinkSync(join(t.vault, "research/direct.md"));
    await t.waitTitles("platypus-second-body", (r) => r.length === 0);
  } finally { await t.stop(); }
});
