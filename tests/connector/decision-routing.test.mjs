import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { classifyIntent, createDecisionButtonId } from "../../packages/plugin-sdk/dist/shared/index.js";
import { CoreRequestError } from "../../packages/plugin-sdk/dist/index.js";
import { SlackConnector } from "../../packages/connector-slack/dist/index.js";
import { DiscordConnector, downloadAttachment } from "../../packages/connector-discord/dist/index.js";

const DECISION_ID = "01ARZ3NDEKTSV4RRFFQ6DECIS1";
const freeTextDecision = { id: DECISION_ID, options: [], allow_free_text: true };
const optionDecision = {
  id: "01ARZ3NDEKTSV4RRFFQ6DECIS2",
  options: [{ key: "approve", label: "承認" }, { key: "reject", label: "却下" }],
  allow_free_text: true,
};

// --- Fix 2: free-text answers must be explicit -------------------------------

test("ordinary short messages are NOT hijacked as the answer to the single open free-text Decision", () => {
  for (const text of ["ありがとう", "了解、あとでやる", "READMEも更新しておいて", "明日の予定は"]) {
    const intent = classifyIntent({ text }, [freeTextDecision]);
    assert.equal(intent.kind, "conversation", `"${text}" should reach the Advisor`);
    assert.equal(intent.text, text);
  }
});

test("an explicit answer prefix routes free text to the single open Decision and strips the prefix", () => {
  const cases = [
    ["回答: 本番に適用してOK", "本番に適用してOK"],
    ["回答：本番に適用してOK", "本番に適用してOK"],
    ["answer: go ahead", "go ahead"],
    ["Answer:go ahead", "go ahead"],
  ];
  for (const [text, answer] of cases) {
    const intent = classifyIntent({ text }, [freeTextDecision]);
    assert.deepEqual(intent, { kind: "decision_answer", decisionId: DECISION_ID, answer, optionKey: null, optionLabel: null }, text);
  }
});

test("an explicit answer prefix still matches option keys/labels exactly", () => {
  const intent = classifyIntent({ text: "回答: 承認" }, [optionDecision]);
  assert.deepEqual(intent, { kind: "decision_answer", decisionId: optionDecision.id, answer: "承認", optionKey: "approve", optionLabel: "承認" });
});

test("a bare option label with no explicit answer prefix reaches the Advisor as ordinary conversation", () => {
  const intent = classifyIntent({ text: "承認" }, [optionDecision]);
  assert.equal(intent.kind, "conversation");
  assert.equal(intent.text, "承認");
});

test("prefixed free text is not routed when the target Decision is ambiguous or free text is not allowed", () => {
  // Several open and no id: ask which one instead of silently reaching the Advisor.
  const ambiguous = classifyIntent({ text: "回答: 進めて" }, [freeTextDecision, { ...optionDecision }]);
  assert.equal(ambiguous.kind, "decision_clarification");
  assert.match(ambiguous.text, /DECIS1/u);
  assert.match(ambiguous.text, /DECIS2/u);
  assert.match(ambiguous.text, /回答 <ID>: 内容/u);
  const closed = classifyIntent({ text: "回答: 進めて" }, [{ ...freeTextDecision, allow_free_text: false }]);
  assert.equal(closed.kind, "decision_clarification");
});

test("an empty explicit answer is not submitted", () => {
  const intent = classifyIntent({ text: "回答:   " }, [freeTextDecision]);
  assert.notEqual(intent.kind, "decision_answer");
});

// --- Fix 4: button answers always send source_message_id ---------------------

test("Slack button answer sends source_message_id: null when the payload has no message", async () => {
  const connector = new SlackConnector({
    botToken: "xoxb-button-source-test",
    appToken: "xapp-button-source-test",
    conversationChannelId: "C-CONVERSATION",
    notificationChannelId: "C-NOTIFICATIONS",
    coreApiBase: "http://127.0.0.1:1/api/v1",
    accountId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
  });
  connector.fetchPendingDecisions = async () => [optionDecision];
  const requests = [];
  connector.core.request = async (path, init) => { requests.push({ path, init }); return {}; };
  connector.core.language = async () => "ja";
  connector.web = { chat: { postMessage: async () => ({ ok: true }) } };

  await connector.handleInteraction({
    type: "block_actions",
    actions: [{ action_id: createDecisionButtonId(optionDecision.id, 0), value: "approve" }],
    user: { id: "U1" },
    channel: { id: "C-NOTIFICATIONS" },
  });

  assert.equal(requests.length, 1);
  const payload = JSON.parse(JSON.stringify(requests[0].init.body)).payload;
  assert.ok(Object.hasOwn(payload, "source_message_id"), "source_message_id must survive JSON serialization");
  assert.equal(payload.source_message_id, null);
  assert.equal(payload.option_key, "approve");
});

test("Discord button answer sends source_message_id: null when the interaction message is missing", async () => {
  const connector = new DiscordConnector({
    botToken: "discord-button-source-test",
    conversationChannelId: "D-CONVERSATION",
    notificationChannelId: "D-NOTIFICATIONS",
    coreApiBase: "http://127.0.0.1:1/api/v1",
    accountId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
  });
  connector.fetchPendingDecisions = async () => [optionDecision];
  const requests = [];
  connector.core.request = async (path, init) => { requests.push({ path, init }); return {}; };
  connector.core.language = async () => "ja";
  const interaction = {
    isButton: () => true,
    channelId: "D-NOTIFICATIONS",
    customId: createDecisionButtonId(optionDecision.id, 1),
    message: undefined,
    deferred: false,
    replied: false,
    deferReply: async () => { interaction.deferred = true; },
    editReply: async () => {},
    reply: async () => {},
  };
  await connector.handleButtonInteraction(interaction);
  assert.equal(requests.length, 1);
  const payload = JSON.parse(JSON.stringify(requests[0].init.body)).payload;
  assert.ok(Object.hasOwn(payload, "source_message_id"));
  assert.equal(payload.source_message_id, null);
  assert.equal(payload.option_key, "reject");
});

// --- Button and text-answer submissions use a deterministic idempotency key,
// and a settled Decision is reported as "already answered" instead of an error. ----

test("Slack: clicking the same button twice reuses the same idempotency_key and expected_version", async () => {
  const versionedDecision = { ...optionDecision, state_version: 3 };
  const connector = new SlackConnector({
    botToken: "xoxb-idem-test",
    appToken: "xapp-idem-test",
    conversationChannelId: "C-CONVERSATION",
    notificationChannelId: "C-NOTIFICATIONS",
    coreApiBase: "http://127.0.0.1:1/api/v1",
    accountId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
  });
  connector.fetchPendingDecisions = async () => [versionedDecision];
  const requests = [];
  connector.core.request = async (path, init) => { requests.push({ path, init }); return {}; };
  connector.core.language = async () => "ja";
  connector.web = { chat: { postMessage: async () => ({ ok: true }) } };

  const interaction = {
    type: "block_actions",
    actions: [{ action_id: createDecisionButtonId(versionedDecision.id, 0), value: "approve" }],
    user: { id: "U1" },
    channel: { id: "C-NOTIFICATIONS" },
    message: { ts: "1700000005.000" },
  };
  await connector.handleInteraction(interaction);
  await connector.handleInteraction(interaction);

  assert.equal(requests.length, 2);
  assert.equal(requests[0].init.body.idempotency_key, requests[1].init.body.idempotency_key);
  assert.equal(requests[0].init.body.expected_version, 3);
  assert.equal(requests[1].init.body.expected_version, 3);
});

test("Slack: a button click on an already-settled Decision replies 'already answered' instead of an error", async () => {
  const connector = new SlackConnector({
    botToken: "xoxb-settled-test",
    appToken: "xapp-settled-test",
    conversationChannelId: "C-CONVERSATION",
    notificationChannelId: "C-NOTIFICATIONS",
    coreApiBase: "http://127.0.0.1:1/api/v1",
    accountId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
  });
  connector.fetchPendingDecisions = async () => [optionDecision];
  connector.core.request = async () => {
    throw new CoreRequestError(409, "decision_already_resolved", "already resolved");
  };
  connector.core.language = async () => "ja";
  const posts = [];
  connector.web = { chat: { postMessage: async (message) => { posts.push(message); return { ok: true }; } } };

  await connector.handleInteraction({
    type: "block_actions",
    actions: [{ action_id: createDecisionButtonId(optionDecision.id, 0), value: "approve" }],
    user: { id: "U1" },
    channel: { id: "C-NOTIFICATIONS" },
  });

  assert.equal(posts.length, 1);
  assert.match(posts[0].text, /承認/u);
  assert.match(posts[0].text, /回答済み/u);
});

test("Discord: replying twice with the same message id reuses the same idempotency_key", async () => {
  const versionedDecision = { ...optionDecision, state_version: 7 };
  const connector = new DiscordConnector({
    botToken: "discord-idem-test",
    conversationChannelId: "D-CONVERSATION",
    notificationChannelId: "D-NOTIFICATIONS",
    coreApiBase: "http://127.0.0.1:1/api/v1",
    accountId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
  });
  connector.fetchPendingDecisions = async () => [versionedDecision];
  const requests = [];
  connector.core.request = async (path, init) => { requests.push({ path, init }); return {}; };
  connector.core.language = async () => "ja";
  connector.sendNativeMessage = async () => {};

  const message = { id: "M-DUP-1", author: { id: "U1", bot: false }, content: "回答: 承認", channelId: "D-CONVERSATION", attachments: new Map() };
  await connector.handleMessage(message);
  await connector.handleMessage(message);

  assert.equal(requests.length, 2);
  assert.equal(requests[0].init.body.idempotency_key, requests[1].init.body.idempotency_key);
  assert.equal(requests[0].init.body.expected_version, 7);
});

test("Discord: a button click on an already-settled Decision replies 'already answered' instead of an error", async () => {
  const connector = new DiscordConnector({
    botToken: "discord-settled-test",
    conversationChannelId: "D-CONVERSATION",
    notificationChannelId: "D-NOTIFICATIONS",
    coreApiBase: "http://127.0.0.1:1/api/v1",
    accountId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
  });
  connector.fetchPendingDecisions = async () => [optionDecision];
  connector.core.request = async () => {
    throw new CoreRequestError(409, "version_conflict", "version conflict");
  };
  connector.core.language = async () => "ja";
  const replies = [];
  const interaction = {
    isButton: () => true,
    channelId: "D-NOTIFICATIONS",
    customId: createDecisionButtonId(optionDecision.id, 1),
    message: { id: "M1" },
    deferred: false,
    replied: false,
    deferReply: async () => { interaction.deferred = true; },
    editReply: async (opts) => { replies.push(opts); },
    reply: async () => {},
  };
  await connector.handleButtonInteraction(interaction);

  assert.equal(replies.length, 1);
  assert.match(replies[0].content, /却下/u);
  assert.match(replies[0].content, /回答済み/u);
});

test("status_query only for explicit status commands and short status questions", () => {
  for (const text of ["進捗は？", "状況どう？", "ステータス教えて", "/status"]) {
    assert.equal(classifyIntent({ text }, []).kind, "status_query", text);
  }
  for (const text of [
    "ops-dash の UI がスマホで web アプリとして使おうと上がステータスバーに隠れたりして崩れる",
    "ステータスバーが崩れる",
    "進捗画面が表示されない",
    "状況一覧のレイアウトがずれる",
  ]) {
    assert.notEqual(classifyIntent({ text }, []).kind, "status_query", text);
  }
});

// --- A connector failure names the side it came from: Slack / Discord or Owl --

const discordJs = createRequire(new URL("../../packages/connector-discord/package.json", import.meta.url))("discord.js");

const sdkError = (code, message) => Object.assign(new Error(message), { code });
const notReadyError = () => sdkError("slack_socket_mode_no_reply_received_error", "Failed to send a WebSocket message as the client is not ready");

function slackForErrors() {
  const connector = new SlackConnector({
    botToken: "xoxb-error-source-test",
    appToken: "xapp-error-source-test",
    conversationChannelId: "C-CONVERSATION",
    notificationChannelId: "C-NOTIFICATIONS",
    coreApiBase: "http://127.0.0.1:1/api/v1",
    accountId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
  });
  const posts = [];
  connector.core.language = async () => "ja";
  connector.web = { chat: { postMessage: async (message) => { posts.push(message.text); return { ok: true }; } } };
  return { connector, posts };
}

function muteConsole(t) {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
}

test("Slack SDK failures are reported as Slack's, not as a failure to reach Owl", async (t) => {
  muteConsole(t);
  for (const error of [notReadyError(), sdkError("slack_webapi_request_error", "A request error occurred: read ECONNRESET")]) {
    const { connector, posts } = slackForErrors();
    await connector.reportEventError(error);
    await connector.reportMessageError("C-CONVERSATION", error);
    assert.equal(posts.length, 2);
    for (const text of posts) assert.match(text, /^⚠ Slackへ接続できませんでした/u);
  }
});

test("a failed request to Owl is still reported as a failure to reach Owl", async (t) => {
  muteConsole(t);
  const { connector, posts } = slackForErrors();
  // The real CoreClient against a closed port: the error is the one production sees.
  const refused = await connector.core.request("/decisions").then(() => assert.fail("Core must be unreachable"), (error) => error);
  assert.equal(refused.code, "ECONNREFUSED");
  await connector.reportEventError(sdkError("ECONNRESET", "read ECONNRESET"));
  await connector.reportMessageError("C-CONVERSATION", sdkError("ECONNRESET", "socket hang up"));
  assert.equal(posts.length, 2);
  for (const text of posts) assert.match(text, /^⚠ Owlへ接続できませんでした/u);
  await connector.reportMessageError("C-CONVERSATION", refused);
  assert.match(posts[2], /^⚠ Owl(?:へ接続できませんでした|の処理に失敗しました)/u);
});

test("Discord SDK and network failures are reported as Discord's, Owl failures as Owl's", async (t) => {
  muteConsole(t);
  const connector = new DiscordConnector({
    botToken: "discord-error-source-test",
    conversationChannelId: "D-CONVERSATION",
    notificationChannelId: "D-NOTIFICATIONS",
    coreApiBase: "http://127.0.0.1:1/api/v1",
    accountId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
  });
  connector.core.language = async () => "ja";
  const posts = [];
  const message = { channel: { isTextBased: () => true, send: async ({ content }) => { posts.push(content); } } };
  const discordErrors = [
    new discordJs.DiscordAPIError({ code: 50013, message: "Missing Permissions" }, 50013, 403, "POST", "https://discord.invalid", {}),
    new discordJs.HTTPError(503, "Service Unavailable", "POST", "https://discord.invalid", {}),
    new TypeError("fetch failed"),
    sdkError("UND_ERR_CONNECT_TIMEOUT", "Connect Timeout Error"),
  ];
  const dir = await mkdtemp(join(tmpdir(), "owl-error-source-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.mock.method(globalThis, "fetch", async () => new Response("", { status: 503 }));
  discordErrors.push(await downloadAttachment({ id: "A1", name: "a.txt", url: "https://discord.invalid/a.txt" }, dir)
    .then(() => assert.fail("the download must fail"), (error) => error));
  for (const error of discordErrors) await connector.reportMessageError(message, error);
  assert.equal(posts.length, discordErrors.length);
  for (const text of posts) assert.match(text, /^⚠ Discord(?:へ|の)/u);

  posts.length = 0;
  await connector.reportMessageError(message, new CoreRequestError(500, "internal_error", "boom"));
  await connector.reportMessageError(message, sdkError("ECONNRESET", "read ECONNRESET"));
  assert.match(posts[0], /^⚠ Owlの処理に失敗しました/u);
  assert.match(posts[1], /^⚠ Owlへ接続できませんでした/u);
});

/** Core at its HTTP boundary: the open Decisions close once answered. Records every write. */
async function fakeCore(t) {
  const core = { open: [], writes: [], failInbound: false };
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const path = new URL(request.url, "http://core").pathname.replace("/api/v1", "");
      let status = 200;
      let body = { data: {} };
      if (request.method === "POST") {
        core.writes.push({ path, body: JSON.parse(Buffer.concat(chunks).toString()) });
        if (path.endsWith("/answer")) core.open = [];
        if (path === "/inbound/messages" && core.failInbound) {
          status = 500;
          body = { error: { code: "internal_error", message: "boom" } };
        }
      } else if (path === "/decisions") body = { data: core.open, cursor: null, has_more: false };
      else if (path === "/settings/language") body = { data: { language: "ja" } };
      else if (path === "/advisor/channel-bindings") body = { data: { bindings: [] } };
      else if (path === "/events") body = { data: { events: [], cursor: "0", has_more: false } };
      else { status = 404; body = { error: { code: "not_found", message: path } }; }
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  core.apiBase = `http://127.0.0.1:${server.address().port}/api/v1`;
  return core;
}

test("Slack: a failed ack is only logged, a message or button press is handled once, and Slack's redelivery is skipped", async (t) => {
  muteConsole(t);
  const core = await fakeCore(t);
  const connector = new SlackConnector({
    botToken: "xoxb-ack-test",
    appToken: "xapp-ack-test",
    conversationChannelId: "C-CONVERSATION",
    notificationChannelId: "C-NOTIFICATIONS",
    coreApiBase: core.apiBase,
    accountId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
  });
  // Only Slack's two clients are replaced; the connector and its CoreClient run as they are.
  const posts = [];
  const handlers = {};
  connector.web = { chat: { postMessage: async (message) => { posts.push(message.text); return { ok: true }; } } };
  connector.socket = { on: (name, handler) => { handlers[name] = handler; }, start: async () => {}, disconnect: async () => {} };
  await connector.start();
  t.after(() => connector.stop());
  const failedAck = async () => { throw notReadyError(); };
  const ack = async () => {};
  const event = { channel: "C-CONVERSATION", user: "U1", text: "hello", ts: "1.000001" };
  /** The writes and posts since the last call. */
  const output = () => ({ writes: core.writes.splice(0).map(({ path }) => path), posts: posts.splice(0) });
  const answered = `/decisions/${optionDecision.id}/answer`;

  // The bot's own notification arrives as an event too.
  await handlers.message({ event: { ...event, bot_id: "B1" }, ack: failedAck });
  assert.deepEqual(output(), { writes: [], posts: [] });

  for (const delivery of [failedAck, failedAck, ack]) await handlers.message({ event, ack: delivery });
  assert.equal(core.writes[0].body.text, "hello");
  assert.deepEqual(output(), { writes: ["/inbound/messages"], posts: [] });

  core.open = [optionDecision];
  const typed = { ...event, text: "回答: 承認", ts: "2.000001" };
  for (const delivery of [failedAck, ack]) await handlers.message({ event: typed, ack: delivery });
  assert.equal(core.writes[0].body.payload.option_key, "approve");
  let result = output();
  assert.deepEqual(result.writes, [answered]);
  assert.equal(result.posts.length, 1);
  assert.match(result.posts[0], /受け付けました/u);

  core.open = [optionDecision];
  const press = {
    type: "block_actions",
    trigger_id: "T1",
    actions: [{ action_id: createDecisionButtonId(optionDecision.id, 0), value: "approve" }],
    user: { id: "U1" },
    channel: { id: "C-NOTIFICATIONS" },
    message: { ts: "3.000001" },
  };
  for (const delivery of [failedAck, failedAck, ack]) await handlers.interactive({ body: press, ack: delivery });
  assert.equal(core.writes[0].body.payload.option_key, "approve");
  result = output();
  assert.deepEqual(result.writes, [answered]);
  assert.equal(result.posts.length, 1);
  assert.match(result.posts[0], /承認/u);
  assert.doesNotMatch(result.posts[0], /⚠/u);

  // A message whose handling failed is taken again when Slack redelivers it.
  core.failInbound = true;
  await handlers.message({ event: { ...event, ts: "4.000001" }, ack: failedAck });
  core.failInbound = false;
  await handlers.message({ event: { ...event, ts: "4.000001" }, ack });
  result = output();
  assert.deepEqual(result.writes, ["/inbound/messages", "/inbound/messages"]);
  assert.equal(result.posts.length, 1);
  assert.match(result.posts[0], /^⚠ Owlの処理に失敗しました/u);

  // So is a failed button press: the first one finds no open Decision.
  const retried = { ...press, trigger_id: "T2" };
  await handlers.interactive({ body: retried, ack: failedAck });
  core.open = [optionDecision];
  await handlers.interactive({ body: retried, ack });
  result = output();
  assert.deepEqual(result.writes, [answered]);
  assert.equal(result.posts.length, 2);
  assert.match(result.posts[0], /^⚠ /u);
  assert.doesNotMatch(result.posts[1], /⚠/u);
});
