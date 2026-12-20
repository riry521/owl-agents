import assert from "node:assert/strict";
import { test } from "node:test";

import { createUlid } from "../../packages/db/dist/index.js";
import {
  DEFAULT_PLAN_QUALITY_SETTINGS,
} from "../../packages/shared/dist/plan-quality-settings.js";
import { renderAcceptanceCriteria } from "../../packages/shared/dist/acceptance-criteria.js";
import { createTestCore } from "../helpers/core.mjs";
import { waitFor } from "../helpers/wait.mjs";

const S = DEFAULT_PLAN_QUALITY_SETTINGS;

const necessity = { serves: "test fixture", if_omitted: "test fixture" };
const criterion = (n, text = `item ${n} is satisfied`, extra = {}) => ({ id: `AC${n}`, text, check: "node --test the touched file", serves: "test fixture", if_omitted: "test fixture", check_weight: "light", weight_reason: "", ...extra });
const criteria = (count) => Array.from({ length: count }, (_, i) => criterion(i + 1));
const managerTask = (id, list) => ({
  id, title: `${id} title`, type: "code", acceptance: renderAcceptanceCriteria(list), acceptance_criteria: list, necessity, depends_on: [], required_sections: [], required_tests: [], replaces: [], context: "", notes: "", review: false,
});

async function openCore(t, plans, seen, onCall = () => {}) {
  let release;
  const gate = new Promise((resolvePromise) => { release = resolvePromise; });
  t.after(() => release());
  const { db, core } = await createTestCore(t, {
    agentRunner: {
      runManagerPlan: async (request) => {
        seen.push(request.context?.previous_output_feedback ? JSON.stringify(request.context.previous_output_feedback) : null);
        onCall(request);
        const tasks = plans[Math.min(seen.length, plans.length) - 1];
        return { outcome: "success", report_valid: true, report: { event: "work.planned", tasks } };
      },
      runWorker: async () => {
        await gate;
        return { outcome: "failed", failure_class: "transient", error_key: "x", retry_allowed: true, message: "x" };
      },
      runReviewer: async () => ({ outcome: "failed" }),
      runAdvisor: async () => ({ reply: "" }),
    },
    max_parallel: 4,
    dispatcher: { tick_interval_ms: 25, manager_retry_delay_ms: 1 },
  }, { prefix: "owl-plan-quality-", start: true });
  return { db, core };
}

async function startWork(core) {
  const created = await core.createWork({
    request_id: createUlid(), idempotency_key: `test:create:${createUlid()}`, expected_version: 0,
    payload: { title: "W", summary: "x", size: "normal", project_id: null },
  });
  const workId = created.data.work_id;
  await core.startWork(workId, {
    request_id: createUlid(), idempotency_key: `test:start:${createUlid()}`, expected_version: created.version,
    payload: { mode: "normal" },
  });
  return workId;
}

const warnedEvents = (db, workId) =>
  db.all("SELECT payload_json FROM events WHERE work_id = ? AND type = 'work.plan_quality_warned' ORDER BY sequence", workId)
    .map((row) => JSON.parse(row.payload_json));
const taskCount = (db, workId) => db.get("SELECT COUNT(*) AS n FROM tasks WHERE work_id = ?", workId).n;

const tooBig = criteria(S.max_acceptance_items + 4);
const small = criteria(1);

test("initial plan: an over-threshold plan is sent back to the Manager with the warnings, then applied", async (t) => {
  const seen = [];
  const { db, core } = await openCore(t, [[managerTask("A", tooBig)], [managerTask("A", small)]], seen);
  const workId = await startWork(core);
  assert.ok(await waitFor(() => taskCount(db, workId) === 1));
  assert.equal(seen.length, 2);
  assert.equal(seen[0], null);
  assert.match(seen[1], /"kind":"quality_repair"/);
  assert.match(seen[1], /acceptance_items_over/);
  const events = warnedEvents(db, workId);
  assert.equal(events.length, 1);
  assert.equal(events[0].phase, "plan");
  assert.equal(events[0].outcome, "repair_requested");
  assert.equal(events[0].warnings[0].code, "acceptance_items_over");
  const keys = db.all("SELECT idempotency_key FROM events WHERE work_id = ? AND type = 'work.plan_quality_warned'", workId).map((row) => row.idempotency_key);
  assert.deepEqual(keys, [`plan-quality:${workId}:${events[0].manager_agent_run_id}`]);
  assert.ok(db.get("SELECT id FROM agent_runs WHERE id = ? AND role = 'manager'", events[0].manager_agent_run_id), "the event points at the Manager run that produced the plan");
});

const decisionCount = (db, workId) => db.get("SELECT COUNT(*) AS n FROM decisions WHERE work_id = ?", workId).n;

test("initial plan: a plan that keeps missing fields or fails to parse opens a Decision after the limit instead of throwing", async (t) => {
  const missing = managerTask("A", [criterion(1, "x", { check: "" })]);
  const unparsable = { ...managerTask("A", small), auto_recovery: { criteria_relaxations: "AC1" } };
  for (const bad of [missing, unparsable]) {
    const seen = [];
    const { db, core } = await openCore(t, [[bad]], seen);
    const workId = await startWork(core);
    assert.ok(await waitFor(() => decisionCount(db, workId) === 1), "a Decision opens");
    assert.match(seen[1], /"kind":"fields_missing"/);
    assert.equal(taskCount(db, workId), 0);
  }
});

test("initial plan: a required criterion that declares an outside_state is sent back; an Owner-quoted one is applied as it is", async (t) => {
  const outside = { outside_state: "an external job finishing" };
  const seen = [];
  const bad = managerTask("A", [criterion(1, "x", outside)]);
  const fixed = managerTask("A", [criterion(1, "x", { ...outside, requirement: "goal" })]);
  const first = await openCore(t, [[bad], [fixed]], seen);
  const workId = await startWork(first.core);
  assert.ok(await waitFor(() => taskCount(first.db, workId) === 1));
  assert.match(seen[1], /criterion_outside_state_required/);

  const quote = "the owner alone decides this condition";
  const owned = managerTask("A", [criterion(1, "x", { ...outside, origin: { kind: "owner", source: "summary", quote } })]);
  const seenOwner = [];
  const second = await openCore(t, [[owned]], seenOwner);
  const created = await second.core.createWork({
    request_id: createUlid(), idempotency_key: `test:create:${createUlid()}`, expected_version: 0,
    payload: { title: "W", summary: `Acceptance:\n- ${quote}`, size: "normal", project_id: null },
  });
  await second.core.startWork(created.data.work_id, {
    request_id: createUlid(), idempotency_key: `test:start:${createUlid()}`, expected_version: created.version, payload: { mode: "normal" },
  });
  assert.ok(await waitFor(() => taskCount(second.db, created.data.work_id) === 1));
  assert.equal(seenOwner.length, 1);
});
