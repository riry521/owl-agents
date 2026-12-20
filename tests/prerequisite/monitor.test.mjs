import assert from "node:assert/strict";
import { test } from "node:test";

import { evaluatePrerequisite } from "../../packages/core/dist/prerequisite-monitor.js";

const NOW = "2026-01-01T00:00:00.000Z";
const FUTURE = "2026-01-02T00:00:00.000Z";
const PAST = "2025-12-31T00:00:00.000Z";

const spec = (conditions, extra = {}) => ({ reason: "r", source: "manager", conditions, base_head: "aaa", deadline_at: FUTURE, replan_question: null, ...extra });
const facts = ({ tasks = {}, works = {}, base = { head: "aaa", missing_paths: [] } } = {}) => ({
  taskStatus: (id) => tasks[id],
  workState: (id) => works[id],
  baseBranch: () => base,
});
const taskCondition = { kind: "task", task_id: "T", description: "task" };
const workCondition = { kind: "work", work_id: "W", description: "work" };

test("evaluatePrerequisite: every condition must hold (AND)", () => {
  const both = spec([taskCondition, workCondition]);
  assert.equal(evaluatePrerequisite(both, facts({ tasks: { T: "completed" }, works: { W: "running" } }), NOW).verdict, "pending");
  assert.equal(evaluatePrerequisite(both, facts({ tasks: { T: "completed" }, works: { W: "completed" } }), NOW).verdict, "satisfied");
});

test("evaluatePrerequisite: one unreachable condition makes the wait unreachable", () => {
  const both = spec([taskCondition, workCondition]);
  const outcome = evaluatePrerequisite(both, facts({ tasks: { T: "completed" }, works: { W: "cancelled" } }), NOW);
  assert.equal(outcome.verdict, "unreachable");
  assert.match(outcome.detail, /work/);
});

test("evaluatePrerequisite: the deadline wins over every other verdict", () => {
  const expired = spec([taskCondition], { deadline_at: PAST });
  assert.equal(evaluatePrerequisite(expired, facts({ tasks: { T: "completed" } }), NOW).verdict, "expired");
  assert.equal(evaluatePrerequisite(expired, facts(), NOW).verdict, "expired");
  assert.equal(evaluatePrerequisite(spec([taskCondition], { deadline_at: NOW }), facts(), NOW).verdict, "expired", "now >= deadline");
});
