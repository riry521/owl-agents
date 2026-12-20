import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ConversationLogWriter } from "../../dist/memory/conversation-log-writer.js";
import { assertValidPage, parsePage } from "../../dist/memory/page-format.js";
import { PageRouter } from "../../dist/memory/page-router.js";

const NOW = new Date("2030-01-02T03:04:05.000Z");

const FIELD_SUMMARY = [
  "# 題名は捨てる", "", "## 話したこと", "- 圧縮の要約の扱い", "- 継続中: 想起の閾値", "",
  "## 決まったこと", "- 会話の記録は conversations/ に置く（会話2030-01-01-1）", "",
  "## 学んだこと", "- [落とし穴] 要約の指示は自動圧縮に効かない", "- [事実] Codex の要約は読めない", "- [手順] 司書へ回す", "",
  "## 反映先", "- なし",
].join("\n");

function vaultOf(t) {
  const root = mkdtempSync(join(tmpdir(), "owl-conversation-log-"));
  const vault = join(root, "vault");
  mkdirSync(vault, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const withWrite = async (fn) => fn();
  const router = new PageRouter({ knowledgeDir: () => vault, withWrite, now: () => NOW });
  // A fake model that fails when called: the writer must not depend on any AI.
  const model = { calls: 0, call() { this.calls += 1; throw new Error("the model must not be called"); } };
  const writer = new ConversationLogWriter({ knowledgeDir: () => vault, withWrite, router, project: () => null, now: () => NOW });
  const write = (summary) => writer.write({
    sessionId: "s1", conversationId: "c1", cause: "auto", summary, transcriptPath: null, provider: "anthropic", model: "m", index: 1,
  });
  return { root, vault, write, model };
}


test("a 4-field summary becomes a conversation-log page and its decisions and learnings go to a theme page with owl:new", async (t) => {
  const { vault, write, model } = vaultOf(t);
  const result = await write(FIELD_SUMMARY);
  assert.equal(result.path, "conversations/2030-01/2030-01-02-1.md");
  assert.equal(result.extraction, "program");
  assert.equal(model.calls, 0);
  const text = readFileSync(join(vault, result.path), "utf8");
  assertValidPage(text);
  const page = parsePage(text);
  assert.equal(page.frontmatter.type, "conversation-log");
  assert.equal(page.frontmatter.extraction, "program");
  assert.deepEqual(page.sections.map((s) => s.heading), ["話したこと", "決まったこと", "学んだこと", "反映先"]);
  assert.ok(page.sections[2].lines.includes("- [手順] 司書へ回す"), "the log keeps every line as written");
  assert.ok(page.sections[3].lines.some((l) => l.includes("反映なし: 手順は司書へ")));

  const theme = readFileSync(join(vault, "common", "その他の注意.md"), "utf8");
  assert.match(theme, /- 会話の記録は conversations\/ に置く（会話2030-01-02-1） <!-- owl:new 2030-01-02 会話2030-01-02-1 -->/u);
  assert.match(theme, /- 要約の指示は自動圧縮に効かない（会話2030-01-02-1） <!-- owl:new /u);
  assert.match(theme, /- Codex の要約は読めない（会話2030-01-02-1） <!-- owl:new /u);
  assert.ok(!theme.includes("司書へ回す"), "procedure marks are not sent");
  assert.equal(result.routed.length, 3);
  assert.ok(page.sections[3].lines.filter((l) => l.startsWith("- [[")).length === 3);
});
