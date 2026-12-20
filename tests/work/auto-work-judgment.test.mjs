import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { Core, NoopGitGateway } from "../../packages/core/dist/index.js";
import { FakeClock } from "../helpers/clock.mjs";
import { createTestCore } from "../helpers/core.mjs";
import { waitFor } from "../helpers/wait.mjs";

const T0 = new Date(2026, 5, 1, 10, 0, 0);
const minutes = (n) => new Date(T0.getTime() + n * 60_000);

const worth = (extra = {}) => ({
  ok: true,
  judgment: { worth_fixing: true, reason: "直す価値がある", duplicate_of_work_id: null, duplicate_reason: null, work: { title: "自動 Work", summary: "原因を調べて直す", size: "normal" }, ...extra },
});

function signal(overrides = {}) {
  return {
    source: "scheduled_check",
    project_id: "proj1",
    kind: "nightly_test_failed",
    title: "夜間テストが失敗した",
    detail: "tests/foo.test.mjs が落ちた",
    dedupe: { kind: "id", value: "nightly:1" },
    occurred_at: T0.toISOString(),
    backlog_item_ids: [],
    github: null,
    failure: null,
    ...overrides,
  };
}

/** A Core with automatic Work creation on, a fake clock and a judgment stub that records its requests. */
async function setup(t, { respond = async () => worth(), local = null, project = null, enabled = true, ...coreOptions } = {}) {
  const calls = [];
  const runAutoWorkJudgment = async (request) => {
    calls.push(request);
    return respond(request, calls.length);
  };
  const clock = new FakeClock(T0);
  const { root, db, core } = await createTestCore(t, {
    git: new NoopGitGateway(),
    version: "auto-work-judgment",
    agentRunner: { runAutoWorkJudgment },
    // gh is never the real one in tests: a GitHub signal here would otherwise comment on a real repository.
    autoWork: { clock, gh: async () => ({ exit_code: 1, stdout: "", stderr: "gh is not available in this test", timed_out: false, stdout_truncated: false }) },
    ...coreOptions,
  }, { prefix: "owl-auto-work-judgment-" });
  const directory = join(root, "rules", "auto-work");
  await mkdir(join(directory, "projects"), { recursive: true });
  await writeFile(join(directory, "defaults.json"), await readFile(new URL("../../rules/auto-work/defaults.json", import.meta.url), "utf8"));
  if (local) await writeFile(join(directory, "local.json"), JSON.stringify(local));
  if (project) await writeFile(join(directory, "projects", "proj1.json"), JSON.stringify(project));
  const now = T0.toISOString();
  await db.createWriteLane().transact((tx) => {
    tx.run("INSERT OR IGNORE INTO owners (id, display_name, created_at, updated_at) VALUES ('owner:default', 'owner:default', ?, ?)", now, now);
    tx.run(
      `INSERT INTO projects (id, owner_id, name, canonical_path, base_branch, allowed_roots_json,
         verification_plan_json, worktree_prepare_argv_json, created_at, updated_at)
       VALUES ('proj1', 'owner:default', 'Project 1', ?, 'main', '[]', '[]', '[]', ?, ?)`,
      join(root, "proj1"), now, now,
    );
    if (enabled) {
      tx.run(
        `INSERT INTO settings (key, owner_id, schema_version, value_json, updated_at) VALUES ('auto_work', 'owner:default', '1.0.0', ?, ?)`,
        JSON.stringify({ schema_version: "1.0.0", version: 1, enabled: true, projects: { proj1: { enabled: true } } }), now,
      );
    }
  });
  await core.start();
  const events = () => db.all("SELECT * FROM auto_work_events ORDER BY created_at, id");
  const works = () => db.all("SELECT * FROM works ORDER BY created_at, id");
  return { root, db, core, clock, calls, events, works };
}

test("the default rule makes a memo Work with the fixed footer and asks the model set for judge_role", async (t) => {
  const { core, calls, events, works } = await setup(t);
  const result = await core.receiveAutoWorkSignal(signal());
  assert.equal(result.verdict, "created");
  const [work] = works();
  assert.equal(work.id, result.work_id);
  assert.equal(work.state, "memo");
  assert.equal(work.project_id, "proj1");
  assert.equal(work.title, "自動 Work");
  assert.match(work.summary, /^原因を調べて直す/);
  assert.match(work.summary, /---\n自動作成: 定期の見回り \/ ルール nightly-test-failed \/ 起きた時刻 .+\nきっかけ: 夜間テストが失敗した\n$/);
  const [event] = events();
  assert.equal(event.verdict, "created");
  assert.equal(event.work_id, work.id);
  assert.equal(event.action, "draft");
  assert.equal(event.rule_id, "nightly-test-failed");
  assert.equal(calls.length, 1);
  const role = core.getModelSettings().roles.find((setting) => setting.role === "manager");
  assert.deepEqual(calls[0].model, { provider: role.provider.trim().toLowerCase(), model: role.model, effort: role.effort });
});

test("a failed judgment leaves no Work, and a stage-one skip never reaches the model", async (t) => {
  const { core, calls, events, works } = await setup(t, { respond: async (_request, n) => (n === 1 ? { ok: false, error: "provider_failed:boom" } : n === 2 ? (() => { throw new Error("exploded"); })() : { ok: true, judgment: { nonsense: true } }) });
  for (const [index, expected] of ["provider_failed:boom", "exploded", /^invalid_judgment:/].entries()) {
    const result = await core.receiveAutoWorkSignal(signal({ dedupe: { kind: "id", value: `failing:${index}` } }));
    assert.equal(result.verdict, "judge_failed");
    const reason = events().find((event) => event.id === result.event_id).verdict_reason;
    if (typeof expected === "string") assert.equal(reason, expected); else assert.match(reason, expected);
  }
  assert.equal(works().length, 0);
  assert.equal(calls.length, 3);
  const before = calls.length;
  assert.equal((await core.receiveAutoWorkSignal(signal({ kind: "unknown_kind", source: "github" }))).verdict, "unauthorized");
  assert.equal((await core.receiveAutoWorkSignal(signal({ kind: "unknown_kind" }))).verdict, "no_rule");
  assert.equal(calls.length, before);
  assert.equal(events().length, 5);
});

test("the same signal is a duplicate while its Work is open and inside the cooldown, then creates again", async (t) => {
  const { core, clock, calls, db, works } = await setup(t);
  const first = await core.receiveAutoWorkSignal(signal());
  assert.equal(first.verdict, "created");
  const again = await core.receiveAutoWorkSignal(signal());
  assert.equal(again.verdict, "duplicate");
  assert.equal(calls.length, 1);
  assert.equal(db.get("SELECT duplicate_of_work_id AS id FROM auto_work_events WHERE id = ?", again.event_id).id, first.work_id);

  await db.createWriteLane().transact((tx) => tx.run("UPDATE works SET state = 'completed' WHERE id = ?", first.work_id));
  await clock.advanceTo(minutes(60));
  assert.equal((await core.receiveAutoWorkSignal(signal())).verdict, "duplicate");
  assert.equal(calls.length, 1);

  await clock.advanceTo(new Date(T0.getTime() + 25 * 3_600_000));
  assert.equal((await core.receiveAutoWorkSignal(signal())).verdict, "created");
  assert.equal(works().length, 2);
});

test("max_works_per_day stops creation until the day that starts at day_start_time", async (t) => {
  const { core, clock, calls, works } = await setup(t, { local: { limits: { max_works_per_day: 1, day_start_time: "04:00" } } });
  const next = (n) => signal({ dedupe: { kind: "id", value: `n:${n}` } });
  assert.equal((await core.receiveAutoWorkSignal(next(1))).verdict, "created");
  assert.equal((await core.receiveAutoWorkSignal(next(2))).verdict, "daily_cap");
  // 03:30 the next calendar day still belongs to the first day.
  await clock.advanceTo(new Date(2026, 5, 2, 3, 30));
  assert.equal((await core.receiveAutoWorkSignal(next(3))).verdict, "daily_cap");
  await clock.advanceTo(new Date(2026, 5, 2, 4, 0));
  assert.equal((await core.receiveAutoWorkSignal(next(4))).verdict, "created");
  assert.equal(calls.length, 2);
  assert.equal(works().length, 2);
});

test("with max_works_per_day 1 two different signals received at the same time make one Work and one daily_cap", async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { core, calls, events, works } = await setup(t, { local: { limits: { max_works_per_day: 1 } }, respond: async () => { await gate; return worth(); } });
  const both = Promise.all([
    core.receiveAutoWorkSignal(signal({ dedupe: { kind: "id", value: "x:1" } })),
    core.receiveAutoWorkSignal(signal({ dedupe: { kind: "id", value: "x:2" } })),
  ]);
  await waitFor(() => events().length === 2);
  release();
  assert.deepEqual((await both).map((result) => result.verdict).sort(), ["created", "daily_cap"]);
  assert.equal(works().length, 1);
  assert.equal(calls.length, 1);
});

const githubSignal = (overrides = {}) => signal({
  source: "github",
  kind: "issue_opened",
  title: "他人の Issue の題",
  detail: "他人の Issue の本文",
  dedupe: { kind: "id", value: "owner/repo#7" },
  github: { repo: "owner/repo", issue_number: 7, is_pull_request: false, comment_id: null, author: "Some-User", author_is_bot: false, labels: [], url: "https://example.test/7", updated_at: T0.toISOString() },
  ...overrides,
});

test("an unauthorized GitHub signal is recorded without its text and without the AI", async (t) => {
  const { core, calls, events } = await setup(t);
  const result = await core.receiveAutoWorkSignal(githubSignal());
  assert.equal(result.verdict, "unauthorized");
  const [row] = events();
  assert.equal(row.title, "");
  assert.equal(row.detail, "");
  assert.equal(row.github_author, "Some-User");
  assert.equal(row.github_repo, "owner/repo");
  assert.equal(row.github_issue_number, 7);
  assert.equal(row.github_url, "https://example.test/7");
  assert.equal(calls.length, 0);
});

test("a judgment that was running when Core stopped is marked judge_failed on the next start", async (t) => {
  const first = await setup(t, { respond: () => new Promise(() => {}) });
  void first.core.receiveAutoWorkSignal(signal());
  await waitFor(() => first.events().some((event) => event.verdict === "judging"));
  await first.core.stop({ force: true });
  const second = new Core({ db: first.db, owlRoot: first.root, git: new NoopGitGateway(), version: "auto-work-judgment", agentRunner: {} });
  try {
    await second.start();
    const [row] = first.db.all("SELECT verdict, verdict_reason FROM auto_work_events");
    assert.deepEqual({ ...row }, { verdict: "judge_failed", verdict_reason: "interrupted" });
    assert.equal(first.db.all("SELECT id FROM works").length, 0);
  } finally {
    await second.stop({ force: true });
  }
});

