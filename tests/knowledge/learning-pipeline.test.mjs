import assert from "node:assert/strict";
import { chmod, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { createUlid } from "../../packages/db/dist/index.js";
import { lessonFingerprint } from "../../packages/core/dist/learning-fingerprint.js";
import { LearningJobs, LearningPipeline } from "../../packages/core/dist/learning-pipeline.js";
import { PageRouter } from "../../packages/core/dist/memory/page-router.js";
import { WorkLogWriter } from "../../packages/core/dist/memory/work-log-writer.js";
import { RuleProposals } from "../../packages/core/dist/rule-proposals.js";
import { openTestDatabase } from "../helpers/db.mjs";
import { tempDir } from "../helpers/temp.mjs";

const lesson = (kind, overrides = {}) => ({
  lesson: `${kind} lesson`, basis: "Observed in this Work", applies_to: "future Work",
  kind, topic: "deployment", procedure: "1. Validate the inputs before writing any deployment state.",
  rule_text: "Do not deploy without checking the release state.", rule_scope: "all", ...overrides,
});

/** The text of every Markdown page under `dir`. */
async function pagesText(dir) {
  const names = (await readdir(dir, { recursive: true })).filter((name) => name.endsWith(".md"));
  return (await Promise.all(names.map((name) => readFile(join(dir, name), "utf8")))).join("\n");
}
const occurrences = (text, part) => text.split(part).length - 1;

async function fixture(t, { pipelineOptions = {} } = {}) {
  const vault = await tempDir(t, "owl-learning-vault-");
  const { db } =await openTestDatabase(t, { prefix: "owl-learning-pipeline-" });
  const writeLane = db.createWriteLane();
  const now = new Date().toISOString();
  const workId = createUlid();
  await writeLane.transact((tx) => {
    tx.run("INSERT INTO owners (id, display_name, created_at, updated_at) VALUES ('owner:default', 'Owner', ?, ?)", now, now);
    tx.run(
      `INSERT INTO works (id, owner_id, project_id, title, summary, size, state, rules_json, related_work_ids_json, created_at, updated_at)
       VALUES (?, 'owner:default', NULL, 'Learning fixture', 'x', 'normal', 'completed', '[]', '[]', ?, ?)`,
      workId, now, now,
    );
  });
  const jobs = new LearningJobs({ db, writeLane });
  const ruleProposals = new RuleProposals({ db, writeLane, ruleStore: { rules: { promptRules: [] } } });
  const store = { knowledgeDir: () => vault, withWrite: (fn) => fn() };
  const pages = {
    router: new PageRouter({ ...store, projectName: (id) => db.get("SELECT name FROM projects WHERE id = ?", id)?.name ?? null }),
    workLog: new WorkLogWriter({ ...store, db }),
  };
  // No lesson here is a procedure, so the Skill Box is never reached.
  const pipeline = new LearningPipeline({ db, writeLane, pages, ruleProposals, debounce_ms: 0, ...pipelineOptions });
  const row = () => db.get("SELECT * FROM learning_jobs WHERE work_id = ?", workId);
  return { db, writeLane, vault, workId, jobs, pipeline, row };
}

test("enqueue unions pending lessons once and increments the payload version only for new fingerprints", async (t) => {
  const f = await fixture(t);
  await f.jobs.enqueue(f.workId, null, null, [lesson("fact", { lesson: "first" })]);
  await f.jobs.enqueue(f.workId, null, null, [lesson("fact", { lesson: "second" }), lesson("fact", { lesson: "first" })]);
  const row = f.row();
  assert.equal(row.status, "pending");
  assert.equal(row.payload_version, 2);
  assert.deepEqual(JSON.parse(row.payload_json).lessons.map((item) => item.lesson), ["first", "second"]);
});

test("retryJob resets a failed job, keeps the processed fingerprints and saves each lesson once", async (t) => {
  let vault;
  let denied = false;
  // After the first lesson is saved its folder becomes read-only, so the second one fails in the real file write.
  const f = await fixture(t, { pipelineOptions: { max_attempts: 1, afterOutput: async () => {
    if (denied) return;
    denied = true;
    await chmod(join(vault, "common"), 0o555);
  } } });
  vault = f.vault;
  const done = lesson("fact", { lesson: "safe to keep" });
  const transient = lesson("pitfall", { lesson: "transient failure" });
  await f.jobs.enqueue(f.workId, null, null, [done, transient]);
  await f.pipeline.processPending();
  await chmod(join(vault, "common"), 0o755);
  assert.equal(f.row().status, "failed");
  await f.pipeline.retryJob(f.row().id);
  assert.equal(f.row().status, "pending");
  assert.equal(f.row().attempts, 0);
  assert.deepEqual(JSON.parse(f.row().result_json).processed, [lessonFingerprint(done)]);
  await f.pipeline.processPending();
  assert.equal(f.row().status, "done");
  const saved = await pagesText(join(vault, "common"));
  assert.equal(occurrences(saved, "- safe to keep"), 1);
  assert.equal(occurrences(saved, "- transient failure"), 1);
  assert.match(await pagesText(join(vault, "works")), /transient failure/u);
});

test("a page already holding the lesson is a no-op after a crash before result_json", async (t) => {
  let crashOnce = true;
  const f = await fixture(t, { pipelineOptions: { afterOutput: () => { if (crashOnce) { crashOnce = false; throw new Error("simulated crash"); } } } });
  const fact = lesson("fact", { lesson: "The source already records this claim." });
  await f.jobs.enqueue(f.workId, null, null, [fact]);
  await assert.rejects(f.pipeline.processPending(), /simulated crash/u);
  await f.writeLane.transact((tx) => tx.run("UPDATE learning_jobs SET updated_at='2000-01-01T00:00:00.000Z' WHERE work_id=?", f.workId));
  await f.pipeline.recoverStaleRunning();
  await f.pipeline.processPending();
  assert.equal(occurrences(await pagesText(join(f.vault, "common")), "- The source already records this claim."), 1);
  const [route] = JSON.parse(f.row().result_json).routes;
  assert.equal(route.status, "duplicate");
  assert.match(await readFile(join(f.vault, route.page), "utf8"), /The source already records this claim\./u);
});

test("rule source history prevents duplicate outputs after stale recovery or retry across final statuses", async (t) => {
  for (const [status, recovery] of [["applied", "stale"], ["rejected", "retry"]]) {
    const rule = lesson("rule_candidate", { lesson: `rule evidence ${status}` });
    let crashOnce = true;
    const f = await fixture(t, { pipelineOptions: { afterOutput: () => { if (crashOnce) { crashOnce = false; throw new Error("simulated crash"); } } } });
    await f.jobs.enqueue(f.workId, null, null, [rule]);
    await assert.rejects(f.pipeline.processPending(), /simulated crash/u);
    const proposal = f.db.get("SELECT id FROM rule_proposals");
    assert.ok(proposal);
    await f.writeLane.transact((tx) => tx.run("UPDATE rule_proposals SET status=? WHERE id=?", status, proposal.id));
    if (recovery === "stale") {
      await f.writeLane.transact((tx) => tx.run("UPDATE learning_jobs SET updated_at='2000-01-01T00:00:00.000Z' WHERE work_id=?", f.workId));
      await f.pipeline.recoverStaleRunning();
    } else {
      await f.writeLane.transact((tx) => tx.run("UPDATE learning_jobs SET status='failed', attempts=3 WHERE work_id=?", f.workId));
      await f.pipeline.retryJob(f.row().id);
    }
    await f.pipeline.processPending();
    assert.equal(f.db.get("SELECT COUNT(*) AS n FROM rule_proposals").n, 1);
    assert.equal(f.db.get("SELECT COUNT(*) AS n FROM rule_proposal_sources").n, 1);
    const result = JSON.parse(f.row().result_json);
    assert.deepEqual(result.rule_proposal_ids, [proposal.id]);
    assert.deepEqual(result.processed, [lessonFingerprint(rule)]);
    assert.equal(f.db.get("SELECT state FROM works WHERE id=?", f.workId).state, "completed");
  }
});

test("a rule_candidate whose rule_text names a file, Task, Work or the Project goes to Project knowledge, not a rule proposal", async (t) => {
  const f = await fixture(t);
  const now = new Date().toISOString();
  const projectId = createUlid();
  await f.writeLane.transact((tx) => {
    tx.run(
      `INSERT INTO projects (id, owner_id, name, canonical_path, base_branch, allowed_roots_json, verification_plan_json, worktree_prepare_argv_json, created_at, updated_at)
       VALUES (?, 'owner:default', 'Zeta Product', '/tmp/zeta', 'main', '[]', '{}', '[]', ?, ?)`,
      projectId, now, now,
    );
  });
  const texts = [
    "Do not edit attempt-policy.ts without its tests.",
    "Run src/core/lib/check before merging.",
    "Do not skip T3 verification.",
    "Do not repeat the mistake of Work #12.",
    "Always rebuild Zeta Product before release.",
    "設定.xml を確認する",
    "Update README.rst when behavior changes.",
    "Check config/settings before deploying.",
    "Never change /etc on the host.",
    "main.c を変更する前に確認する",
    "header.h を更新する",
    "Edit a.ts first.",
    "Compile x.c again.",
    "Remove foo.longextension from the bundle.",
  ];
  await f.jobs.enqueue(f.workId, null, projectId, texts.map((rule_text, i) => lesson("rule_candidate", { lesson: `specific ${i}`, rule_text })));
  await f.pipeline.processPending();
  assert.equal(f.db.get("SELECT COUNT(*) AS n FROM rule_proposals").n, 0);
  const saved = await pagesText(join(f.vault, "projects"));
  for (const text of texts) assert.ok(saved.includes(`- ${text}`), `${text} is in the Project knowledge`);
  assert.equal(JSON.parse(f.row().result_json).rule_proposal_ids.length, 0);
});
