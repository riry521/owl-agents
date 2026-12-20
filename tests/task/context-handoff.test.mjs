import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { necessityFor, criteriaFor } from "../helpers/necessity.mjs";
import { createAgentRunner } from "../../packages/agent-runtime/dist/index.js";
import { splitRolePrompt } from "../../packages/agent-runtime/dist/role-contract.js";
import {  readDependencyReport } from "../../packages/core/dist/task-context.js";
import { command, createTestCore } from "../helpers/core.mjs";
import { waitFor } from "../helpers/wait.mjs";

// What a Worker and the Manager are told about earlier
// work. A dependent Worker gets its completed dependencies' reports and
// artifacts and its real depends_on; a fix attempt gets the verification
// failure or the latest review's findings of the attempt before it, never a
// stale round; a Manager replan gets readable failure details (never an
// internal hash) and, after an incomplete final review, what is missing.
//
// Every test drives Core through a real agent runner whose provider answers
// by role, so the assertions read the rendered prompts the agents would see.

const HEX64 = /\b[0-9a-f]{64}\b/;

/** A plan Task in the Manager answer format. */
const planTask = (id, { dependsOn = [], review = false, title = `${id} title` } = {}) => ({
  id,
  title,
  type: "code",
  necessity: necessityFor(), acceptance_criteria: criteriaFor("Done."),
  depends_on: dependsOn,
  context: "",
  notes: "",
  review,
  required_sections: [], required_tests: [], wait_for: null, base_sync_only: null,
  replaces: [],
});

function workerReport(invocationId, extra = {}) {
  return {
    kind: "report",
    schema_version: "1.1.0",
    invocation_id: invocationId,
    result: "success",
    work_done: "Did the work.",
    changes: [],
    verification: { status: "passed", method: "Checked the output.", acceptance: [{ criterion_id: "AC1", status: "passed", evidence: "e" }], checks: [], integration_check: null },
    delegation: { decomposition: "Kept together.", delegated: [], retained: [{ part: "Whole Task", reason: "No independent part was identified." }] },
    remaining_issues: [],
    next_action: "none",
    needs_replanning: false,
    question_for_manager: null, pending_process: null, external_blocker: null,
    ...extra,
  };
}

function review(verdict, problem = null) {
  return {
    verdict,
    summary: `review ${verdict}`,
    findings: problem === null ? [] : [{ severity: "major", subject: "other", file: `out-${problem}.txt`, line: 1, problem, reason: "r", fix: "f" }],
    tests: { ran: false, command: "none", passed: 0, failed: 0 },
  };
}

const COMPLETE = { verdict: { verdict: "complete", summary: "Done.", missing: [], lessons: [] } };

/** The JSON of one `### <name>` input slot of the prompt. */
function promptInput(prompt, name) {
  const inputs = splitRolePrompt(prompt)?.inputs;
  assert.ok(inputs && Object.hasOwn(inputs, name), `prompt has a ${name} section`);
  return inputs[name];
}

const workerInput = (call) => Object.fromEntries(["Project", "Task", "Dependencies", "Attempt"].map((name) => [name, promptInput(call.prompt, name)]));
const isPlan = (call) => call.role === "manager" && call.prompt.includes("Plan the Work in the input below");
const isFinal = (call) => call.role === "manager" && call.prompt.includes("final review");

/**
 * Core with a real agent runner. `answer(call)` returns the provider result
 * for each call: an object/string (stdout, exit 0) or `{ exit_code, stderr }`.
 * Every call is recorded with its role, prompt, cwd and invocation id.
 */
async function openCore(t, answer, { autoOutput = true } = {}) {
  const calls = [];
  const agentRunner = createAgentRunner({
    adapter: "claude-cli/v1",
    outputLogDir: null,
    provider: {
      execute: async (request) => {
        const call = {
          role: request.role,
          prompt: String(request.prompt ?? ""),
          cwd: request.cwd ?? null,
          invocation_id: request.invocation_id,
        };
        calls.push(call);
        if (autoOutput && call.role === "worker" && call.cwd) await writeFile(join(call.cwd, "worker-output.mjs"), `export const run = "${request.invocation_id}";\n`);
        const out = await answer(call, calls);
        if (out && typeof out === "object" && typeof out.exit_code === "number") {
          return { adapter: request.adapter, stdout: "", stderr: out.stderr ?? "", exit_code: out.exit_code, signal: null, format: "plain-text" };
        }
        return {
          adapter: request.adapter,
          stdout: typeof out === "string" ? out : JSON.stringify(out),
          stderr: "",
          exit_code: 0,
          signal: null,
          format: "plain-text",
        };
      },
    },
  });
  const { db, core } = await createTestCore(t, {
    agentRunner,
    max_parallel: 4,
    dispatcher: { tick_interval_ms: 25, manager_retry_delay_ms: 1 },
  }, { prefix: "owl-context-handoff-" });
  return { db, core, calls };
}

async function startWork(core) {
  await core.start();
  const created = await core.createWork(command({ title: "W", summary: "x", size: "normal", project_id: null }, "create"));
  const workId = created.data.work_id;
  await core.startWork(workId, command({ mode: "normal" }, "start", created.version));
  return workId;
}

const workState = (db, workId) => db.get("SELECT state FROM works WHERE id = ?", workId).state;
const taskId = (db, workId, managerTaskId) =>
  db.get("SELECT id FROM tasks WHERE work_id = ? AND manager_task_id = ?", workId, managerTaskId).id;
const workerCallsFor = (calls, title) => calls.filter((call) => call.role === "worker" && workerInput(call).Task.title === title);

test("a dependent Worker receives the completed dependency's report and artifact paths and its real depends_on", async (t) => {
  const { db, core, calls } = await openCore(t, async (call) => {
    if (isPlan(call)) return { tasks: [planTask("T1", { title: "A" }), planTask("T2", { title: "B", dependsOn: ["T1"] })] };
    if (isFinal(call)) return COMPLETE;
    if (call.role === "worker") {
      if (workerInput(call).Task.title === "A") {
        await writeFile(join(call.cwd, "out.mjs"), "export {};\n");
        return workerReport(call.invocation_id, {
          work_done: "Wrote output FOO-MARKER.",
          changes: [{ file: "out.mjs", action: "created" }],
          remaining_issues: [{ issue: "LEFT-OPEN-MARKER", impact: "low", next_step: "later" }],
        });
      }
      await writeFile(join(call.cwd, "b-out.mjs"), "export {};\n");
      return workerReport(call.invocation_id);
    }
    return review("pass");
  }, { autoOutput: false });
  const workId = await startWork(core);
  await waitFor(() => workState(db, workId) === "completed");
  assert.equal(workState(db, workId), "completed");

  const [first] = workerCallsFor(calls, "A");
  const [second] = workerCallsFor(calls, "B");
  assert.ok(first && second, "both Workers ran");
  const t1 = taskId(db, workId, "T1");

  const a = workerInput(first);
  assert.deepEqual(a.Task.depends_on, []);
  assert.deepEqual(a.Dependencies.dependencies, []);
  assert.deepEqual(a.Dependencies.artifact_paths, []);

  const b = workerInput(second);
  assert.deepEqual(b.Task.depends_on, [t1], "the real dependency ids, not []");
  const [summary] = b.Dependencies.dependencies;
  assert.deepEqual(b.Dependencies.dependencies, [{
    task_id: t1,
    manager_task_id: "T1",
    title: "A",
    work_done: "Wrote output FOO-MARKER.",
    changed_files: ["out.mjs"],
    open_issues: ["LEFT-OPEN-MARKER"],
    design_document_path: null,
    report_path: summary.report_path,
  }]);
  assert.equal(readDependencyReport(summary.report_path).work_done, "Wrote output FOO-MARKER.");
  assert.deepEqual(b.Dependencies.artifact_paths, ["out.mjs"]);
  assert.equal(b.Attempt.previous_report, null);
  assert.deepEqual(b.Attempt.reviewer_findings, []);
  assert.equal(b.Attempt.verification_failure, null);
  for (const call of calls) assert.doesNotMatch(call.prompt, HEX64, `${call.role} prompt carries no 64-hex value`);

  // The run's per-slot hashes and prompt mode are stored on its agent_runs row, never in the prompt.
  const run = db.get("SELECT * FROM agent_runs WHERE id = ?", second.invocation_id);
  for (const column of ["prompt_header_hash", "prompt_project_hash", "prompt_task_hash", "prompt_dynamic_hash"]) {
    assert.match(run[column], /^[0-9a-f]{64}$/u, column);
  }
  assert.ok(["fresh", "resumed", "handoff"].includes(run.prompt_mode), run.prompt_mode);
});

test("a review-fix attempt receives only the latest round's findings", async (t) => {
  let attempts = 0;
  let reviews = 0;
  const { db, core, calls } = await openCore(t, (call) => {
    if (isPlan(call)) return { tasks: [planTask("T1", { title: "A", review: true })] };
    if (isFinal(call)) return COMPLETE;
    if (call.role === "worker") {
      attempts += 1;
      return workerReport(call.invocation_id, { work_done: `attempt ${attempts} WORK-${attempts}-MARKER` });
    }
    reviews += 1;
    return reviews <= 2 ? review("fix_required", `ROUND-${reviews}-FINDING`) : review("pass");
  });
  const workId = await startWork(core);
  await waitFor(() => workState(db, workId) === "completed");
  assert.equal(workState(db, workId), "completed");

  const workerCalls = workerCallsFor(calls, "A");
  const inputs = workerCalls.map(workerInput);
  assert.equal(inputs.length, 3);
  assert.deepEqual(inputs[0].Attempt.reviewer_findings, []);
  assert.deepEqual(inputs[1].Attempt.reviewer_findings.map((finding) => finding.problem), ["ROUND-1-FINDING"]);
  assert.match(inputs[1].Attempt.previous_report.work_done, /WORK-1-MARKER/);
  assert.deepEqual(inputs[2].Attempt.reviewer_findings.map((finding) => finding.problem), ["ROUND-2-FINDING"]);
  assert.match(inputs[2].Attempt.previous_report.work_done, /WORK-2-MARKER/);
  assert.doesNotMatch(workerCalls[2].prompt, /ROUND-1-FINDING/);
  for (const input of inputs) assert.equal(input.Attempt.verification_failure, null);
  // The Reviewer sees the Task through the same fixed view: no hashes.
  for (const call of calls.filter((c) => c.role === "reviewer")) assert.doesNotMatch(call.prompt, HEX64);
});

// Fix context never crosses a replan boundary, and a missing or
// damaged stored review is skipped instead of failing every Worker attempt.

