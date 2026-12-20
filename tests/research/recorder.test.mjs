import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { tempDir } from "../helpers/temp.mjs";

import { KnowledgeBase, ResearchRecorder, extractResearchKeyPoints } from "../../packages/core/dist/index.js";

async function setup(t, options = {}) {
  const root = await tempDir(t, "owl-research-recorder-");
  const knowledge = new KnowledgeBase(root);
  await knowledge.ensureDirectories();
  let currentTime = new Date("2026-09-28T01:02:03.000Z");
  const recorder = new ResearchRecorder({
    knowledge,
    isEnabled: options.isEnabled ?? (() => true),
    language: options.language ?? (() => "ja"),
    now: options.now ?? (() => currentTime),
    ...(options.maxQueue === undefined ? {} : { maxQueue: options.maxQueue }),
    ...(options.sourceLinkLimit === undefined ? {} : { sourceLinkLimit: options.sourceLinkLimit }),
  });
  return { knowledge, recorder, setNow: (time) => { currentTime = new Date(time); } };
}

function capture(url = "https://docs.example.test/guide", content = "# Guide\n\n- This is a sufficiently long key point for the research note.\n\nThe reference explains useful behavior for callers.") {
  return { tool: "WebFetch", url, query: null, prompt: "Explain the guide", title: "Guide", content, links: [], http_status: 200, is_error: false };
}

test("records source attribution and extracted key points", async (t) => {
  const { recorder, knowledge } = await setup(t);

  const result = await recorder.record(capture(), { role: "worker", work_id: "work-7", work_title: "Research: \"quoted\"\npassword: fake-password-value", task_id: "task-2", agent_run_id: "run-3" });

  assert.equal(result.status, "saved");
  assert.equal(result.created, true);
  assert.match(result.path, /^research\/docs-example-test-guide-[a-f0-9]{8}\.md$/u);
  const note = await readFile(join(knowledge.knowledgeDir, result.path), "utf8");
  for (const field of ["url: https://docs.example.test/guide", "title: Guide", "summary:", "researched_at: 2026-09-28T01:02:03.000Z", "first_researched_at: 2026-09-28T01:02:03.000Z", "agent_role: worker", "work_id: work-7", "work_title: Research: \"quoted\" password: [REDACTED]", "task_id: task-2", "status: active"]) {
    assert.ok(note.includes(field), `missing ${field}`);
  }
  assert.match(note, /query: ""/u);
  assert.match(note, /conversation_id: ""/u);
  assert.match(note, /## 要点\n- This is a sufficiently long key point/u);
  assert.match(note, /- Work: work-7 — Research: "quoted" password: \[REDACTED\]/u);
  assert.doesNotMatch(note, /fake-password-value/u);
  assert.match(note, /調査ロール: worker/u);
  assert.match(note, /- 調査日: 2026-09-28T01:02:03\.000Z/u);
  assert.deepEqual(extractResearchKeyPoints("A regular sentence that should lose to extracted bullets.\n# H\n```\n- ignored code item long enough\n```\n- This bullet has enough useful content."), ["This bullet has enough useful content."]);
  assert.deepEqual(extractResearchKeyPoints("The first sentence has more than twenty useful characters. The second sentence also contains enough useful characters. The third sentence is another sufficiently useful point. A fourth sentence should be ignored."), [
    "The first sentence has more than twenty useful characters.",
    "The second sentence also contains enough useful characters.",
    "The third sentence is another sufficiently useful point.",
  ]);
  const clippedPoint = extractResearchKeyPoints(`- ${"x".repeat(220)}`)[0];
  assert.equal(Array.from(clippedPoint).length, 200);
  assert.ok(clippedPoint.endsWith("…"));
});

test("filters unsafe and secret-heavy captures without persisting them", async (t) => {
  const { recorder, knowledge } = await setup(t);
  const unsafe = await recorder.record(capture("https://localhost/private"), { role: "worker" });
  const login = await recorder.record(capture("https://docs.example.test/login"), { role: "worker" });
  const secrets = await recorder.record(capture(undefined, "password: fake-password-value\n".repeat(6)), { role: "worker" });

  assert.deepEqual(unsafe, { status: "skipped", reason: "private_host" });
  assert.deepEqual(login, { status: "skipped", reason: "auth_page" });
  assert.deepEqual(secrets, { status: "skipped", reason: "secret_heavy" });
  assert.deepEqual(await readdir(join(knowledge.knowledgeDir, "research")), []);
});

test("redacts isolated secrets and rejects captures dominated by secret values", async (t) => {
  const { recorder, knowledge } = await setup(t);
  const safeContent = `This guide contains password: fake-password-value in an example. ${"It documents public API behavior for callers. ".repeat(8)}`;
  const saved = await recorder.record(capture(undefined, safeContent), { role: "worker" });
  const note = await readFile(join(knowledge.knowledgeDir, saved.path), "utf8");

  assert.equal(saved.status, "saved");
  assert.doesNotMatch(note, /fake-password-value/u);
  assert.match(note, /\[REDACTED\]/u);
  assert.deepEqual(await recorder.record(capture(undefined, "password: fake-password-value and little else"), { role: "worker" }), {
    status: "skipped", reason: "secret_heavy",
  });
});

test("WebSearch omits private source links and paragraphs containing private URLs", async (t) => {
  const { recorder, knowledge } = await setup(t, { language: () => "en" });
  const result = await recorder.record({
    tool: "WebSearch", url: null, query: "public research", prompt: null, title: null,
    content: [
      "Local result http://localhost/admin contains PRIVATE_LOCAL_MARKER and must never be saved.",
      "Private result https://192.168.1.25/secret contains PRIVATE_IP_MARKER and must never be saved.",
      "Public guide https://example.test/guide describes useful public behavior for readers.",
    ].join("\n\n"),
    links: [
      { title: "Local page", url: "http://localhost/admin" },
      { title: "Private page", url: "https://192.168.1.25/secret" },
      { title: "Public guide", url: "https://example.test/guide" },
    ],
    http_status: null, is_error: false,
  }, { role: "reviewer" });

  assert.equal(result.status, "saved");
  const note = await readFile(join(knowledge.knowledgeDir, result.path), "utf8");
  assert.match(note, /Public guide https:\/\/example\.test\/guide/u);
  assert.doesNotMatch(note, /localhost|192\.168|PRIVATE_LOCAL_MARKER|PRIVATE_IP_MARKER|Local page|Private page/u);
  assert.equal((await readdir(join(knowledge.knowledgeDir, "research"))).length, 1);
});

test("does not save a WebSearch result whose matching excerpt is an authentication page", async (t) => {
  const { recorder, knowledge } = await setup(t);
  const result = await recorder.record({
    tool: "WebSearch", url: null, query: "account help", prompt: null, title: null,
    content: "Account help: Please sign in with your password. PRIVATE_AUTH_MARKER",
    links: [{ title: "Account help", url: "https://example.test/help" }],
    http_status: null, is_error: false,
  }, { role: "advisor" });

  assert.deepEqual(result, { status: "skipped", reason: "empty_content" });
  assert.deepEqual(await readdir(join(knowledge.knowledgeDir, "research")), []);
});

test("WebFetch does not store the fetched body, only key points", async (t) => {
  const { recorder, knowledge } = await setup(t);
  const result = await recorder.record({
    tool: "WebFetch", url: "https://example.test/page", query: null, prompt: "read", title: "Page",
    content: Array.from({ length: 8 }, (_, i) => `Paragraph ${i + 1} gives useful detail for readers of this page.`).join("\n\n") + "\n\nUNIQUE_BODY_MARK_91731 is buried deep inside the body text of the fetched page.",
    links: [], http_status: 200, is_error: false,
  }, { role: "advisor" });
  assert.equal(result.status, "saved");
  const note = await readFile(join(knowledge.knowledgeDir, result.path), "utf8");
  assert.match(note, /## 要点/u);
  assert.doesNotMatch(note, /## 抜粋|UNIQUE_BODY_MARK_91731/u);
});
