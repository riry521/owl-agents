import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import {  mkdir,  writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { cloneBaseline, cloneCheck, cloneUses, gitlinkPathsSince,  usedCloneCheck,  } from "../../packages/core/dist/clone-check.js";
import { createTestCore } from "../helpers/core.mjs";
import { tempDir } from "../helpers/temp.mjs";

// Git children get a temp HOME and no global or system config, so the user's settings never apply.
const gitHome = mkdtempSync(join(tmpdir(), "owl-clone-git-home-"));
process.on("exit", () => rmSync(gitHome, { recursive: true, force: true }));

const git = (cwd, ...args) => {
  const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", env: { ...process.env, HOME: gitHome, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};

async function worktree(t) {
  const root = await tempDir(t, "owl-clone-check-");
  git(root, "init", "-q");
  await writeFile(join(root, "a.txt"), "a\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  return { root, base: git(root, "rev-parse", "HEAD") };
}

const clone = async (root, path) => {
  await mkdir(join(root, path), { recursive: true });
  git(join(root, path), "init", "-q");
};

test("a clone in an untracked folder fails with its relative path and the fix", async (t) => {
  const { root } = await worktree(t);
  await clone(root, "tools/foo");
  const check = await cloneCheck(root, []);
  assert.equal(check.passed, false);
  assert.match(check.detail, /tools\/foo/u);
  assert.match(check.detail, /outside the project/u);
});

test("a committed gitlink fails even when no clone is on disk", async (t) => {
  const { root, base } = await worktree(t);
  git(root, "update-index", "--add", "--cacheinfo", `160000,${base},sub/mod`);
  git(root, "commit", "-q", "-m", "gitlink");
  const links = await gitlinkPathsSince(root, base);
  assert.deepEqual(links, ["sub/mod"]);
  assert.match((await cloneCheck(root, links)).detail, /sub\/mod/u);
});

// A temp home and a temp data folder hold the clone folder; the real ~/tools is never touched.
async function cloneFolder(t) {
  const base = await tempDir(t, "owl-clone-root-");
  const home = join(base, "home");
  const dataDir = join(base, "data");
  const root = join(home, "tools");
  const used = join(root, "used");
  const other = join(root, "other");
  for (const dir of [used, other]) {
    await mkdir(dir, { recursive: true });
    git(dir, "init", "-q");
    await writeFile(join(dir, "f.txt"), "x\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "base");
  }
  return { base, home, dataDir, root, used, other };
}

const usesOf = (root, clone) => Promise.all(cloneUses(root, "Read", { file_path: join(clone, "f.txt") }, "/", dirname(root)).map(async (use) => ({ ...use, baseline: await cloneBaseline(use) })));

for (const [name, change] of [
  ["an edited file", (dir) => writeFile(join(dir, "f.txt"), "edited\n")],
]) {
  test(`a used clone with ${name} fails with its path and the fix`, async (t) => {
    const { root, used } = await cloneFolder(t);
    const uses = await usesOf(root, used);
    assert.deepEqual(uses, [{ path: used, exists: true, baseline: "" }]);
    await change(used);
    const check = await usedCloneCheck(root, uses);
    assert.equal(check.passed, false);
    assert.equal(check.error_key, "clone_modified");
    assert.ok(check.detail.includes(used));
    assert.match(check.detail, /Revert/u);
  });
}

test("an untouched used clone passes, and a changed clone the Task did not use is ignored", async (t) => {
  const { root, used, other } = await cloneFolder(t);
  await writeFile(join(other, "f.txt"), "someone else\n");
  assert.equal(await usedCloneCheck(root, await usesOf(root, used)), null);
  assert.equal(await usedCloneCheck(root, []), null);
});

// Core on the temp home and data folder with a running Task T1; `record` passes a tool call through Core's guard as T1's.
async function taskCore(t, { base, home, dataDir }) {
  const gitConfig = join(base, "gitconfig");
  await writeFile(gitConfig, "");
  const saved = { global: process.env.GIT_CONFIG_GLOBAL, system: process.env.GIT_CONFIG_NOSYSTEM };
  process.env.GIT_CONFIG_GLOBAL = gitConfig;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  t.after(() => {
    for (const [key, value] of [["GIT_CONFIG_GLOBAL", saved.global], ["GIT_CONFIG_NOSYSTEM", saved.system]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const { core, db } = await createTestCore(t, { homeDir: home, dataDir });
  const now = new Date().toISOString();
  await db.createWriteLane().transact((tx) => {
    tx.run("INSERT INTO owners (id, display_name, created_at, updated_at) VALUES ('owner:default', 'Owner', ?, ?)", now, now);
    tx.run("INSERT INTO works (id, owner_id, project_id, title, summary, size, state, rules_json, related_work_ids_json, created_at, updated_at) VALUES ('W1', 'owner:default', NULL, 'w', '', 'normal', 'running', '[]', '[]', ?, ?)", now, now);
    tx.run("INSERT INTO tasks (id, work_id, title, type, status, priority, context, acceptance, created_at, updated_at) VALUES ('T1', 'W1', 't', 'code', 'running', 'normal', '', '', ?, ?)", now, now);
    tx.run("INSERT INTO agent_runs (id, work_id, task_id, role, provider, model, status, created_at, updated_at) VALUES ('run-1', 'W1', 'T1', 'worker', 'claude', 'm', 'running', ?, ?)", now, now);
  });
  const record = (command, cwd) => core.checkTestSetupTool({ agent_run_id: "run-1", tool_name: "Bash", tool_input: { command }, cwd });
  const uses = () => db.all("SELECT path, clone_exists, baseline FROM task_clone_uses WHERE task_id = 'T1' ORDER BY path").map((row) => ({ path: row.path, exists: row.clone_exists === 1, baseline: row.baseline }));
  return { core, record, uses };
}

test("Core records the clones a Task used in the DB, and verification reads them back", async (t) => {
  const folder = await cloneFolder(t);
  const { root, used, other } = folder;
  const { core, record, uses } = await taskCore(t, folder);
  assert.equal(await core.cloneRoot(), root);
  await record("cat ~/tools/used/f.txt", folder.base);
  assert.deepEqual(uses(), [{ path: used, exists: true, baseline: "" }]);
  await writeFile(join(other, "f.txt"), "someone else\n");
  assert.equal(await usedCloneCheck(root, uses()), null);
  await writeFile(join(used, "new.txt"), "n\n");
  assert.ok((await usedCloneCheck(root, uses())).detail.includes(used));
});
