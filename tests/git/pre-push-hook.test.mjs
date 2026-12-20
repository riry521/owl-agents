import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, chmod, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { repoRoot } from "../helpers/paths.mjs";
import { tempDir } from "../helpers/temp.mjs";


const sourceHooks = join(repoRoot, "scripts", "git-hooks");
const exampleWord = "PRIVATE_WORD_EXAMPLE";

function run(command, args, options = {}) {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...options.env };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS"]) delete env[key];
  return spawnSync(command, args, {
    cwd: options.cwd,
    env,
    encoding: "utf8",
    input: options.input,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

const git = (cwd, ...args) => { // helpers-exempt: hermetic git (no global config, GIT_* cleared) for hook tests
  const result = run("git", ["-C", cwd, ...args], { cwd });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return result.stdout.trim();
};

async function fixture(t) {
  const parent = await tempDir(t, "owl-pre-push-");

  const owl = join(parent, "owl");
  const hookDir = join(owl, "scripts", "git-hooks");
  await mkdir(hookDir, { recursive: true });
  for (const file of ["pre-push", "install.sh"]) {
    const source = join(sourceHooks, file);
    try {
      await access(source);
      await copyFile(source, join(hookDir, file));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  try {
    await chmod(join(hookDir, "pre-push"), 0o755);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  const repo = join(parent, "repo");
  const remote = join(parent, "remote.git");
  await mkdir(repo, { recursive: true });
  git(parent, "init", "--bare", remote);
  git(repo, "init", "--initial-branch=main");
  git(repo, "config", "user.name", "Test User");
  git(repo, "config", "user.email", "test@example.invalid");
  await writeFile(join(repo, "README.md"), "base\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "-m", "initial");
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-u", "origin", "main");

  return {
    parent,
    owl,
    repo,
    remote,
    baseSha: git(repo, "rev-parse", "HEAD"),
    installPath: join(hookDir, "install.sh"),
    guardPath: join(hookDir, "pre-push"),
  };
}

function install(f, ...args) {
  return run("sh", [f.installPath, ...args, f.repo], { cwd: f.parent });
}

async function writeWordList(f, contents = `${exampleWord}\n`) {
  const path = join(f.parent, "private-words.txt");
  await writeFile(path, contents);
  return path;
}

async function addCommit(f, path, contents, message = "change") {
  const fullPath = join(f.repo, path);
  await mkdir(dirname(fullPath), { recursive: true });
  await writeFile(fullPath, contents);
  git(f.repo, "add", "--", path);
  git(f.repo, "commit", "-m", message);
  return git(f.repo, "rev-parse", "HEAD");
}

function envWithList(path) {
  return { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", OWL_PRIVATE_WORDS_FILE: path };
}

function assertBlocked(result, location) {
  assert.equal(result.status, 1, result.stderr || result.error?.message);
  assert.match(result.stderr, /owl-pre-push: blocked:/);
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, new RegExp(exampleWord, "i"));
  if (location) assert.match(result.stderr, location);
}

test("a push with a matching added line is blocked without exposing the word, while a clean new branch passes", async (t) => {
  const f = await fixture(t);
  const list = await writeWordList(f, `# private entries\n  ${exampleWord}  \r\n`);
  const installed = install(f);
  assert.equal(installed.status, 0, installed.stderr);

  await addCommit(f, "src/note.txt", `contains ${exampleWord.toLowerCase()}\n`, "private change");
  const blocked = run("git", ["-C", f.repo, "push", "origin", "main"], { cwd: f.repo, env: envWithList(list) });
  assertBlocked(blocked, /private word #2 \(list line 2\) in added line at [a-f0-9]+ src\/note\.txt:1/);

  git(f.repo, "checkout", "-b", "safe", f.baseSha);
  await addCommit(f, "src/safe.txt", "ordinary text\n");
  const passed = run("git", ["-C", f.repo, "push", "origin", "safe"], { cwd: f.repo, env: envWithList(list) });
  assert.equal(passed.status, 0, passed.stderr || passed.error?.message);
});

test("an explicitly configured but unreadable word list fails closed", async (t) => {
  const f = await fixture(t);
  assert.equal(install(f).status, 0);
  await addCommit(f, "clean.txt", "ordinary text\n");
  const missing = join(f.parent, "missing-list.txt");
  const pushed = run("git", ["-C", f.repo, "push", "origin", "main"], { cwd: f.repo, env: envWithList(missing) });
  assert.equal(pushed.status, 1, pushed.stderr);
  assert.match(pushed.stderr, /owl-pre-push: blocked: OWL_PRIVATE_WORDS_FILE is set but the file cannot be read/);
  assert.doesNotMatch(pushed.stderr, /missing-list/);
});

test("a new branch push checks each commit, including a word removed by a later commit", async (t) => {
  const f = await fixture(t);
  const list = await writeWordList(f);
  assert.equal(install(f).status, 0);
  git(f.repo, "checkout", "-b", "new-branch", f.baseSha);
  await addCommit(f, "history.txt", `${exampleWord}\n`, "introduce text");
  await writeFile(join(f.repo, "history.txt"), "removed later\n");
  git(f.repo, "add", "history.txt");
  git(f.repo, "commit", "-m", "remove text");

  const blocked = run("git", ["-C", f.repo, "push", "origin", "new-branch"], { cwd: f.repo, env: envWithList(list) });
  assertBlocked(blocked, /in added line at [a-f0-9]+ history\.txt:1/);
});

test("an update checks only commits beyond the remote tip and fails closed when a pushed sha cannot be inspected", async (t) => {
  const f = await fixture(t);
  const list = await writeWordList(f);
  await addCommit(f, "already-published.txt", `${exampleWord}\n`, "published before guard");
  git(f.repo, "push", "origin", "main");
  assert.equal(install(f).status, 0);

  await addCommit(f, "new-clean.txt", "ordinary text\n");
  const update = run("git", ["-C", f.repo, "push", "origin", "main"], { cwd: f.repo, env: envWithList(list) });
  assert.equal(update.status, 0, update.stderr || update.error?.message);

  const badSha = "f".repeat(f.baseSha.length);
  const zeros = "0".repeat(f.baseSha.length);
  const badRef = `refs/heads/bad ${badSha} refs/heads/main ${zeros}\n`;
  const rejected = run("sh", [f.guardPath, "origin", f.remote], { cwd: f.repo, env: envWithList(list), input: badRef });
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.match(rejected.stderr, /owl-pre-push: blocked: could not inspect pushed ref #1/);
  assert.doesNotMatch(rejected.stderr, new RegExp(exampleWord, "i"));
});

test("new file paths and commit messages are checked, and ordinary branch deletion passes", async (t) => {
  const f = await fixture(t);
  const list = await writeWordList(f);
  assert.equal(install(f).status, 0);

  git(f.repo, "checkout", "-b", "path-check", f.baseSha);
  await addCommit(f, `src/${exampleWord}.txt`, "ordinary text\n");
  const pathBlocked = run("git", ["-C", f.repo, "push", "origin", "path-check"], { cwd: f.repo, env: envWithList(list) });
  assertBlocked(pathBlocked, /in file path at [a-f0-9]+ \(path hidden\)/);

  git(f.repo, "checkout", "-b", "message-check", f.baseSha);
  await addCommit(f, "message.txt", "ordinary text\n", `message contains ${exampleWord}`);
  const messageBlocked = run("git", ["-C", f.repo, "push", "origin", "message-check"], { cwd: f.repo, env: envWithList(list) });
  assertBlocked(messageBlocked, /in commit message at [a-f0-9]+ message line 1/);

  git(f.repo, "checkout", "-b", "disposable", f.baseSha);
  await addCommit(f, "disposable.txt", "ordinary text\n");
  const added = run("git", ["-C", f.repo, "push", "-u", "origin", "disposable"], { cwd: f.repo, env: envWithList(list) });
  assert.equal(added.status, 0, added.stderr || added.error?.message);
  const deleted = run("git", ["-C", f.repo, "push", "origin", "--delete", "disposable"], { cwd: f.repo, env: envWithList(list) });
  assert.equal(deleted.status, 0, deleted.stderr || deleted.error?.message);
  assert.throws(() => git(f.remote, "show-ref", "--verify", "refs/heads/disposable"));
});

test("a private word in a pushed ref is blocked even when the ref is being deleted", async (t) => {
  const f = await fixture(t);
  const list = await writeWordList(f);
  const zeros = "0".repeat(f.baseSha.length);
  const input = `refs/heads/old ${zeros} refs/heads/${exampleWord} ${f.baseSha}\n`;
  const result = run("sh", [f.guardPath, "origin", f.remote], { cwd: f.repo, env: envWithList(list), input });
  assertBlocked(result, /in remote ref at pushed ref #1/);
});

test("a match inside an already published file whose path holds the word hides that path", async (t) => {
  const f = await fixture(t);
  const list = await writeWordList(f);
  const path = `notes/${exampleWord}\twith-tab.txt`;
  await addCommit(f, path, "safe baseline\n");
  git(f.repo, "push", "origin", "main");
  assert.equal(install(f).status, 0);
  await addCommit(f, path, `safe baseline\ncontains ${exampleWord}\n`);
  const blocked = run("git", ["-C", f.repo, "push", "origin", "main"], { cwd: f.repo, env: envWithList(list) });
  assertBlocked(blocked, /in added line at [a-f0-9]+ \(path hidden\):2/);
});

test("the installer refuses to replace someone else's pre-push hook", async (t) => {
  const f = await fixture(t);
  const hook = join(f.repo, ".git", "hooks", "pre-push");
  await mkdir(dirname(hook), { recursive: true });
  await writeFile(hook, "#!/bin/sh\nexit 3\n");
  assert.equal(install(f).status, 3);
  assert.equal(await readFile(hook, "utf8"), "#!/bin/sh\nexit 3\n");
});
