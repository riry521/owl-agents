import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { NoopGitGateway } from "../../packages/core/dist/index.js";
import { FakeClock } from "../helpers/clock.mjs";
import { createTestCore } from "../helpers/core.mjs";
import { createFakeGh, label, rawIssue, user } from "../helpers/fake-gh.mjs";

const T0 = new Date(Date.UTC(2026, 5, 1, 10, 0, 0));
const minutes = (n) => new Date(T0.getTime() + n * 60_000);
const iso = (date) => date.toISOString().replace(/\.\d{3}Z$/u, "Z");
const REPO = "octocat/Hello-World";

const worth = () => ({
  ok: true,
  judgment: { worth_fixing: true, reason: "直す価値がある", duplicate_of_work_id: null, duplicate_reason: null, work: { title: "GitHub の Issue", summary: "原因を調べて直す", size: "normal" } },
});

/** A Core with automatic Work creation on, a fake clock, a fake gh and a judgment stub that records its requests. */
async function setup(t, { github = {}, ...coreOptions } = {}) {
  const calls = [];
  const gh = createFakeGh({ repo: REPO });
  const clock = new FakeClock(T0);
  const { root, db, core } = await createTestCore(t, {
    git: new NoopGitGateway(),
    version: "auto-work-github",
    agentRunner: { runAutoWorkJudgment: async (request) => { calls.push(request); return worth(); } },
    autoWork: { clock, gh },
    ...coreOptions,
  }, { prefix: "owl-auto-work-github-" });
  const directory = join(root, "rules", "auto-work");
  await mkdir(join(directory, "projects"), { recursive: true });
  await writeFile(join(directory, "defaults.json"), await readFile(new URL("../../rules/auto-work/defaults.json", import.meta.url), "utf8"));
  await writeFile(join(directory, "projects", "proj1.json"), JSON.stringify({ github: { repo: REPO, poll_minutes: 1440, ...github } }));
  const now = T0.toISOString();
  await db.createWriteLane().transact((tx) => {
    tx.run("INSERT OR IGNORE INTO owners (id, display_name, created_at, updated_at) VALUES ('owner:default', 'owner:default', ?, ?)", now, now);
    tx.run(
      `INSERT INTO projects (id, owner_id, name, canonical_path, base_branch, allowed_roots_json,
         verification_plan_json, worktree_prepare_argv_json, created_at, updated_at)
       VALUES ('proj1', 'owner:default', 'Project 1', ?, 'main', '[]', '[]', '[]', ?, ?)`,
      join(root, "proj1"), now, now,
    );
    tx.run(
      `INSERT INTO settings (key, owner_id, schema_version, value_json, updated_at) VALUES ('auto_work', 'owner:default', '1.0.0', ?, ?)`,
      JSON.stringify({ schema_version: "1.0.0", version: 1, enabled: true, projects: { proj1: { enabled: true } } }), now,
    );
  });
  await core.start();
  const poll = () => core.autoWork.runAutoWorkNow("github", "proj1");
  const events = () => db.all("SELECT * FROM auto_work_events ORDER BY created_at, id");
  const works = () => db.all("SELECT * FROM works ORDER BY created_at, id");
  return { db, core, clock, gh, calls, poll, events, works };
}

/** An Issue created at `minute` after T0, by `login` unless said otherwise. */
const issue = (minute, overrides = {}) => rawIssue({ created_at: iso(minutes(minute)), updated_at: iso(minutes(minute)), ...overrides });

test("an Issue from an allowed author becomes a draft Work and is told about it on GitHub", async (t) => {
  const { clock, gh, calls, poll, events, works } = await setup(t, { github: { owl_url: "http://owl.example" } });
  gh.state.issues.push(issue(5, { number: 7, id: 71, title: "ログインできない", body: "押しても反応しない" }));
  await clock.advanceTo(minutes(10));
  await poll();

  const [work] = works();
  assert.equal(work.state, "memo");
  const [event] = events();
  assert.equal(event.verdict, "created");
  assert.equal(event.action, "draft");
  assert.equal(event.github_repo, REPO);
  assert.equal(event.github_issue_number, 7);
  assert.equal(event.work_id, work.id);
  assert.equal(calls.length, 1);

  assert.equal(gh.state.posted.length, 1);
  const comment = gh.state.calls.find((call) => call.args[0] === "issue");
  assert.deepEqual(comment.args.slice(0, 2), ["issue", "comment"]);
  assert.ok(comment.args.includes("--body-file"));
  assert.equal(comment.stdin, gh.state.posted[0].body);
  assert.match(gh.state.posted[0].body, /下書き/u);
  assert.equal(gh.state.posted[0].number, 7);
  assert.match(event.github_comment_url, /^https:\/\/github\.com\/octocat\/Hello-World\/issues\/7#issuecomment-/u);
});

test("authors who are not allowed, Bots and Issues without the required label are unauthorized and the judge is not called", async (t) => {
  const { clock, gh, calls, poll, events, works } = await setup(t, { github: { allowed_users: ["octocat", "hubot"], require_labels: ["owl"] } });
  gh.state.issues.push(issue(1, { number: 1, id: 1, user: user("stranger"), labels: [label("owl")], title: "秘密の題名", body: "秘密の本文" }));
  gh.state.issues.push(issue(2, { number: 2, id: 2, user: user("hubot", "Bot"), labels: [label("owl")], title: "bot の題名", body: "bot の本文" }));
  gh.state.issues.push(issue(3, { number: 3, id: 3, user: user("octocat"), labels: [label("bug")], title: "ラベル違い", body: "ラベル違いの本文" }));
  await clock.advanceTo(minutes(10));
  await poll();

  const list = events();
  const refused = list.filter((event) => event.github_issue_number !== null);
  assert.equal(refused.length, 3);
  for (const event of refused) {
    assert.equal(event.verdict, "unauthorized");
    assert.equal(event.title, "");
    assert.equal(event.detail, "");
  }
  assert.equal(calls.length, 0);
  assert.equal(works().length, 0);
  assert.equal(gh.state.posted.length, 0);
});

test("a finished Work is reported with the pull request found by branch name, and the URL is kept", async (t) => {
  const { clock, gh, core, poll, events } = await setup(t);
  gh.state.issues.push(issue(5, { number: 7, id: 71 }));
  await clock.advanceTo(minutes(10));
  await poll();
  const [created] = events();
  const prUrl = `https://github.com/${REPO}/pull/21`;
  gh.state.prs.push({ number: 21, url: prUrl, head: `owl/work/${created.work_id}/work` });

  await core.autoWork.onWorkFinished(created.work_id, "completed");

  const list = gh.state.calls.find((call) => call.args[0] === "pr" && call.args[1] === "list");
  assert.ok(list, "gh pr list was called");
  assert.equal(list.args[list.args.indexOf("--head") + 1], `owl/work/${created.work_id}/work`);
  const finished = gh.state.posted.at(-1);
  assert.equal(finished.number, 7);
  assert.ok(finished.body.includes(prUrl));
  const [event] = events();
  assert.equal(event.github_pr_url, prUrl);
  assert.notEqual(event.finished_notified_at, null);

  const before = gh.state.posted.length;
  await core.autoWork.onWorkFinished(created.work_id, "completed");
  assert.equal(gh.state.posted.length, before, "a Work is reported once");
});

test("a report that fails is retried: finished_notified_at stays empty", async (t) => {
  const { clock, gh, core, poll, events } = await setup(t);
  gh.state.issues.push(issue(5, { number: 7, id: 71 }));
  await clock.advanceTo(minutes(10));
  await poll();
  const [created] = events();
  gh.state.fail.pr_list = 1;
  await assert.rejects(core.autoWork.onWorkFinished(created.work_id, "completed"));
  assert.equal(events()[0].finished_notified_at, null);
  await core.autoWork.onWorkFinished(created.work_id, "completed");
  assert.notEqual(events()[0].finished_notified_at, null);
});

test("fetching again with an earlier since does not make the same item twice (even when the Issue changed), and since is the previous since minus the margin", async (t) => {
  const { clock, gh, calls, poll, events, works } = await setup(t);
  gh.state.issues.push(issue(5, { number: 7, id: 71 }));
  await clock.advanceTo(minutes(10));
  await poll();
  await clock.advanceTo(minutes(20));
  await poll();

  assert.equal(events().length, 1);
  assert.equal(works().length, 1);
  assert.equal(calls.length, 1);
  const [first, second] = gh.sinceOf("issues");
  assert.equal(first, iso(new Date(minutes(10).getTime() - 24 * 3_600_000 - 120_000)), "the first poll looks back initial_lookback_hours");
  // The second poll starts where the first one began (minute 10) minus since_margin_seconds.
  assert.equal(second, iso(new Date(minutes(10).getTime() - 120_000)));
  assert.equal(gh.state.issues.length, 1);

  // An Issue that changes after it was handled is not made into a second Work.
  gh.state.issues[0] = { ...gh.state.issues[0], updated_at: iso(minutes(22)), body: "追記" };
  await clock.advanceTo(minutes(30));
  await poll();
  assert.equal(works().length, 1);
  assert.equal(events().length, 1);
});

