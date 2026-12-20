import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { detectTestRun, markerReader, resolveTestRun } from "../../packages/core/dist/test-detection.js";
import { DEFAULT_TEST_DETECTION_RULES } from "../../packages/core/dist/test-detection-rules.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, "..", "fixtures", "test-detection");
const pick = (actual, expected) => Object.fromEntries(Object.keys(expected).map((key) => [key, actual[key]]));
const detectIn = (root, rules = DEFAULT_TEST_DETECTION_RULES) => detectTestRun(markerReader(root, rules.max_file_bytes), rules);

test("detection picks the run style, prepare command and mode per language fixture", () => {
  const cases = [
    ["node-runner", "node-test-runner", { mode: "per_file", prepare_argv: ["npm", "run", "build"] }],
    ["node-jest", "node-script", { mode: "whole", prepare_argv: ["npm", "run", "build"], whole_argv: ["npm", "test"] }],
    ["node-yarn", "node-script", { mode: "whole", prepare_argv: ["yarn", "run", "build"], whole_argv: ["yarn", "test"] }],
    ["python", "pytest", { mode: "whole", prepare_argv: [], whole_argv: ["{python}", "-m", "pytest"] }],
    ["go", "go", { mode: "whole", prepare_argv: [], whole_argv: ["go", "test", "./..."] }],
    ["rust", "cargo", { mode: "whole", prepare_argv: [], whole_argv: ["cargo", "test"] }],
  ];
  for (const [name, ruleId, settings] of cases) {
    const detection = detectIn(join(fixtures, name));
    assert.equal(detection.rule_id, ruleId, name);
    assert.equal(detection.enabled, true, name);
    assert.deepEqual(pick(detection.settings, settings), settings, name);
  }
});

const readyRecord = (testRun, overrides = {}) => ({
  status: "ready", test_run: testRun, executables: { python: { path: "/saved/venv/bin/python", version: "3.12.0" } }, sources: [],
  digests: { layout: "l", tests: "t", sources: "s", settings: "c" }, explicit_digest: null, confirmed_at: null,
  attempts: [], outside_installs: [], missing: [], trigger: "test", investigated_at: "2026-01-01T00:00:00.000Z", ...overrides,
});
const NOW = "2026-01-01T00:00:00.000Z";
const pythonRoot = join(fixtures, "python");

test("resolveTestRun: Owner's test_run beats a saved record, which beats marker detection", () => {
  const record = readyRecord({ mode: "whole", whole_argv: ["{python}", "-m", "unittest"] });
  const setup = { setup: record, match: "exact" };
  const explicit = resolveTestRun({ explicit_json: JSON.stringify({ file_argv: ["x", "{file}"] }), detected_json: null, root: pythonRoot, now: NOW, setup });
  assert.equal(explicit.source, "explicit");
  const recorded = resolveTestRun({ explicit_json: null, detected_json: null, root: pythonRoot, now: NOW, setup });
  assert.equal(recorded.source, "setup");
  assert.deepEqual(recorded.settings.whole_argv, ["/saved/venv/bin/python", "-m", "unittest"]);
  const detected = resolveTestRun({ explicit_json: null, detected_json: null, root: pythonRoot, now: NOW, setup: null });
  assert.equal(detected.source, "detected");
});
