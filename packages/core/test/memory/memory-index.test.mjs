import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { MemoryIndex } from "../../dist/memory/memory-index.js";
import { MemorySearch } from "../../dist/memory/memory-search.js";

function setup(extra = {}) {
  const root = mkdtempSync(join(tmpdir(), "owl-memory-test-"));
  const vault = join(root, "vault");
  const dataDir = join(root, "data");
  mkdirSync(vault, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const state = { available: true, dir: vault };
  const storage = {
    isAvailable: () => state.available,
    activeDir: () => {
      if (!state.available) throw Object.assign(new Error("unavailable"), { code: "knowledge_storage_unavailable" });
      return state.dir;
    },
    withRead: async (op) => {
      if (!state.available) throw Object.assign(new Error("unavailable"), { code: "knowledge_storage_unavailable" });
      return op();
    },
    status: () => ({ available: state.available, dir: state.available ? state.dir : null, since: null }),
  };
  const write = (rel, text) => {
    mkdirSync(dirname(join(vault, rel)), { recursive: true });
    writeFileSync(join(vault, rel), text);
  };
  const note = (rel, title, body, tags = []) =>
    write(rel, `---\ntitle: ${title}\ntags: [${tags.join(", ")}]\n---\n${body}\n`);
  const make = (opts = {}) => new MemoryIndex({ dataDir, storage, watch: false, notifyDebounceMs: 20, ...extra, ...opts });
  const search = (index) => new MemorySearch({ index, embedder: { enabled: false } });
  const cleanup = () => rmSync(root, { recursive: true, force: true });
  return { root, vault, dataDir, state, storage, write, note, make, search, cleanup };
}

const titles = async (s, query, extra = {}) => (await s.search({ query, include_raw: true, ...extra })).hits.map((h) => h.row.title);

test("trigram search finds mid-word substrings", async (tc) => {
  const t = setup();
  try {
    t.note("global/a.md", "Deployment pipeline", "continuous integration setup");
    t.note("global/b.md", "Cooking", "pasta recipe");
    const index = t.make();
    await index.start();
    tc.after(() => index.stop());
    await index.rebuild("manual");
    assert.deepEqual(await titles(t.search(index), "ployme"), ["Deployment pipeline"]);
    await index.stop();
  } finally { t.cleanup(); }
});
