import assert from "node:assert/strict";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { parseClaudeMcpList } from "../../packages/core/dist/mcp-probe.js";
import {
  WorkspaceTooling,
  copyWorktreeIncludes,
  runCommand,
} from "../../packages/core/dist/workspace-tooling.js";
import { git } from "../helpers/git.mjs";
import { tempDir } from "../helpers/temp.mjs";

async function initRepo(dir) {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "--initial-branch=main");
  await writeFile(join(dir, "README.md"), "base\n");
  git(dir, "add", "README.md");
  git(dir, "commit", "-m", "initial");
}

/** A CommandRunner that records every call, dispatches to per-command handlers, and otherwise falls back to the real runCommand (so git plumbing still works against real temp repos). */
function fakeRun(handlers) {
  const calls = [];
  const run = async (command, args, options) => {
    calls.push({ command, args, options });
    const handler = handlers[command];
    if (handler) return handler(args, options);
    if (command === "git") return runCommand(command, args, options);
    return { exit_code: 0, stdout: "", stderr: "", timed_out: false };
  };
  return { run, calls };
}

const okProbe = async () => ({ status: "ok", detail: "" });

test("copyWorktreeIncludes: copies matching ignored files, skips the rest, never touches tracked files", async (t) => {
  const sourceRoot = await tempDir(t, "owl-wti-source-");
  await initRepo(sourceRoot);
  const worktree = await tempDir(t, "owl-wti-worktree-");

  await writeFile(join(sourceRoot, ".gitignore"), "copied.txt\npreexisting.txt\nlinked.txt\nnotlisted.txt\n");
  await writeFile(join(sourceRoot, ".worktreeinclude"), "copied.txt\npreexisting.txt\nlinked.txt\ntracked.txt\n");
  await writeFile(join(sourceRoot, "copied.txt"), "copied content\n");
  await writeFile(join(sourceRoot, "preexisting.txt"), "source content\n");
  await writeFile(join(sourceRoot, "notlisted.txt"), "not listed\n");
  await symlink("copied.txt", join(sourceRoot, "linked.txt"));
  await writeFile(join(sourceRoot, "tracked.txt"), "tracked\n");
  git(sourceRoot, "add", "tracked.txt");
  git(sourceRoot, "commit", "-m", "track a file also named in .worktreeinclude");

  await writeFile(join(worktree, "preexisting.txt"), "already there\n");

  const result = await copyWorktreeIncludes(sourceRoot, worktree);

  assert.deepEqual(result.copied, ["copied.txt"]);
  assert.equal(await readFile(join(worktree, "copied.txt"), "utf8"), "copied content\n");

  const reasons = Object.fromEntries(result.skipped.map((entry) => [entry.path, entry.reason]));
  assert.equal(reasons["preexisting.txt"], "destination already exists");
  assert.equal(await readFile(join(worktree, "preexisting.txt"), "utf8"), "already there\n", "the existing destination is not overwritten");
  assert.equal(reasons["linked.txt"], "source is a symlink");
  assert.equal("notlisted.txt" in reasons, false, "an ignored file not listed in .worktreeinclude is never a candidate");
  assert.equal("tracked.txt" in reasons, false, "a tracked file is never a candidate even if .worktreeinclude names it");
});

async function repoPair(t, prefix) {
  const sourceRoot = await tempDir(t, `owl-wt-${prefix}-source-`);
  await initRepo(sourceRoot);
  const worktree = await tempDir(t, `owl-wt-${prefix}-worktree-`);
  await initRepo(worktree);
  return { sourceRoot, worktree };
}

test("WorkspaceTooling.prepareNewWorktree: runs setup with the right cwd/env and marks the worktree fresh for refreshBeforeRun", async (t) => {
  const { sourceRoot, worktree } = await repoPair(t, "setup");
  const setupCalls = [];
  const refreshCalls = [];
  const { run } = fakeRun({
    "run-setup": (args, options) => { setupCalls.push({ args, options }); return { exit_code: 0, stdout: "", stderr: "", timed_out: false }; },
    "run-refresh": (args, options) => { refreshCalls.push({ args, options }); return { exit_code: 0, stdout: "", stderr: "", timed_out: false }; },
  });
  const tooling = new WorkspaceTooling({ run, probeStdio: okProbe, probeHttp: okProbe, env: () => ({ PATH: process.env.PATH }), harnesses: () => [], home: tmpdir() });

  const commands = { setup: ["run-setup", "--flag"], refresh: ["run-refresh"] };
  const outcome = await tooling.prepareNewWorktree({ projectKey: "setup-project", sourceRoot, worktree, commands });

  assert.equal(setupCalls.length, 1);
  assert.equal(setupCalls[0].args[0], "--flag");
  assert.equal(setupCalls[0].options.cwd, worktree);
  assert.equal(setupCalls[0].options.env.OWL_WORKTREE, worktree);
  assert.equal(setupCalls[0].options.env.OWL_SOURCE_ROOT, sourceRoot);
  assert.equal(outcome.setup.exit_code, 0);

  const firstRefresh = await tooling.refreshBeforeRun({ worktree, sourceRoot, commands });
  assert.equal(firstRefresh, null, "the first refresh after setup is skipped");
  assert.equal(refreshCalls.length, 0);

  const secondRefresh = await tooling.refreshBeforeRun({ worktree, sourceRoot, commands });
  assert.equal(secondRefresh.result.exit_code, 0);
  assert.equal(refreshCalls.length, 1);
  assert.equal(refreshCalls[0].options.cwd, worktree);
});

test("WorkspaceTooling.refreshBeforeRun: serializes calls for the same worktree but not across worktrees", async () => {
  const calls = [];
  const { run } = fakeRun({
    "run-refresh": async () => {
      const call = { start: performance.now() };
      await new Promise((resolve) => setTimeout(resolve, 60));
      call.end = performance.now();
      calls.push(call);
      return { exit_code: 0, stdout: "", stderr: "", timed_out: false };
    },
  });
  const tooling = new WorkspaceTooling({ run, env: () => ({}), harnesses: () => [], home: tmpdir() });
  const commands = { setup: null, refresh: ["run-refresh"] };

  calls.length = 0;
  await Promise.all([
    tooling.refreshBeforeRun({ worktree: "/wt/same-a", sourceRoot: "/src", commands }),
    tooling.refreshBeforeRun({ worktree: "/wt/same-a", sourceRoot: "/src", commands }),
  ]);
  assert.equal(calls.length, 2);
  const sameWorktree = [...calls].sort((a, b) => a.start - b.start);
  assert.ok(sameWorktree[1].start >= sameWorktree[0].end, "the second call on the same worktree waits for the first");

  calls.length = 0;
  await Promise.all([
    tooling.refreshBeforeRun({ worktree: "/wt/diff-a", sourceRoot: "/src", commands }),
    tooling.refreshBeforeRun({ worktree: "/wt/diff-b", sourceRoot: "/src", commands }),
  ]);
  assert.equal(calls.length, 2);
  const differentWorktrees = [...calls].sort((a, b) => a.start - b.start);
  assert.ok(differentWorktrees[1].start < differentWorktrees[0].end, "calls on different worktrees overlap");
});

test("parseClaudeMcpList: a server left unchecked in an untrusted folder is unverified, while a failed connection stays failed", () => {
  const servers = parseClaudeMcpList([
    "unchecked: some-server --flag - - Not checked (folder not trusted; run `claude` here)",
    "broken: other-server - ✘ Failed to connect",
  ].join("\n"));

  assert.deepEqual(servers.map(({ name, status }) => ({ name, status })), [
    { name: "unchecked", status: "unverified" },
    { name: "broken", status: "failed" },
  ]);
});
