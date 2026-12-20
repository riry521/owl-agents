import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { repoRoot } from "../helpers/paths.mjs";
import { tempDir } from "../helpers/temp.mjs";

const CONVERSATION = "conv-1";

function responded(sequence, origin, extra = {}) {
  return {
    sequence,
    type: "advisor.responded",
    payload: { conversation_id: CONVERSATION, origin, ...extra },
  };
}

/** Runs `owl advisor` against baseUrl's port, feeding stdinText, and resolves with the exit status and output. */
async function runAdvisor(t, port, stdinText, args = []) {
  const dataDir = await tempDir(t, "owl-cli-advisor-");
  writeFileSync(join(dataDir, "owl-server.json"), JSON.stringify({ pid: process.pid, bind: "127.0.0.1", port }));
  const child = spawn(process.execPath, ["apps/server/dist/cli.js", "advisor", ...args], {
    cwd: repoRoot,
    env: { ...process.env, OWL_DATA_DIR: dataDir, OWL_LANG: "en", OWL_API_TOKEN: "" },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.stdin.end(stdinText);
  const status = await new Promise((resolve) => child.on("close", resolve));
  return { status, stdout, stderr };
}

/**
 * Stub Owl API. `history` is the existing event log; onMessage(ref, push) runs when a message is posted and
 * may push new events (sequence numbers continue after the history).
 */
async function startStub(t, history, onMessage = () => {}) {
  const events = [...history];
  const requests = [];
  const posted = [];
  const push = (event) => events.push({ ...event, sequence: events.length ? events[events.length - 1].sequence + 1 : 1 });
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://stub");
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      requests.push(`${request.method} ${url.pathname}${url.search}`);
      let data;
      if (url.pathname === "/api/v1/advisor/conversation/active") {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ conversation_id: CONVERSATION }));
        return;
      } else if (url.pathname === "/api/v1/events") {
        const limit = Number(url.searchParams.get("limit"));
        if (url.searchParams.get("order") === "desc") data = { events: events.slice(-limit).reverse() };
        else {
          const after = Number(url.searchParams.get("after"));
          data = { events: events.filter((event) => event.sequence > after).slice(0, limit) };
        }
        // The real API returns the oldest page for after=0; a cursor taken from it would be stale.
      } else if (url.pathname === "/api/v1/messages") {
        posted.push(JSON.parse(body).text);
        onMessage(JSON.parse(body).origin, push);
        data = { message_id: "m1" };
      }
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(data ? { data } : { error: "not found" }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  return { port: server.address().port, requests, posted };
}

test("owl advisor ignores older replies of the same conversation and prints only the reply to its own message, for a codex-style provider too", async (t) => {
  // Old events fill the first page; the cursor must come from the newest event instead.
  const history = Array.from({ length: 5 }, (_, index) => responded(index + 1, { channel: "terminal", ref: "terminal:old" }, { reply: "OLD REPLY" }));
  const stub = await startStub(t, history, (origin, push) => {
    assert.equal(origin.channel, "terminal");
    assert.match(origin.ref, /^terminal:.+/u);
    push(responded(0, { channel: "slack", ref: origin.ref }, { reply: "SLACK REPLY" }));
    push(responded(0, { channel: "web" }, { reply: "WEB REPLY" }));
    push(responded(0, { channel: "terminal", ref: "terminal:other" }, { reply: "OTHER TERMINAL REPLY" }));
    push(responded(0, origin, { reply: "MY REPLY", provider: "claude", model: "claude-sonnet" }));
  });
  const result = await runAdvisor(t, stub.port, "hello\n");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Thinking\.\.\./u);
  assert.match(result.stdout, /MY REPLY/u);
  assert.doesNotMatch(result.stdout, /OLD REPLY|SLACK REPLY|WEB REPLY|OTHER TERMINAL REPLY/u);
  assert.ok(stub.requests.some((line) => line.includes("/events?order=desc&limit=1")), stub.requests.join("\n"));
  {
    const stub = await startStub(t, [], (origin, push) => {
      push(responded(0, origin, { reply: "MY REPLY", provider: "codex", model: "gpt-5" }));
    });
    const result = await runAdvisor(t, stub.port, "hello\n");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /MY REPLY/u);
  }
});
