import assert from "node:assert/strict";
import { test } from "node:test";

import { loadFixContext } from "../../packages/core/dist/task-context.js";
import { normalizeReviewFindings, normalizeReviewerVerdict } from "../../packages/core/dist/workflow-engine.js";

test("Worker review findings include only major findings, treating missing severity as major", () => {
  const findings = [
    { severity: "major", subject: "other", problem: "blocking" },
    { severity: "minor", subject: "other", problem: "polish" },
    { problem: "legacy finding" },
    { severity: "unknown", problem: "unclassified" },
  ];
  const db = {
    get(sql) {
      if (sql.includes("MAX(events.sequence)")) return { boundary: null };
      if (sql.includes("FROM events")) {
        return {
          type: "review.failed",
          agent_run_id: "reviewer-run",
          payload_json: JSON.stringify({ agent_run_id: "reviewer-run", review: { verdict: "fix_required" } }),
        };
      }
      if (sql.includes("FROM reviews")) {
        return {
          verdict: "fix_required",
          findings_json: JSON.stringify(findings),
          verification_report_json: JSON.stringify({ report: { result: "success" } }),
        };
      }
      return undefined;
    },
    all() { return []; },
  };

  assert.deepEqual(loadFixContext(db, "task-id"), {
    previous_report: { result: "success" },
    reviewer_findings: [findings[0], findings[2], findings[3]],
  });
});

const judge = (verdict, findings) => normalizeReviewerVerdict(verdict, normalizeReviewFindings(findings));

test("a major finding that is only about a goal is stored as minor and never sends the Task back", () => {
  const goal = { severity: "major", scope: "goal", problem: "the goal is not met" };
  const inScope = { severity: "major", scope: "in_scope", problem: "criterion 2 fails" };
  assert.equal(normalizeReviewFindings([goal])[0].severity, "minor");
  assert.equal(judge("fix_required", [goal]), "pass");
  assert.equal(judge("fix_required", [goal, inScope]), "fix_required");
});

test("a finding the Task's change caused is major and sends the Task back whatever its scope or the raw verdict", () => {
  for (const scope of ["beyond_acceptance", "goal"]) {
    const caused = { severity: "major", scope, target: "deliverable", caused_by_change: true, problem: "regression" };
    for (const verdict of ["fix_required", "pass"]) assert.equal(judge(verdict, [caused]), "fix_required", `${scope} ${verdict}`);
    assert.equal(judge("replan_required", [caused]), "replan_required", scope);
    assert.equal(judge("fix_required", [{ ...caused, caused_by_change: false }]), "pass", scope);
  }
});
