import { clip } from "../helpers/seed-knowledge.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { KnowledgeBase, KnowledgeLocation } from "../../packages/core/dist/index.js";
import { createTestCore } from "../helpers/core.mjs";
import { createTestDatabase } from "../helpers/db.mjs";
import { tempDir } from "../helpers/temp.mjs";

const agentRunner = {
  runManagerPlan: async () => ({ outcome: "failed", message: "unused" }),
  runWorker: async () => ({ outcome: "failed" }),
  runReviewer: async () => ({ outcome: "failed" }),
  runAdvisor: async () => ({ reply: "" }),
};

/** A Core whose knowledge lives in `<base>/<name>` (not called "knowledge"); `stored` mimics app-settings.json. */
async function setup(t, { name = "owl-kb", marker = true, coreOptions = {} } = {}) {
  const base = await tempDir(t, "owl-kb-location-");
  const owlRoot = join(base, "root");
  const dataDir = join(base, "root", "data");
  const dir = join(base, name);
  await mkdir(dir, { recursive: true });
  if (marker) await writeFile(join(dir, ".owl-knowledge"), "{}");
  const db = createTestDatabase(base);
  const stored = { value: dir };
  const knowledgeStorage = { read: () => stored.value, write: (value) => { stored.value = value; } };
  const { core } = await createTestCore(t, { db, agentRunner, version: "kb-test", owlRoot, dataDir, knowledgeStorage, ...coreOptions });
  t.after(() => db.close());
  return { base, owlRoot, dataDir, dir, db, core, stored, knowledgeStorage };
}

async function listFiles(dir, rel = "") {
  const out = [];
  for (const entry of await readdir(join(dir, rel), { withFileTypes: true })) {
    const childRel = rel ? join(rel, entry.name) : entry.name;
    if (entry.isDirectory()) out.push(...await listFiles(dir, childRel));
    else out.push(childRel);
  }
  return out.sort();
}

test("move switches Core and every KnowledgeBase on the same provider without a restart", async (t) => {
  const { base, dir, core, stored } = await setup(t);
  await core.start();
  await core.knowledge.create({ folder: "global", filename: "a.md", tags: ["x"], ...clip("alpha") });
  await core.knowledge.create({ folder: "projects", filename: "b.md", tags: [], ...clip("beta") });
  const before = await readFile(join(dir, "global", "a.md"));
  await utimes(join(dir, "global", "a.md"), 1_700_000_000, 1_700_000_000);
  const mtime = (await stat(join(dir, "global", "a.md"))).mtimeMs;
  const other = new KnowledgeBase(base, { rootDir: () => core.activeKnowledgeDir() });
  const target = join(base, "moved-kb");

  const result = await core.moveKnowledgeStorage({ path: target });

  assert.equal(stored.value, target);
  assert.equal(core.activeKnowledgeDir(), target);
  assert.equal(result.status.state, "available");
  assert.deepEqual(result.warnings, []);
  assert.equal((await stat(join(target, ".owl-knowledge"))).isFile(), true);
  assert.deepEqual(await readFile(join(target, "global", "a.md")), before);
  assert.equal((await stat(join(target, "global", "a.md"))).mtimeMs, mtime);
  await assert.rejects(stat(dir), /ENOENT/u, "the emptied source is removed");
  assert.equal((await other.list()).length, 2);
  assert.equal((await core.knowledge.list()).length, 2);
  await core.rememberExplicit("after the move");
  assert.ok((await listFiles(target)).some((file) => file.startsWith("common/")));
  assert.equal(core.getKnowledgeStorage().last_move.to, target);
});

test("move rejects unusable targets and leaves the source untouched", async (t) => {
  const { base, dir, owlRoot, dataDir, core } = await setup(t);
  await core.start();
  await core.knowledge.create({ folder: "global", filename: "a.md", tags: [], ...clip("alpha") });
  await mkdir(dataDir, { recursive: true });
  const nonEmpty = join(base, "full");
  await mkdir(nonEmpty);
  await writeFile(join(nonEmpty, "x.txt"), "x");
  const aFile = join(base, "file.txt");
  await writeFile(aFile, "x");
  const cases = [
    [nonEmpty, "not_empty"],
    [aFile, "not_directory"],
    [dir, "same_as_current"],
    [join(dir, "inside"), "nested"],
    [base, "nested"],
    [owlRoot, "reserved"],
    [join(dataDir, "kb"), "reserved"],
    [join(base, "missing-parent", "deeper"), null],
  ];
  for (const [path, reason] of cases) {
    if (reason === null) continue;
    await assert.rejects(core.moveKnowledgeStorage({ path }), (error) => error.code === "knowledge_target_invalid" && error.details.reason === reason, `${path} -> ${reason}`);
  }
  await assert.rejects(core.moveKnowledgeStorage({ path: "relative/path" }), (error) => error.code === "validation_error");
  await assert.rejects(core.moveKnowledgeStorage({ path: join(base, "x"), mode: "relink" }), (error) => error.details.reason === "relink_requires_unavailable");
  assert.equal(core.activeKnowledgeDir(), dir);
  assert.equal((await core.knowledge.list()).length, 1);
});

test("a copy failure mid-move keeps the source and setting and removes the partial copy", async (t) => {
  const base = await tempDir(t, "owl-kb-fail-");
  const source = join(base, "src");
  const target = join(base, "dst");
  await mkdir(join(source, "global"), { recursive: true });
  await writeFile(join(source, ".owl-knowledge"), "{}");
  for (const name of ["a", "b", "c"]) await writeFile(join(source, "global", `${name}.md`), name);
  const stored = { value: source };
  let copies = 0;
  const fs = await import("node:fs/promises");
  const location = new KnowledgeLocation({
    owlRoot: join(base, "root"), dataDir: join(base, "data"),
    persistence: { read: () => stored.value, write: (v) => { stored.value = v; } },
    fs: { ...fs, copyFile: async (...args) => { copies += 1; if (copies === 3) throw new Error("disk full"); return copyFile(...args); } },
  });
  await location.initialize();
  t.after(() => location.stop());

  await assert.rejects(location.move({ path: target, mode: "move" }), (error) =>
    error.code === "knowledge_move_failed" && error.details.stage === "copying" && error.details.source_intact === true && error.details.target_cleaned === true);

  assert.equal(stored.value, source);
  assert.equal(location.status().state, "available");
  assert.equal(location.activeDir(), source);
  assert.deepEqual(await listFiles(source), [".owl-knowledge", "global/a.md", "global/b.md", "global/c.md"]);
  await assert.rejects(stat(target), /ENOENT/u, "the created target is removed again");
});

test("a move never uses rename between source and target (EXDEV-safe) and a checksum mismatch aborts it", async (t) => {
  const base = await tempDir(t, "owl-kb-exdev-");
  const source = join(base, "src");
  await mkdir(join(source, "notes"), { recursive: true });
  await writeFile(join(source, ".owl-knowledge"), "{}");
  await writeFile(join(source, "notes", "n.md"), "note");
  const stored = { value: source };
  const fs = await import("node:fs/promises");
  const calls = [];
  const location = new KnowledgeLocation({
    owlRoot: join(base, "root"), dataDir: join(base, "data"),
    persistence: { read: () => stored.value, write: (v) => { stored.value = v; } },
    fs: { ...fs, rename: async () => { calls.push("rename"); const error = new Error("cross-device"); error.code = "EXDEV"; throw error; } },
  });
  await location.initialize();
  t.after(() => location.stop());
  const target = join(base, "dst");
  const result = await location.move({ path: target, mode: "move" });
  assert.deepEqual(calls, []);
  assert.equal(result.moved.files, 1);
  assert.equal(await readFile(join(target, "notes", "n.md"), "utf8"), "note");

  // Corrupt the copy after it was written: verification must reject it.
  const back = join(base, "back");
  const corrupting = new KnowledgeLocation({
    owlRoot: join(base, "root"), dataDir: join(base, "data"),
    persistence: { read: () => stored.value, write: (v) => { stored.value = v; } },
    fs: { ...fs, utimes: async (path, ...rest) => { await fs.writeFile(path, "XXXX"); return fs.utimes(path, ...rest); } },
  });
  await corrupting.initialize();
  t.after(() => corrupting.stop());
  await assert.rejects(corrupting.move({ path: back, mode: "move" }), (error) => error.details.stage === "verifying");
  assert.equal(stored.value, target);
  assert.equal(await readFile(join(target, "notes", "n.md"), "utf8"), "note");
});

test("an interrupted move is reported on start and a finished-but-not-cleaned one is cleaned up", async (t) => {
  const base = await tempDir(t, "owl-kb-journal-");
  const dataDir = join(base, "data");
  await mkdir(dataDir);
  const source = join(base, "src");
  const target = join(base, "dst");
  await mkdir(source);
  await mkdir(target);
  await writeFile(join(source, "old.md"), "old");
  await writeFile(join(target, ".owl-knowledge"), "{}");
  await writeFile(join(target, "old.md"), "old");
  const journal = (stage) => JSON.stringify({ move_id: "m", source, target, mode: "move", created_target: false, stage, started_at: "2026-01-01T00:00:00.000Z" });

  await writeFile(join(dataDir, "knowledge-move.json"), journal("copying"));
  const untouched = new KnowledgeLocation({ owlRoot: join(base, "root"), dataDir, persistence: { read: () => source, write() {} } });
  const status = await untouched.initialize();
  await untouched.stop();
  assert.equal(status.interrupted_move.stage, "copying");
  assert.equal(untouched.path, source);
  assert.equal((await stat(target)).isDirectory(), true);
  await assert.rejects(stat(join(dataDir, "knowledge-move.json")), /ENOENT/u);

  await mkdir(source, { recursive: true }).catch(() => undefined);
  await writeFile(join(source, "old.md"), "old");
  await writeFile(join(dataDir, "knowledge-move.json"), journal("cleaning_up"));
  const switched = new KnowledgeLocation({ owlRoot: join(base, "root"), dataDir, persistence: { read: () => target, write() {} } });
  await switched.initialize();
  await switched.stop();
  await assert.rejects(stat(source), /ENOENT/u, "the old copy was cleaned up");
  assert.equal(await readFile(join(target, "old.md"), "utf8"), "old");
  await assert.rejects(stat(join(dataDir, "knowledge-move.json")), /ENOENT/u);
});

/** A KnowledgeLocation without a Core in a fresh directory; `current` is what the settings point at. */
async function bareLocation(t, { current = "store", write = () => {} } = {}) {
  const base = await tempDir(t, "owl-kb-recovery-");
  const source = join(base, current);
  const location = new KnowledgeLocation({
    owlRoot: join(base, "root"), dataDir: join(base, "data"),
    persistence: { read: () => source, write },
  });
  t.after(() => location.stop());
  return { base, source, location };
}

const unavailable = (reason) => (error) => error.code === "knowledge_storage_unavailable" && error.details.reason === reason;

test("a write lease refuses a vanished storage or a removed marker without recreating or writing it", async (t) => {
  for (const reason of ["marker_missing", "missing"]) {
    const { base, source, location } = await bareLocation(t);
    await mkdir(source);
    await writeFile(join(source, ".owl-knowledge"), "{}");
    assert.equal((await location.initialize()).state, "available");
    if (reason === "missing") await rename(source, join(base, "detached"));
    else await unlink(join(source, ".owl-knowledge"));

    await assert.rejects(location.withWrite(async () => assert.fail("the writer ran on unusable storage")), unavailable(reason));
    assert.equal(location.status().reason, reason);
    if (reason === "missing") await assert.rejects(stat(source), { code: "ENOENT" });
  }
});

test("failed relink persistence preserves the target's existing marker and data", async (t) => {
  const { base, location } = await bareLocation(t, { current: "missing-source", write: () => { throw new Error("settings write failed"); } });
  const target = join(base, "existing-target");
  const marker = JSON.stringify({ format: 1, retained: true });
  await mkdir(target);
  await writeFile(join(target, ".owl-knowledge"), marker);
  await writeFile(join(target, "kept.md"), "target knowledge");
  assert.equal((await location.initialize()).state, "unavailable");

  await assert.rejects(location.move({ path: target, mode: "relink" }),
    (error) => error.code === "knowledge_move_failed" && error.details.stage === "switching");

  assert.equal(await readFile(join(target, ".owl-knowledge"), "utf8"), marker);
  assert.equal(await readFile(join(target, "kept.md"), "utf8"), "target knowledge");
});

test("cleaning-up recovery removes only verified manifest files and warns about late source files", async (t) => {
  const { base, source: target, location } = await bareLocation(t, { current: "new-store" });
  const source = join(base, "old-store");
  const copied = "copied before the switch";
  for (const dir of [source, target, join(base, "data")]) await mkdir(dir);
  await writeFile(join(source, "kept.md"), copied);
  await writeFile(join(source, "late.md"), "added after verification");
  await writeFile(join(target, ".owl-knowledge"), "{}");
  await writeFile(join(target, "kept.md"), copied);
  await writeFile(join(base, "data", "knowledge-move.json"), JSON.stringify({
    move_id: "move-1", source, target, mode: "move", created_target: false, stage: "cleaning_up", started_at: "2026-01-01T00:00:00.000Z",
    manifest: { dirs: [], files: [{ rel: "kept.md", size: Buffer.byteLength(copied), sha256: createHash("sha256").update(copied).digest("hex") }] },
  }));

  const status = await location.initialize();

  assert.equal(status.state, "available");
  assert.equal(await readFile(join(target, "kept.md"), "utf8"), copied);
  await assert.rejects(stat(join(source, "kept.md")), { code: "ENOENT" });
  assert.equal(await readFile(join(source, "late.md"), "utf8"), "added after verification");
  await assert.rejects(stat(join(target, "late.md")), { code: "ENOENT" });
  assert.equal(status.last_move.warnings[0].code, "source_cleanup_incomplete");
  assert.equal(status.last_move.warnings[0].remaining_files, 1);
});

test("Core knowledge reads hold the source through a move and writes wait for the destination", async (t) => {
  const { base, dir: source, core } = await setup(t);
  const target = join(base, "moved-storage");
  await core.start();
  await core.knowledge.create({ folder: "global", filename: "seed.md", tags: [], ...clip("before move") });

  // Hold one real read open so the move has something to wait for.
  const actualList = core.knowledge.list.bind(core.knowledge);
  let startRead;
  const readStarted = new Promise((resolve) => { startRead = resolve; });
  let releaseRead;
  const readGate = new Promise((resolve) => { releaseRead = resolve; });
  core.knowledge.list = async (...args) => {
    startRead();
    await readGate;
    return actualList(...args);
  };
  const reading = core.knowledge.list();
  await readStarted;
  let movementSettled = false;
  const movement = core.moveKnowledgeStorage({ path: target });
  movement.then(() => { movementSettled = true; }, () => { movementSettled = true; });
  for (let attempt = 0; attempt < 200 && !movementSettled && core.getKnowledgeStorage().move?.stage !== "switching"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  try {
    assert.equal(core.getKnowledgeStorage().move?.stage, "switching", "the move waits for the in-flight read before changing paths");
    let writeSettled = false;
    const writing = core.knowledge.create({ folder: "global", filename: "during-move.md", tags: [], ...clip("after move") })
      .then((entry) => { writeSettled = true; return entry; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(writeSettled, false, "a write waits while the storage is switching");

    releaseRead();
    const [readEntries, moveResult, created] = await Promise.all([reading, movement, writing]);
    assert.deepEqual(readEntries.map((entry) => entry.path), ["global/seed.md"]);
    assert.equal(moveResult.status.path, target);
    assert.match(await readFile(join(target, created.path), "utf8"), /after move/u);
    await assert.rejects(readdir(source), /ENOENT/u);
  } finally {
    releaseRead();
  }
});

