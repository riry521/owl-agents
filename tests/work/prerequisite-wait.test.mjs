import assert from "node:assert/strict";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { command as envelope, createTestCore } from "../helpers/core.mjs";
import { git } from "../helpers/git.mjs";

let counter = 0;
const command = (payload, expectedVersion = 0) => envelope(payload, `prerequisite-wait:${(counter += 1)}`, expectedVersion);

async function setup(t, extra = {}) {
  return createTestCore(t, { version: "prerequisite-wait-test", dispatcher: { tick_interval_ms: 600_000 }, ...extra }, { prefix: "owl-prerequisite-wait-" });
}

async function createProject(core, root, name) {
  const path = join(root, name);
  await mkdir(path, { recursive: true });
  git(path, "init", "--initial-branch=main");
  await writeFile(join(path, "README.md"), "base\n");
  git(path, "add", ".");
  git(path, "commit", "-m", "initial");
  const response = await core.createProject(command({
    name,
    canonical_path: await realpath(path),
    base_branch: "main",
    allowed_roots: [root],
    verification_plan: [],
  }));
  return response.data.id;
}

async function createWork(core, projectId, title, prerequisiteIds) {
  const payload = { title, summary: "", size: "small", project_id: projectId };
  if (prerequisiteIds !== undefined) payload.prerequisite_work_ids = prerequisiteIds;
  const response = await core.createWork(command(payload));
  return response.data.work_id;
}

const setState = (db, workId, state) => db.createWriteLane().transact((transaction) => {
  transaction.run("UPDATE works SET state = ? WHERE id = ?", state, workId);
});

const stateOf = (db, workId) => db.get("SELECT state FROM works WHERE id = ?", workId)?.state;
const versionOf = (db, workId) => db.get("SELECT state_version FROM works WHERE id = ?", workId).state_version;
const count = (db, table, workId) => db.get(`SELECT COUNT(*) AS n FROM ${table} WHERE work_id = ?`, workId).n;
const eventCount = (db, type, workId) => db.get("SELECT COUNT(*) AS n FROM events WHERE type = ? AND work_id = ?", type, workId).n;
const openDecision = (db, workId) => db.get("SELECT * FROM decisions WHERE work_id = ? AND status = 'open'", workId);

/** Two prerequisites in their own Projects and a waiting Work in a third, started and therefore `ready`. */
async function waitingSetup(t) {
  const { root, db, core } = await setup(t);
  const projects = [];
  for (const name of ["Alpha", "Beta", "Gamma"]) projects.push(await createProject(core, root, name));
  const first = await createWork(core, projects[0], "first");
  const second = await createWork(core, projects[1], "second");
  const waiting = await createWork(core, projects[2], "waiting", [first, second]);
  await core.startWork(waiting, command({ mode: "auto" }, versionOf(db, waiting)));
  return { root, db, core, first, second, waiting };
}

/** Answer the open prerequisite Decision with the option of `key`; the answer text must be that option's label. */
async function answerWith(core, db, workId, key) {
  const decision = openDecision(db, workId);
  const option = JSON.parse(decision.options_json).find((candidate) => candidate.key === key);
  assert.ok(option, `option ${key}`);
  await core.answerDecision(decision.id, command({ answer: option.label, option_key: key, source_message_id: null }));
}

test("a Work waits as ready with no plan, then starts when its last prerequisite completes", async (t) => {
  const { db, core, first, second, waiting } = await waitingSetup(t);
  assert.equal(stateOf(db, waiting), "ready");
  assert.equal(count(db, "tasks", waiting), 0);
  assert.equal(count(db, "agent_runs", waiting), 0);

  await setState(db, first, "completed");
  await core.checkWorkPrerequisites();
  assert.equal(stateOf(db, waiting), "ready");

  await setState(db, second, "completed");
  await core.checkWorkPrerequisites();
  assert.equal(stateOf(db, waiting), "running");
  assert.equal(eventCount(db, "work.prerequisites_satisfied", waiting), 1);
});

test("a cancelled prerequisite opens a Decision; dropping it keeps waiting or starts, cancel cancels", async (t) => {
  const { db, core, first, second, waiting } = await waitingSetup(t);
  const cancelled = await core.cancelWork(first, command({ reason: "no longer needed" }, versionOf(db, first)));
  assert.equal(cancelled.data.state, "cancelled");
  assert.equal(stateOf(db, waiting), "judgement_waiting");
  assert.equal(count(db, "tasks", waiting), 0);
  const decision = openDecision(db, waiting);
  const number = db.get("SELECT display_number FROM works WHERE id = ?", first).display_number;
  assert.match(decision.reason, new RegExp(`Alpha Work #${number}`));
  assert.match(decision.reason, /中止|cancel/iu);
  assert.ok(JSON.parse(decision.options_json).some((option) => option.key === "drop_missing_prerequisites"));

  await answerWith(core, db, waiting, "drop_missing_prerequisites");
  assert.equal(stateOf(db, waiting), "ready");

  // Same again with the other prerequisite already done: dropping leaves nothing to wait for.
  const done = await waitingSetup(t);
  await setState(done.db, done.second, "completed");
  await done.core.cancelWork(done.first, command({ reason: "x" }, versionOf(done.db, done.first)));
  await answerWith(done.core, done.db, done.waiting, "drop_missing_prerequisites");
  assert.equal(stateOf(done.db, done.waiting), "running");

  const stopped = await waitingSetup(t);
  await stopped.core.cancelWork(stopped.first, command({ reason: "x" }, versionOf(stopped.db, stopped.first)));
  const cancelKey = JSON.parse(openDecision(stopped.db, stopped.waiting).options_json).find((option) => option.key !== "drop_missing_prerequisites").key;
  await answerWith(stopped.core, stopped.db, stopped.waiting, cancelKey);
  assert.equal(stateOf(stopped.db, stopped.waiting), "cancelled");
  void second;
});
