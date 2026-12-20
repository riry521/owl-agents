import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { GitWorktreeGateway } from "../../packages/core/dist/git-gateway.js";

import { tempDir } from "../helpers/temp.mjs";

// helpers-exempt: these tests verify git isolation, so git must run without the helper's fixed identity
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim(); // helpers-exempt: no fixed identity

/** Run `body` with the user's git config replaced by the given global config text. */
async function withGlobalConfig(t, configText, body) {
  const home = await tempDir(t, "owl-isolation-home-");
  await writeFile(join(home, ".gitconfig"), configText);
  const saved = { HOME: process.env.HOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };
  process.env.HOME = home;
  process.env.GIT_CONFIG_GLOBAL = join(home, ".gitconfig");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  try {
    await body(home);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function fixture(t, { tracked = {}, attributes = null, localConfig = [] } = {}) {
  const parent = await tempDir(t, "owl-isolation-");
  const project = join(parent, "repo");
  await mkdir(project, { recursive: true });
  git(project, "init", "--initial-branch=main");
  await writeFile(join(project, "README.md"), "base\n");
  for (const [path, contents] of Object.entries(tracked)) {
    await mkdir(join(project, path, ".."), { recursive: true });
    await writeFile(join(project, path), contents);
  }
  if (attributes !== null) await writeFile(join(project, ".gitattributes"), attributes);
  for (const [key, value] of localConfig) git(project, "config", key, value);
  git(project, "add", "--all", "--force");
  git(project, "-c", "commit.gpgsign=false", "-c", "user.name=Setup", "-c", "user.email=setup@example.invalid", "commit", "-m", "initial");
  const db = {
    get(sql) {
      if (sql.includes("SELECT project_id FROM works")) return { project_id: "project-1" };
      if (sql.includes("SELECT state, state_version FROM works")) return { state: "running", state_version: 1, title: null };
      if (sql.includes("SELECT title FROM works")) return { title: "Landed Work" };
      if (sql.includes("FROM projects")) {
        return { canonical_path: project, base_branch: "main", allowed_roots_json: JSON.stringify([parent]), verification_plan_json: "[]" };
      }
      return undefined;
    },
  };
  return { parent, project, gateway: new GitWorktreeGateway(db, join(parent, "owl")) };
}

async function integrate(gateway, files, workId = "W") {
  const task = await gateway.prepareWorktree({ work_id: workId, task_id: "T1" });
  assert.equal(task.ok, true, task.message);
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(join(task.worktree_path, path, ".."), { recursive: true });
    await writeFile(join(task.worktree_path, path), contents);
  }
  return { task, result: await gateway.integrateTask({ work_id: workId, task_id: "T1", worktree_path: task.worktree_path }) };
}

const author = (cwd, ref) => git(cwd, "log", "-1", "--format=%an <%ae>|%cn <%ce>", ref);

test("repository hooks and the user's global git config do not affect Owl's git operations", async (t) => {
  await withGlobalConfig(
    t,
    "[commit]\n\tgpgsign = true\n[core]\n\thooksPath = /nonexistent/hooks\n\texcludesFile = /nonexistent/excludes\n[gpg]\n\tprogram = /nonexistent/gpg\n",
    async () => {
      const { project, gateway } = await fixture(t);
      const marker = join(project, "post-commit-ran");
      for (const name of ["post-commit", "pre-commit", "post-merge"]) {
        const hook = join(project, ".git", "hooks", name);
        await writeFile(hook, `#!/bin/sh\ntouch '${marker}-${name}'\n`);
        await chmod(hook, 0o755);
      }
      const { result } = await integrate(gateway, { "feature.txt": "feature\n" });
      assert.equal(result.merged, true, result.message);
      const landed = await gateway.mergeWorkIntoBase({ work_id: "W" });
      assert.equal(landed.kind, "merged", landed.message);
      for (const name of ["post-commit", "pre-commit", "post-merge"]) await assert.rejects(access(`${marker}-${name}`));
      assert.equal(author(project, "main"), "Owl Agent <owl-agent@localhost>|Owl Agent <owl-agent@localhost>");
    },
  );
});
