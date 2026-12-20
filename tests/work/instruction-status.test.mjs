import assert from "node:assert/strict";
import { test } from "node:test";

import { createAgentRunner } from "../../packages/agent-runtime/dist/index.js";
import { createUlid } from "../../packages/db/dist/index.js";
import { createTestCore } from "../helpers/core.mjs";
import { waitFor } from "../helpers/wait.mjs";
import { readOwnerReplan } from "../../packages/core/dist/replan-queue-store.js";

// An Owner instruction is "queued" until the Manager takes it, "processing"
// while the Manager replans, then "answered" by a Manager reply message whose
// outcome says what happened. Old markers and messages carry no state.

const envelope = (payload, suffix, expectedVersion = 0) => ({
  request_id: createUlid(),
  idempotency_key: `instruction-status:${suffix}:${createUlid()}`,
  expected_version: expectedVersion,
  payload,
});

/** A Core whose Manager answers every replan with `answer(core, workId)`; Workers never run. */
async function setup(t, answer) {
  const ref = { core: null, workId: null };
  const agent = createAgentRunner({
    adapter: "claude-cli/v1",
    outputLogDir: null,
    provider: {
      execute: async (request) => {
        const prompt = String(request.prompt ?? request.input ?? JSON.stringify(request));
        const out = prompt.includes("This is a REPLAN") ? await answer(ref) : "not json";
        return { adapter: request.adapter, stdout: typeof out === "string" ? out : JSON.stringify(out), stderr: "", exit_code: 0, signal: null, format: "plain-text" };
      },
    },
  });
  const { root, db, core } = await createTestCore(t, {
    agentRunner: { ...agent, runWorker: () => new Promise(() => {}) },
    dispatcher: { tick_interval_ms: 25, manager_retry_delay_ms: 1 },
  }, { prefix: "owl-instruction-status-" });
  ref.core = core;
  const created = await core.createWork(envelope({ title: "W", summary: "x", size: "normal", project_id: null }, "create"));
  ref.workId = created.data.work_id;
  return { db, core, ref, root };
}

/** A running Work whose only Task is completed, so the next tick consumes an Owner replan. */
async function seedCompletedTask(db, workId) {
  const now = new Date().toISOString();
  const run = createUlid();
  const taskId = createUlid();
  await db.createWriteLane().transact((tx) => {
    tx.run(
      `INSERT INTO tasks (id, work_id, title, type, status, priority, context, acceptance, state_version, failure_count,
         same_error_count, review_round, worker_generation, created_at, updated_at, retry_no, manager_task_id)
       VALUES (?, ?, 'first', 'code', 'completed', 'normal', '', 'Done.', 0, 0, 0, 0, 0, ?, ?, 0, 'T1')`,
      taskId, workId, now, now,
    );
    tx.run(
      `INSERT INTO agent_runs (id, work_id, task_id, role, provider, model, status, created_at, updated_at)
       VALUES (?, ?, ?, 'worker', 'anthropic', 'm', 'completed', ?, ?)`,
      run, workId, taskId, now, now,
    );
    tx.run(
      `INSERT INTO reports (id, agent_run_id, schema_version, result, payload_json, raw_response_sha256, raw_response_bytes, created_at)
       VALUES (?, ?, '1', 'success', ?, ?, 0, ?)`,
      createUlid(), run, JSON.stringify({ kind: "report", result: "success", work_done: "did T1" }), "0".repeat(64), now,
    );
    tx.run("UPDATE works SET state = 'paused', state_version = 1 WHERE id = ?", workId);
    return null;
  });
}

const marker = (db, workId) => readOwnerReplan(db, workId) ?? null;

const instructionOf = (core, workId, messageId) => core.getWorkConversation(workId, { limit: 100 }).messages.find((m) => m.id === messageId);

/** Post an instruction to a paused Work (nothing consumes it), then let the Manager run by resuming. */
async function postWhilePaused(core, db, ref, body = "Add docs") {
  await seedCompletedTask(db, ref.workId);
  const posted = await core.postWorkInstruction(ref.workId, envelope({ body }, "post", 1));
  return posted.data.message_id;
}

async function resume(core, db, workId) {
  const version = db.get("SELECT state_version AS v FROM works WHERE id = ?", workId).v;
  await core.start();
  await core.resumeWork(workId, envelope({}, "resume", version));
}

test("the marker collects message ids; the instruction goes queued -> processing -> answered (no_change)", async (t) => {
  const seen = [];
  const { db, core, ref } = await setup(t, ({ core: c, workId }) => {
    seen.push(c.getWorkConversation(workId, {}).messages.map((m) => m.instruction?.status ?? null));
    return { tasks: [] };
  });
  const first = await postWhilePaused(core, db, ref, "Add docs");
  const second = (await core.postWorkInstruction(ref.workId, envelope({ body: "And tests" }, "second", 1))).data.message_id;
  assert.deepEqual(marker(db, ref.workId).message_ids, [first, second]);
  assert.equal(instructionOf(core, ref.workId, first).instruction.status, "queued");

  await resume(core, db, ref.workId);
  const reply = await waitFor(() => core.getWorkConversation(ref.workId, {}).messages.find((m) => m.source === "manager"));
  assert.ok(reply, "the Manager replied");
  assert.deepEqual(seen[0], ["processing", "processing"], "the marker was attempted while the Manager worked");
  assert.equal(marker(db, ref.workId), null, "the marker is gone with the reply");
  assert.deepEqual(reply.in_reply_to, [first, second]);
  assert.equal(reply.instruction, null);
  const row = db.get("SELECT source_message_id, metadata_json FROM messages WHERE id = ?", reply.id);
  assert.match(row.source_message_id, /^manager:/);
  assert.equal(JSON.parse(row.metadata_json).outcome, "no_change");
  for (const id of [first, second]) {
    assert.deepEqual(instructionOf(core, ref.workId, id).instruction, { status: "answered", outcome: "no_change", reply_message_id: reply.id });
  }
});
