import assert from "node:assert/strict";
import { test } from "node:test";

import { basePushArgs, safeRemoteName } from "../../packages/core/dist/index.js";

test("base push arguments target one branch without force or bypass flags", () => {
  const args = basePushArgs("origin", "main", "refs/heads/main");
  assert.deepEqual(args, ["push", "--porcelain", "origin", "refs/heads/main:refs/heads/main"]);
  assert.equal(args.some((arg) => ["--force", "-f", "--force-with-lease", "--mirror", "--no-verify"].includes(arg) || arg.startsWith("+")), false);
});

test("base push arguments reject unsafe names and refs", () => {
  for (const name of ["", "-x", "two words", "line\nbreak"]) assert.equal(safeRemoteName(name), false);
  for (const name of ["-x", "", "two words"]) assert.throws(() => basePushArgs(name, "main", "refs/heads/main"));
  assert.throws(() => basePushArgs("origin", "", "refs/heads/main"));
  assert.throws(() => basePushArgs("origin", "main", "refs/tags/main"));
});
