import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";

import { gatedTestRunner } from "../../packages/core/dist/test-setup-install-guard.js";
import { DEFAULT_TEST_SETUP_SETTINGS } from "../../packages/shared/dist/test-setup-settings.js";
import { tempDir } from "../helpers/temp.mjs";

const SETTINGS = DEFAULT_TEST_SETUP_SETTINGS.install;
const noQuery = async () => ({ exit_code: null, stdout: "" });

test("gatedTestRunner stops a command that needs credentials without starting a process, and lets ordinary test commands through", async (t) => {
  const proj = await tempDir(t, "owl-core-gate-");
  await mkdir(path.join(proj, "bin"), { recursive: true });
  const env = { PATH: "/usr/bin:/bin", HOME: proj, UV_PYTHON_DOWNLOADS: "never" };
  const calls = [];
  const run = async (argv, cwd) => {
    calls.push({ argv: [...argv], cwd });
    return { exit_code: 0, timed_out: false, stdout: "ran", stderr: "", duration_ms: 1 };
  };
  const gated = gatedTestRunner(run, { gate: "all", roots: () => [proj], env, approved: [], settings: SETTINGS, query: noQuery });

  const blocked = await gated(["sudo", "brew", "install", "jq"], proj, 1000, 1000);
  assert.equal(blocked.exit_code, null);
  assert.match(blocked.error, /^install_needs_approval: sudo brew install jq/u);
  assert.equal(calls.length, 0);

  await gated([process.execPath, "--test", "a.test.mjs"], proj, 1000, 1000);
  assert.deepEqual(calls.map((call) => call.argv[0]), [process.execPath]);
});
