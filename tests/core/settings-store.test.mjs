// Import settings-store first: it must load on its own without an import cycle through state-reducer.
import {
  DEFAULT_OWNER_ID,
  saveSetting,
  upsertSetting } from "../../packages/core/dist/settings-store.js";
import assert from "node:assert/strict";
import { test } from "node:test";

import { HumanReadableError } from "../../packages/core/dist/errors.js";
import { SettingsValidationError } from "../../packages/shared/dist/settings-validation.js";
import { createTestCore } from "../helpers/core.mjs";
import { openTestDatabase } from "../helpers/db.mjs";

const ULID = "[0-9A-HJKMNP-TV-Z]{26}";
const DEFAULTS = { size: 1 };

class SampleValidationError extends SettingsValidationError {}

function validate(input) {
  if (input === "other") throw new RangeError("not a settings error");
  if (typeof input?.size !== "number") throw new SampleValidationError("size must be a number.", "size");
  return { size: input.size };
}

function spec(overrides = {}) {
  return {
    key: "sample_setting",
    defaults: DEFAULTS,
    read: (value, warn) => {
      warn("read called");
      return value;
    },
    warnPrefix: "sample: ",
    readFailure: "Could not read sample",
    validate,
    event: { type: "settings.sample_updated", idempotencyPrefix: "settings-sample" },
    ...overrides,
  };
}

async function setup(t) {
  const { db } = await openTestDatabase(t);
  const writeLane = db.createWriteLane();
  const warn = t.mock.method(console, "warn", () => {});
  return { db, writeLane, warn };
}

const countOf = (db, table) => db.get(`SELECT COUNT(*) AS n FROM ${table}`).n;

test("saveSetting stores the row, the owner, the event and one websocket outbox row", async (t) => {
  const { db, writeLane } = await setup(t);
  const value = await saveSetting(writeLane, spec({ event: { type: "settings.sample_updated", idempotencyPrefix: "settings-sample", payload: (v) => ({ wrapped: v.size }) } }), { size: 3, extra: true });
  assert.deepEqual(value, { size: 3 });
  const row = db.get("SELECT owner_id, schema_version, value_json FROM settings WHERE key = 'sample_setting'");
  assert.equal(row.owner_id, DEFAULT_OWNER_ID);
  assert.equal(row.schema_version, "1.0.0");
  assert.equal(row.value_json, JSON.stringify(value));
  assert.ok(db.get("SELECT id FROM owners WHERE id = ?", DEFAULT_OWNER_ID));
  const event = db.get("SELECT type, idempotency_key, payload_json FROM events WHERE type = 'settings.sample_updated'");
  assert.match(event.idempotency_key, new RegExp(`^settings-sample:${ULID}$`));
  assert.deepEqual(JSON.parse(event.payload_json), { wrapped: 3 });
  assert.equal(db.get("SELECT COUNT(*) AS n FROM outbox_deliveries WHERE provider = 'websocket'").n, 1);
});

test("saveSetting writes no row and no event when validation fails, rejecting with validation_error for a settings error and with the same object for others", async (t) => {
  const { db, writeLane } = await setup(t);
  await assert.rejects(saveSetting(writeLane, spec(), {}), (error) => error instanceof HumanReadableError && error.details.field === "size");
  await assert.rejects(saveSetting(writeLane, spec(), "other"), RangeError);
  const original = new RangeError("same object");
  await assert.rejects(saveSetting(writeLane, spec({ validate: () => { throw original; } }), {}), (error) => error === original);
  assert.equal(countOf(db, "settings"), 0);
  assert.equal(countOf(db, "events"), 0);
});

test("a restarted Core starts and reads a stored row that still carries a removed limit key, keeping the kept values", async (t) => {
  const { DEFAULT_REMAKE_LIMIT_SETTINGS } = await import("../../packages/shared/dist/remake-limit-settings.js");
  const { DEFAULT_PLAN_QUALITY_SETTINGS } = await import("../../packages/shared/dist/plan-quality-settings.js");
  const { workVerification } = await import("../../packages/core/dist/assurance-settings.js");
  const { planQualitySettings } = await import("../../packages/core/dist/plan-quality-settings.js");
  const { root, db, core: first } = await createTestCore(t, {}, { start: true });
  const store = (key, value) => first.writeLane.transact((tx) => upsertSetting(tx, { key, valueJson: JSON.stringify(value) }));
  await store("remake_limits", { ...DEFAULT_REMAKE_LIMIT_SETTINGS, lineage_review_attempts: 7, non_functional_remakes: 2, base_sync_lineage_review_attempts: 9, base_sync_lineage_worker_runs: 10 });
  await store("work_verification", { enabled: false, max_manager_repairs: 5 });
  await store("plan_quality", { ...DEFAULT_PLAN_QUALITY_SETTINGS, max_repair_requests: 3 });
  await first.stop();

  const { core } = await createTestCore(t, { db, owlRoot: root }, { start: true });
  const remake = await core.getRemakeLimitSettings();
  assert.equal(remake.lineage_review_attempts, 7, "a kept value survives");
  assert.equal(remake.lineage_worker_runs, DEFAULT_REMAKE_LIMIT_SETTINGS.lineage_worker_runs);
  for (const key of ["non_functional_remakes", "base_sync_lineage_review_attempts", "base_sync_lineage_worker_runs"]) assert.equal(key in remake, false);
  assert.equal(workVerification(db).enabled, false, "a kept value survives");
  assert.equal("max_manager_repairs" in workVerification(db), false);
  assert.deepEqual(planQualitySettings(db), DEFAULT_PLAN_QUALITY_SETTINGS);
});

