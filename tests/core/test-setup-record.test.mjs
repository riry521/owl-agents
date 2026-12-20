import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { diffSnapshots, selectTestSetup, snapshotCheckout } from "../../packages/core/dist/test-setup.js";
import { DEFAULT_TEST_SETUP_SETTINGS } from "../../packages/shared/dist/test-setup-settings.js";
import { createTestRepo } from "../helpers/git.mjs";

const settings = DEFAULT_TEST_SETUP_SETTINGS;
const write = async (root, name, content) => {
  await mkdir(dirname(join(root, name)), { recursive: true });
  await writeFile(join(root, name), content);
};

const record = (status, digests, extra = {}) => ({
  status, test_run: null, executables: {}, sources: [], digests, explicit_digest: null, confirmed_at: null,
  attempts: [], outside_installs: [], missing: [], trigger: "test", investigated_at: "2026-01-01T00:00:00.000Z", ...extra,
});

test("selectTestSetup: tries Task, Work, other Tasks, then Project; different digests are never exact", () => {
  const current = { layout: "L", tests: "T", settings: "S" };
  const same = { layout: "L", tests: "T", sources: "X", settings: "S" };
  const sourcesDigestOf = () => "X";
  const select = (records, extra = {}) => selectTestSetup({ records, current, sourcesDigestOf, explicitDigest: null, currentTestFiles: () => 1, ...extra });
  const named = (name) => record("ready", same, { trigger: name });

  const order = ["task", "work", "sibling", "project"].map(named);
  assert.equal(select(order).setup.trigger, "task");
  assert.equal(select(order.slice(1)).setup.trigger, "work");
  assert.equal(select(order.slice(2)).setup.trigger, "sibling");
  assert.equal(select(order.slice(3)).setup.trigger, "project");
  assert.equal(select(order).match, "exact");

  const otherLayout = record("ready", { ...same, layout: "L2" }, { trigger: "task" });
  const picked = select([otherLayout, named("project")]);
  assert.deepEqual([picked.setup.trigger, picked.match], ["project", "exact"]);
  const onlyOther = select([otherLayout]);
  assert.deepEqual([onlyOther.setup.trigger, onlyOther.match], ["task", "stale"]);
  assert.equal(select([record("tests_failing", { ...same, layout: "L2" })]), null);

  const testsDiffer = select([record("ready", { ...same, tests: "T2" })]);
  assert.equal(testsDiffer.match, "tests_changed");
  const sourcesDiffer = select([record("ready", same)], { sourcesDigestOf: () => "Y" });
  assert.equal(sourcesDiffer.match, "stale");

  const noTests = record("no_tests", same);
  assert.equal(select([noTests]).match, "tests_changed");
  assert.equal(select([noTests], { currentTestFiles: () => 0 }).match, "exact");
});

test("snapshotCheckout and diffSnapshots: report rewrites, additions and deletions, but not environment_dirs", async (t) => {
  const repo = await createTestRepo(t, { files: { "a.txt": "one\n", "b.txt": "b\n", "keep/old.txt": "old\n", ".gitignore": "out/\n" } });
  const dirs = settings.environment_dirs;
  const snap = () => snapshotCheckout(repo, dirs);

  // A tracked file that is already modified and then rewritten again.
  await write(repo, "a.txt", "two\n");
  const before = await snap();
  assert.deepEqual(diffSnapshots(before, await snap()), []);
  await write(repo, "a.txt", "three\n");
  assert.deepEqual(diffSnapshots(before, await snap()), [{ kind: "tracked", path: "a.txt" }]);
  await write(repo, "a.txt", "two\n");
  assert.deepEqual(diffSnapshots(before, await snap()), []);

  // A file added to an untracked folder that already exists.
  await write(repo, "fresh/first.txt", "1\n");
  const withFolder = await snap();
  await write(repo, "fresh/second.txt", "2\n");
  assert.deepEqual(diffSnapshots(withFolder, await snap()), [{ kind: "left", path: "fresh/second.txt" }]);

  // A deleted file: tracked and untracked.
  const beforeDelete = await snap();
  await rm(join(repo, "b.txt"));
  await rm(join(repo, "fresh/first.txt"));
  assert.deepEqual(diffSnapshots(beforeDelete, await snap()), [
    { kind: "tracked", path: "b.txt" },
    { kind: "removed", path: "fresh/first.txt" },
  ]);

  // Environment folders are never reported.
  const beforeEnv = await snap();
  await write(repo, ".venv/lib/x.py", "x\n");
  await write(repo, "sub/node_modules/pkg/index.js", "1\n");
  await write(repo, "__pycache__/m.pyc", "1\n");
  assert.deepEqual(diffSnapshots(beforeEnv, await snap()), []);

  // Files that .gitignore covers (build output) are not reported; unignored ones still are.
  const beforeIgnored = await snap();
  await write(repo, "out/.next/cache/x.js", "1\n");
  await write(repo, "kept.txt", "1\n");
  assert.deepEqual(diffSnapshots(beforeIgnored, await snap()), [{ kind: "left", path: "kept.txt" }]);
});
