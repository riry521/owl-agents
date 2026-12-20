import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  readAutoWorkConfigFile } from "../../packages/core/dist/auto-work/config.js";

const defaultsPath = fileURLToPath(new URL("../../rules/auto-work/defaults.json", import.meta.url));
const defaultsText = await readFile(defaultsPath, "utf8");
const defaults = readAutoWorkConfigFile("defaults.json", defaultsText, "defaults");
const read = (value, layer) => readAutoWorkConfigFile("x.json", JSON.stringify(value), layer);
const customRule = (id) => ({ id, source: "failure_notice", kinds: ["process_failed"], min_occurrences: 1, window_minutes: 0, action: "draft", size: "small", intent: "custom" });

test("files that hold credentials, a model, or values only the global layers decide are refused", () => {
  assert.throws(() => read({ github: { api_token: "x" } }, "local"), /api_token/);
  assert.throws(() => read({ rules: [{ ...customRule("a"), params: { Secret: 1 } }] }, "project"), /Secret/);
  assert.throws(() => read({ model: "m" }, "local"), /model/);
  assert.throws(() => read({ limits: { day_start_time: "04:00" } }, "project"), /day_start_time/);
  assert.throws(() => read({ limits: { max_works_per_day_all: 5 } }, "project"), /max_works_per_day_all/);
  assert.throws(() => read({ judge_role: "worker" }, "project"), /judge_role/);
  assert.throws(() => read({ github: { repo: "owner/name" } }, "local"), /github\.repo/);
  assert.doesNotThrow(() => read({ limits: { max_works_per_day: 1, cooldown_hours: 2 } }, "project"));
});

test("the shipped defaults.json is valid and carries no personal values", () => {
  assert.equal(defaults.enabled, false);
  assert.equal(defaults.github.repo, null);
  assert.ok(!/\/Users\/|\/home\//.test(defaultsText));
});
