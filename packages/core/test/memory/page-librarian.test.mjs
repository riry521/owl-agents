import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { MemoryIndex } from "../../dist/memory/memory-index.js";
import { PageLibrarian } from "../../dist/memory/page-librarian.js";
import { bodySha256, parsePage } from "../../dist/memory/page-format.js";
import { newLinesOf } from "../../dist/memory/page-integration.js";
import { itemsOf } from "../../dist/memory/page-operations.js";
import { PageRouter } from "../../dist/memory/page-router.js";

const PID = "01HZZZZZZZZZZZZZZZZZZZZZZP";
const PID2 = "01HZZZZZZZZZZZZZZZZZZZZZZQ";
const NOW = new Date("2026-10-05T03:00:00Z");
const MODEL = { provider: "claude", model: "claude-haiku-4-5-20251001", effort: "low" };
const NEW = "<!-- owl:new 2026-10-03 W9 -->";
const FM = (id, title, { hash = "", pid = PID, status = "active" } = {}) => `---\nid: ${id}\ntype: theme\ntitle: ${title}\nsummary: ${title}の要約\nscope: project\nproject_id: ${pid}\nstatus: ${status}\nintegrated_hash: ${hash}\nintegrated_at: ${hash ? "2026-10-01T00:00:00Z" : ""}\ncreated: 2026-09-20\nupdated: 2026-10-01\n---\n`;
const BODY = (title, { facts = [], pitfalls = [] } = {}) => `# ${title}\n\n## 概要\n${title}の概要。\n\n## 決まりごと\n${facts.length ? facts.join("\n") : "（なし）"}\n\n## 落とし穴\n${pitfalls.length ? pitfalls.join("\n") : "（なし）"}\n\n## 手順\n（なし）\n\n## 関連ページ\n（なし）\n\n## 更新履歴\n- 2026-09-28 W812 新規作成\n`;
const page = (id, title, opts = {}, integrated = false) => {
  const body = BODY(title, opts);
  const meta = { pid: opts.pid ?? PID, status: opts.status ?? "active" };
  return FM(id, title, { ...meta, hash: integrated ? bodySha256(`${FM(id, title, meta)}${body}`) : "" }) + body;
};

const PATH_A = "projects/kotori/テスト.md";
const PATH_B = "projects/kotori/ビルド.md";
const PATH_D = "projects/kotori/古い話.md";
const PATH_E = "projects/kotori/眠り.md";
const PATH_F = "projects/other/別件.md";
const ID = (c) => `01HZZZZZZZZZZZZZZZZZZZZZZ${c}`;

const FIXTURE = () => ({
  [PATH_A]: page(ID("A"), "テスト", {
    facts: ["- 日時は注入する（W1）", "- 日付は注入する（W2）"],
    pitfalls: [`- 新しい落とし穴（W9） ${NEW}`, "- 古い手順は src/old.ts を使う（W5）", "- ビルドへ移す行（W3）", "- 切り出す行（W4）", "- 切り出す行その二（W6）", "- tmp を共有しない（W10）"],
  }),
  [PATH_B]: page(ID("B"), "ビルド", { pitfalls: ["- ビルドの行（W20）"] }, true),
  [PATH_D]: page(ID("D"), "古い話", { pitfalls: ["- 古い話（W30）"] }, true),
  [PATH_E]: page(ID("E"), "眠り", { pitfalls: ["- 眠っている話（W31）"], status: "dormant" }, true),
  [PATH_F]: page(ID("F"), "別件", { pitfalls: ["- tmp を共有しない（W11）"], pid: PID2 }, true),
});

function setup(files, { propose, dormant = [], repo, wrapRouter, options = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "owl-page-librarian-"));
  const vault = join(root, "vault");
  const dataDir = join(root, "data");
  mkdirSync(vault, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  for (const [rel, text] of Object.entries(files)) { mkdirSync(dirname(join(vault, rel)), { recursive: true }); writeFileSync(join(vault, rel), text); }
  const storage = { isAvailable: () => true, activeDir: () => vault, withRead: async (op) => op(), status: () => ({ available: true, dir: vault, since: null }) };
  const index = new MemoryIndex({ dataDir, storage, watch: false });
  const calls = [];
  const otherScopeCalls = [];
  const state = { propose };
  const librarian = new PageLibrarian({
    vault: { isAvailable: () => true, activeDir: () => vault, withWrite: (fn) => fn() },
    dataDir,
    index: { refresh: () => index.refreshChanged(), listPages: (query) => index.listPages(query) },
    // One request per scope: the stubs of these tests answer for the scope of PATH_A, and the other scopes' requests get no operations (and are kept apart in `otherScopeCalls`).
    propose: async (request) => {
      if (PATH_A in files && !request.scope_pages.paths.includes(PATH_A) && request.conversations.length === 0 && request.clippings.length === 0) { otherScopeCalls.push(request); return { ok: true, output: { operations: [] } }; }
      calls.push(request);
      return state.propose(request);
    },
    router: (wrapRouter ?? ((r) => r))(new PageRouter({ knowledgeDir: () => vault, withWrite: (fn) => fn(), now: () => NOW })),
    model: () => MODEL,
    dormantCandidates: async () => dormant.map((path) => ({ path })),
    workExists: (n) => n < 100,
    conversationExists: () => true,
    pathMissing: (_project, path) => (repo ? (existsSync(join(repo, path)) ? "exists" : "missing") : "unavailable"),
    now: () => NOW,
    logger: { warn: () => undefined },
    ...options,
  });
  const read = (rel) => readFileSync(join(vault, rel), "utf8");
  const ref = (path, section, index_ = 0) => ({ page: path, section, h: itemsOf(read(path)).find((s) => s.section === section).items[index_].h });
  return {
    root, vault, dataDir, index, librarian, calls, otherScopeCalls, read, ref, state,
    start: async () => { await index.start(); await index.rebuild("manual"); },
    cleanup: async () => { await index.stop(); rmSync(root, { recursive: true, force: true }); },
  };
}

let runSeq = 0;
const runId = () => `01HRUN${String(++runSeq).padStart(20, "0")}`;
const ok = (operations) => ({ ok: true, output: { operations }, usage: { input_tokens: 10, output_tokens: 10 } });

test("one run does intake, merge, move, retire, dormant, reactivate, link, split and promote_common from operation JSON", async () => {
  const repo = mkdtempSync(join(tmpdir(), "owl-librarian-repo-"));
  const t = setup(FIXTURE(), { dormant: [PATH_D], repo, propose: () => ok([]) });
  try {
    await t.start();
    const r = (path, section, i) => t.ref(path, section, i);
    const proposal = ok([
      { op: "move", item: r(PATH_A, "落とし穴", 0), to: { page: PATH_A, section: "落とし穴" } },
      { op: "merge", items: [r(PATH_A, "決まりごと", 0), r(PATH_A, "決まりごと", 1)], into: { page: PATH_A, section: "決まりごと" }, text: "日時と日付は注入する" },
      { op: "move", item: r(PATH_A, "落とし穴", 2), to: { page: PATH_B, section: "落とし穴" } },
      { op: "retire", item: r(PATH_A, "落とし穴", 1), reason: "missing_path", evidence: { paths: ["src/old.ts"] } },
      { op: "split", page: PATH_A, new_title: "切り出し", new_summary: "切り出しの要約", items: [r(PATH_A, "落とし穴", 3), r(PATH_A, "落とし穴", 4)], relation: "切り出し" },
      { op: "promote_common", items: [r(PATH_A, "落とし穴", 5), r(PATH_F, "落とし穴", 0)], to: { title: "tmp の共有", section: "落とし穴" } },
      { op: "link", from: PATH_B, to: PATH_D, relation: "関連" },
      { op: "dormant", page: PATH_D },
      { op: "reactivate", page: PATH_E },
    ]);
    t.state.propose = (request) => {
      const counts = Object.fromEntries(request.pages.map((p) => [p.path, p.new_lines]));
      assert.equal(counts[PATH_A], 1, JSON.stringify(counts));
      assert.equal(counts[PATH_B], 0);
      assert.deepEqual(newLinesOf(t.read(PATH_A)), [{ section: "落とし穴", text: "- 新しい落とし穴（W9）", work_label: "W9" }]);
      return proposal;
    };
    const report = await t.librarian.run({ run_id: runId(), mode: "nightly" });
    assert.equal(report.error, undefined, JSON.stringify(report));
    assert.deepEqual(report.rejected, [], JSON.stringify(report.rejected));
    assert.equal(report.applied, 9);
    assert.equal(t.calls.length, 1);
    assert.equal(t.otherScopeCalls.length, 1);
    assert.equal(report.llm_calls, 2);

    const a = t.read(PATH_A);
    assert.ok(!a.includes("owl:new"), "the owl:new mark is gone");
    assert.ok(a.includes("- 新しい落とし穴（W9）"), "the intaken line stays");
    assert.ok(a.includes("日時と日付は注入する"));
    assert.ok(!a.includes("src/old.ts"));
    assert.ok(!a.includes("ビルドへ移す行"));
    assert.ok(t.read(PATH_B).includes("ビルドへ移す行（W3）"));
    assert.ok(!a.includes("切り出す行（W4）"));
    assert.ok(readFileSync(join(t.vault, "projects/kotori/切り出し.md"), "utf8").includes("切り出す行（W4）"));
    const common = [...new Set(report.pages.map((p) => p.path))].find((p) => p.startsWith("common/"));
    assert.ok(common && t.read(common).includes("tmp を共有しない"));
    assert.equal(parsePage(t.read(PATH_D)).frontmatter.status, "dormant");
    assert.equal(parsePage(t.read(PATH_E)).frontmatter.status, "active");
    assert.ok(t.read(PATH_B).includes("[[古い話]]"));
    // every theme page without a new line is stamped, so nothing is pending afterwards
    assert.equal(parsePage(a).frontmatter.integrated_hash, bodySha256(a));
    assert.equal(report.remaining, 0);
    await t.index.refreshChanged();
    assert.equal(t.index.pendingIntegration(10).length, 0);
  } finally { await t.cleanup(); rmSync(repo, { recursive: true, force: true }); }
});

test("the model is asked for operations only: full text is rejected and every page stays as it was", async () => {
  const files = FIXTURE();
  const t = setup(files, { propose: () => ({ ok: true, output: { pages: [{ path: PATH_A, title: "テスト", summary: "s", body: "## 概要\n全部書き換え\n" }] } }) });
  try {
    await t.start();
    for (const output of [
      { pages: [{ path: PATH_A, body: "x" }] },
      { operations: [], body: "## 概要\nx" },
      { rewrite: "x", operations: [] },
      "plain text",
    ]) {
      t.state.propose = () => ({ ok: true, output });
      const report = await t.librarian.run({ run_id: runId(), mode: "manual" });
      assert.ok(report.error, JSON.stringify(output));
      assert.deepEqual(report.pages, []);
      for (const [rel, text] of Object.entries(files)) assert.equal(t.read(rel), text);
    }
    assert.equal(t.librarian.integrationFailed().length, 1);
    t.state.propose = () => ok([]);
    await t.librarian.run({ run_id: runId(), mode: "manual" });
    assert.equal(t.librarian.integrationFailed().length, 0);
  } finally { await t.cleanup(); }
});

test("confirm drops only the owl:new marks of the named new lines and the run is not a failure", async () => {
  const mark = (s) => `${s} ${NEW}`;
  const text = page(ID("A"), "テスト", { pitfalls: [mark("- 確認する行（W9）"), mark("- 確認しない行（W9）"), "- 古い行（W5）"] }, false);
  const t = setup({ [PATH_A]: text }, { propose: () => ok([]) });
  try {
    await t.start();
    t.state.propose = () => ok([{ op: "confirm", items: [t.ref(PATH_A, "落とし穴", 0)] }]);
    const report = await t.librarian.run({ run_id: runId(), mode: "manual" });
    assert.deepEqual(report.rejected, []);
    assert.equal(report.applied, 1);
    assert.notEqual(report.stop_reason, "no_progress");
    assert.notEqual(report.stop_reason, "error");
    const after = t.read(PATH_A);
    assert.ok(after.includes("- 確認する行（W9）\n"), "the line stays");
    assert.ok(!after.includes(`確認する行（W9） ${NEW}`), "its mark is gone");
    assert.ok(after.includes(`- 確認しない行（W9） ${NEW}`), "an unnamed new line keeps its mark");

    // A line without a mark is rejected and the page stays as it was.
    const before = t.read(PATH_A);
    t.state.propose = () => ok([{ op: "confirm", items: [t.ref(PATH_A, "落とし穴", 2)] }]);
    const rejected = await t.librarian.run({ run_id: runId(), mode: "manual" });
    assert.equal(rejected.rejected.length, 1);
    assert.equal(t.read(PATH_A), before);
  } finally { await t.cleanup(); }
});

test("a model failure is recorded, nothing is written, and three in a row surface in health", async () => {
  const files = FIXTURE();
  const t = setup(files, { propose: () => ({ ok: false, error: "model_unavailable" }) });
  try {
    await t.start();
    for (let i = 0; i < 3; i += 1) {
      const report = await t.librarian.run({ run_id: runId(), mode: "nightly" });
      assert.equal(report.error, "model_unavailable");
    }
    assert.equal(t.librarian.integrationFailed().length, 1);
    for (const [rel, text] of Object.entries(files)) assert.equal(t.read(rel), text);
  } finally { await t.cleanup(); }
});

const CONV = "conversations/2026-10/2026-10-05-1.md";
const CLIP = "clippings/oauth.md";
const conversation = (extraction = "pending") => `---\nid: ${ID("C")}\ntype: conversation-log\ntitle: 会話 2026-10-05-1\nconversation_id: c1\nsession_id: s1\ncompaction_index: 1\nprovider: claude\nmodel: m\ncause: auto\nsummary_source: provider\nextraction: ${extraction}\nproject_id: ${PID}\ncreated: 2026-10-05\n---\n# 会話 2026-10-05-1\n\n## 話したこと\n- （司書待ち）\n\n## 決まったこと\n- （司書待ち）\n\n## 学んだこと\n- （司書待ち）\n\n## 反映先\n- （司書待ち）\n\n## 原文\n- 認証は PKCE を使うと決めた。tmp は共有しないと分かった。\n`;
const clipping = (usage) => `---\nid: ${ID("K")}\ntype: clipping\ntitle: 認証フローの種類\nsource_url: https://example.com/oauth\nretrieved_at: 2026-10-03T05:00:00Z\nretrieved_by: research-recorder\nproject_ids: [${PID}]\nsummary: OAuth の認証フローの違い。\ntags: [x]\ncreated: 2026-10-03\n---\n# 認証フローの種類\n\n## 出典\n- URL: https://example.com/oauth\n- 取得: 2026-10-03（research-recorder、W812）\n\n## 要点\n- 認証コードフローは PKCE と組み合わせる\n\n${usage}## 関係する Project\n- [[projects/kotori/_index|ことり家計簿 の目次]] — 参考\n`;
const EXTRA = () => ({ ...FIXTURE(), [CONV]: conversation(), [CLIP]: clipping("") });

test("a conversation edited while its lines are routed is rejected and the theme pages are restored", async () => {
  let vaultDir = null;
  const wrapRouter = (r) => ({ route: async (input) => { const out = await r.route(input); writeFileSync(join(vaultDir, CONV), `${conversation()}- 追記\n`); return out; } });
  const t = setup(EXTRA(), { propose: () => ok([]), wrapRouter });
  vaultDir = t.vault;
  try {
    await t.start();
    const fixtureThemes = () => Object.keys(FIXTURE()).map((f) => t.read(f)).join("\0");
    const themes = fixtureThemes();
    t.state.propose = () => ok([{ op: "take_conversation", conversation: CONV, h: bodySha256(t.read(CONV)), items: [{ kind: "fact", text: "新しい事実" }] }]);
    const report = await t.librarian.run({ run_id: runId(), mode: "manual" });
    assert.equal(report.applied, 0);
    assert.equal(report.rejected[0].code, "hash_mismatch");
    // the re-check just before the write also reports the page, the field and both hash prefixes
    const d = report.rejected[0].detail;
    assert.deepEqual([d.page, d.section, d.h_given, d.h_checked], [CONV, "extraction", bodySha256(conversation()).slice(0, 8), bodySha256(t.read(CONV)).slice(0, 8)]);
    assert.ok(!JSON.stringify(d).includes("追記"));
    assert.equal(fixtureThemes(), themes);
  } finally { await t.cleanup(); }
});

test("a clipping directory swapped for a symlink out of the vault is refused and the outside file is unchanged", async () => {
  const t = setup(EXTRA(), { propose: () => ok([]) });
  try {
    await t.start();
    const outsideDir = join(t.vault, "..", "outside-clippings");
    mkdirSync(outsideDir);
    writeFileSync(join(outsideDir, "oauth.md"), clipping(""));
    t.state.propose = () => {
      rmSync(join(t.vault, "clippings"), { recursive: true });
      symlinkSync(outsideDir, join(t.vault, "clippings"));
      return ok([{ op: "set_usage", clipping: CLIP, h: bodySha256(clipping("")), text: "x" }]);
    };
    const report = await t.librarian.run({ run_id: runId(), mode: "manual" });
    assert.equal(report.applied, 0);
    assert.equal(report.rejected[0].code, "unknown_page");
    assert.equal(readFileSync(join(outsideDir, "oauth.md"), "utf8"), clipping(""));
  } finally { await t.cleanup(); }
});

test("a page path written with 「・」 resolves to the page stored with 「-」 instead of unknown_page", async () => {
  const dashed = "projects/kotori/テスト-検証.md";
  const t = setup({ ...FIXTURE(), [dashed]: page(ID("G"), "テスト・検証", {}, true) }, { propose: () => ok([]) });
  try {
    await t.start();
    t.state.propose = () => ok([{ op: "split", page: PATH_A, into: "projects/kotori/テスト・検証.md", items: [t.ref(PATH_A, "落とし穴", 3)], relation: "切り出し" }]);
    const report = await t.librarian.run({ run_id: runId(), mode: "nightly" });
    assert.deepEqual(report.rejected, []);
    assert.ok(t.read(dashed).includes("切り出す行"));
  } finally { await t.cleanup(); }
});
