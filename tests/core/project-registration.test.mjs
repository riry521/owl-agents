import assert from "node:assert/strict";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import {
  initializeExistingProjectFolder,
  inspectProjectFolder } from "../../apps/server/dist/project-registration.js";
import { git } from "../helpers/git.mjs";
import { tempDir } from "../helpers/temp.mjs";

test("existing repositories get their base branch detected without modifying their checkout", async (t) => {
  const parent = await tempDir(t, "owl-project-existing-git-");
  const project = join(parent, "repo");
  await mkdir(project);
  git(project, "init", "--initial-branch=develop");
  await writeFile(join(project, "README.md"), "hello\n");
  git(project, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "add", "README.md");
  git(project, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "initial");
  await writeFile(join(project, "draft.txt"), "keep this uncommitted\n");

  const inspection = await inspectProjectFolder(project);
  assert.equal(inspection.kind, "git_ready");
  assert.equal(inspection.canonical_path, await realpath(project));
  assert.equal(inspection.base_branch, "develop");
  assert.equal(inspection.has_uncommitted_changes, true);
  assert.equal(inspection.uncommitted_file_count, 1);
  assert.equal(git(project, "status", "--short").includes("draft.txt"), true);
});

test("initializing an existing folder creates a local snapshot and excludes common secrets", async (t) => {
  const parent = await tempDir(t, "owl-project-no-git-");
  const project = join(parent, "repo");
  await mkdir(join(project, "src"), { recursive: true });
  await mkdir(join(project, "node_modules", "sample"), { recursive: true });
  await writeFile(join(project, "src", "index.ts"), "export const answer = 42;\n");
  await writeFile(join(project, ".env"), "SECRET=value\n");
  await writeFile(join(project, "node_modules", "sample", "index.js"), "ignored\n");

  const before = await inspectProjectFolder(project);
  assert.equal(before.kind, "not_git");
  assert.deepEqual(before.initial_files, ["src/index.ts"]);
  assert.ok(before.excluded_files.some((path) => path.startsWith(".env")));

  const setup = await initializeExistingProjectFolder(project);
  assert.equal(setup.base_branch, "main");
  assert.equal(git(project, "branch", "--show-current"), "main");
  assert.deepEqual(git(project, "ls-files").split("\n"), ["src/index.ts"]);
  assert.equal(await readFile(join(project, "src", "index.ts"), "utf8"), "export const answer = 42;\n");
  assert.equal((await inspectProjectFolder(project)).kind, "git_ready");

  const worktree = join(parent, "worktree");
  git(project, "worktree", "add", "-b", "owl/test", worktree, "main");
  assert.equal(await readFile(join(worktree, "src", "index.ts"), "utf8"), "export const answer = 42;\n");
});

