import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { emptyThemePage, parseHistory, renderPage } from "../../dist/memory/page-format.js";
import { applyOperations, itemsOf, parseOperationsOutput } from "../../dist/memory/page-operations.js";

const sha = (text) => createHash("sha256").update(text).digest("hex");
const P1 = "01M441EY1ZZWA4ZVH79VEFV524";
const P2 = "01M441EY1ZZWA4ZVH79VEFV525";
const ID_A = "01M441RV396PGWVD1Z8RH2GCEB";
const ID_B = "01M441RV39VR4X2CEA1G2K2P8G";
const ID_C = "01M442TQ6235E816GDMR80GBKT";

function page({ id, title, scope = "project", project = P1, sections = {} }) {
  const p = emptyThemePage({ id, title, summary: `${title}の要約`, scope, project_id: scope === "project" ? project : null, today: "2026-09-01" });
  return renderPage({ ...p, sections: p.sections.map((s) => (sections[s.heading] ? { ...s, lines: sections[s.heading] } : s)) });
}
const A_PITFALLS = ["- ★ 並列で tmp を共有しない（W10, W12）", "- 別の落とし穴（W11）", "- 古い手順は src/old.ts を使う（W5）", "- 末尾の行（W13） <!-- owl:new 2026-10-01 W13 -->"];
const A_RULES = ["- 決まりその 1（W1）", "- 決まりその 2（W2）"];
const A_STEPS = ["", "### 実行手順", "1. build", "2. test"];
const textA = page({ id: ID_A, title: "テスト実行", sections: { 決まりごと: A_RULES, 落とし穴: A_PITFALLS, 手順: A_STEPS } });
const textB = page({ id: ID_B, title: "ビルド", project: P2, sections: { 落とし穴: ["- ★ 並列で tmp を共有しない（W20）"] } });
const textC = page({ id: ID_C, title: "共有メモ", scope: "common", sections: { 決まりごと: ["- 共通の決まり（W30）"] } });
const PATH_A = "projects/owl/テスト実行.md";
const PATH_B = "projects/other/ビルド.md";
const PATH_C = "common/共有メモ.md";

const state = (extra = {}) => ({
  pages: new Map([[PATH_A, textA], [PATH_B, textB], [PATH_C, textC], ...Object.entries(extra.pages ?? {})]),
  histories: new Map(Object.entries(extra.histories ?? {})),
  pageIds: new Map([[ID_A, PATH_A], [ID_B, PATH_B], [ID_C, PATH_C]]),
});
let seq = 0;
const ctx = (over = {}) => ({
  today: "2026-10-05",
  newId: () => `01M44${String(++seq).padStart(21, "0")}`,
  workExists: (w) => w <= 100,
  pathMissing: (_page, path) => (path === "src/old.ts" ? "missing" : "exists"),
  conversationExists: () => true,
  isDormant: () => false,
  isDormantCandidate: () => true,
  titleTaken: () => false,
  ...over,
});
const item = (path, section, index) => {
  const text = path === PATH_A ? textA : path === PATH_B ? textB : textC;
  const it = itemsOf(text).find((s) => s.section === section).items[index];
  return { page: path, section, h: it.h };
};
const apply = (ops, st = state(), over = {}, opts) => applyOperations(st, ops, ctx(over), opts);

test("merge combines lines into one with the union of their W marks and keeps the originals in _history", () => {
  const r = apply([{ op: "merge", items: [item(PATH_A, "落とし穴", 0), item(PATH_A, "落とし穴", 1)], into: { page: PATH_A, section: "落とし穴" }, text: "tmp は共有せず、別の落とし穴にも注意する" }]);
  assert.deepEqual(r.rejected, []);
  const after = r.state.pages.get(PATH_A);
  assert.ok(after.includes("- ★ tmp は共有せず、別の落とし穴にも注意する（W10, W11, W12）"));
  assert.ok(!after.includes("- 別の落とし穴（W11）"));
  const history = parseHistory(r.state.histories.get("projects/owl/_history/テスト実行.md"));
  assert.equal(history.entries.length, 2);
  assert.deepEqual(history.entries.map((e) => e.reason), ["重複", "重複"]);
  assert.deepEqual(history.entries.map((e) => e.lines[0]), [A_PITFALLS[0], A_PITFALLS[1]]);
  assert.ok(history.entries[0].replaced_by.includes("tmp は共有せず"));
  assert.ok(after.includes("司書: 統合 1"));
  {
    const dup = page({ id: ID_A, title: "テスト実行", sections: { 落とし穴: ["- 同じ行（W1）", "- 同じ行（W1）", "- 別の行（W2）"] } });
    const hs = itemsOf(dup).find((s) => s.section === "落とし穴").items.map((i) => i.h);
    const ref = (h) => ({ page: PATH_A, section: "落とし穴", h });
    const r = apply([{ op: "merge", items: [ref(hs[0]), ref(hs[1])], into: { page: PATH_A, section: "落とし穴" }, text: "統合した行" }], state({ pages: { [PATH_A]: dup } }));
    assert.deepEqual(r.rejected, []);
    assert.ok(r.state.pages.get(PATH_A).includes("- 統合した行（W1）"));
    assert.ok(!r.state.pages.get(PATH_A).includes("- 同じ行"));
    assert.equal(parseHistory(r.state.histories.get("projects/owl/_history/テスト実行.md")).entries.length, 2);
  }
});

test("retire removes a line with its evidence from the body and records the section, reason, evidence and date in _history", () => {
  const r = apply([{ op: "retire", item: item(PATH_A, "落とし穴", 2), reason: "missing_path", evidence: { paths: ["src/old.ts"] } }]);
  assert.deepEqual(r.rejected, []);
  assert.ok(!r.state.pages.get(PATH_A).includes("src/old.ts"));
  const [e] = parseHistory(r.state.histories.get("projects/owl/_history/テスト実行.md")).entries;
  assert.equal(e.section, "落とし穴");
  assert.equal(e.reason, "参照先なし");
  assert.ok(e.evidence.includes("src/old.ts"));
  assert.equal(e.date, "2026-10-05");
  assert.deepEqual(e.lines, [A_PITFALLS[2]]);
  const dup = apply([{ op: "retire", item: item(PATH_B, "落とし穴", 0), reason: "duplicate", evidence: { kept: item(PATH_A, "落とし穴", 0) } }]);
  assert.deepEqual(dup.rejected, []);
  assert.ok(dup.touched.has("projects/other/_history/ビルド.md"));
});

test("restore puts a retired line back at its original position in its original section byte for byte (round trip)", () => {
  const retired = apply([{ op: "retire", item: item(PATH_A, "落とし穴", 1), reason: "missing_path", evidence: { paths: ["src/old.ts"] } }]);
  assert.deepEqual(retired.rejected, []);
  assert.ok(!retired.state.pages.get(PATH_A).includes("別の落とし穴"));
  const histPath = "projects/owl/_history/テスト実行.md";
  const entry = parseHistory(retired.state.histories.get(histPath)).entries[0];
  const back = applyOperations(retired.state, [{ op: "restore", history: histPath, entry: entry.id }], ctx());
  assert.deepEqual(back.rejected, []);
  const restored = back.state.pages.get(PATH_A);
  assert.deepEqual(itemsOf(restored).find((s) => s.section === "落とし穴").items.map((i) => i.text), A_PITFALLS);
  assert.equal(parseHistory(back.state.histories.get(histPath)).entries[0].restored, "2026-10-05");
  assert.equal(applyOperations(back.state, [{ op: "restore", history: histPath, entry: entry.id }], ctx()).rejected[0].code, "already_restored");
  assert.equal(apply([{ op: "restore", history: histPath, entry: "none" }], retired.state).rejected[0].code, "unknown_entry");
  // 手順（複数行）も往復する
  const proc = applyOperations(state(), [{ op: "retire", item: item(PATH_A, "手順", 0), reason: "missing_path", evidence: { paths: ["src/old.ts"] } }], ctx());
  const pe = parseHistory(proc.state.histories.get(histPath)).entries[0];
  assert.deepEqual(pe.lines, ["### 実行手順", "1. build", "2. test"]);
  const procBack = applyOperations(proc.state, [{ op: "restore", history: histPath, entry: pe.id }], ctx());
  assert.deepEqual(itemsOf(procBack.state.pages.get(PATH_A)).find((s) => s.section === "手順").items.map((i) => i.text), ["### 実行手順\n1. build\n2. test"]);
});

test("operations with a mismatched hash and retirements without evidence are rejected and leave the page and _history unchanged", () => {
  const histories = { "projects/owl/_history/テスト実行.md": "# 古い履歴\n\n- 2026-01-01 古い行\n" };
  const st = state({ histories });
  const snap = () => ({ pages: [...st.pages].map(([k, v]) => [k, sha(v)]), histories: [...st.histories].map(([k, v]) => [k, sha(v)]) });
  const before = snap();
  const stale = { page: PATH_A, section: "落とし穴", h: "000000000000" };
  const good = item(PATH_A, "落とし穴", 2);
  const r = apply([
    { op: "merge", items: [stale, item(PATH_A, "落とし穴", 1)], into: { page: PATH_A, section: "落とし穴" }, text: "x" },
    { op: "move", item: stale, to: { page: PATH_B, section: "落とし穴" } },
    { op: "retire", item: stale, reason: "missing_path", evidence: { paths: ["src/old.ts"] } },
    { op: "retire", item: good, reason: "missing_path", evidence: {} },
    { op: "retire", item: good, reason: "missing_path", evidence: { paths: ["src/exists.ts"] } },
    { op: "retire", item: good, reason: "contradiction", evidence: {}, replaced_by: item(PATH_A, "落とし穴", 0) },
    { op: "retire", item: good, reason: "contradiction", evidence: { works: ["W1"] }, replaced_by: item(PATH_A, "落とし穴", 0) },
    { op: "retire", item: good, reason: "duplicate", evidence: {} },
    { op: "retire", item: good, reason: "気分", evidence: { works: ["W200"] } },
    { op: "retire", item: good, reason: "missing_path", evidence: { paths: ["src/old.ts"] }, extra: 1 },
  ], st);
  assert.deepEqual(r.applied, []);
  // hardcode-check-allow whole-list-equal: 契約として固定された一覧の完全一致を確かめるため、現状の値を意図して比べている
  assert.deepEqual(r.rejected.map((x) => x.code), [
    "line_hash_mismatch", "line_hash_mismatch", "line_hash_mismatch", "retire_without_evidence", "evidence_path_exists",
    "retire_without_evidence", "evidence_work_invalid", "retire_without_evidence", "unknown_reason", "unknown_op",
  ]);
  assert.deepEqual(snap(), before);
  assert.deepEqual([...r.state.pages].map(([k, v]) => [k, sha(v)]), before.pages);
  assert.deepEqual([...r.state.histories].map(([k, v]) => [k, sha(v)]), before.histories);
  assert.equal(r.touched.size, 0);
  // 同じ項目を 2 つの操作で使えない
  const twice = apply([
    { op: "move", item: good, to: { page: PATH_A, section: "決まりごと" } },
    { op: "retire", item: good, reason: "missing_path", evidence: { paths: ["src/old.ts"] } },
  ]);
  assert.deepEqual(twice.rejected.map((x) => x.code), ["item_already_used"]);
  {
    assert.deepEqual(parseOperationsOutput('{"operations":[],"pages":[]}'), { error: "full_text_not_accepted" });
    assert.deepEqual(parseOperationsOutput({ operations: [], foo: 1 }), { error: "unexpected_key" });
    assert.deepEqual(parseOperationsOutput("nope"), { error: "invalid_json" });
    assert.deepEqual(parseOperationsOutput({ operations: [{ op: "link" }], note: "x" }), { ops: [{ op: "link" }] });
    assert.equal(apply([{ op: "move", item: item(PATH_A, "落とし穴", 1), to: { page: PATH_B, section: "落とし穴" }, line: "x" }]).rejected[0].code, "unknown_op");
    assert.equal(apply([{ op: "link", from: PATH_A, to: PATH_B, relation: "a\nb" }]).rejected[0].code, "text_has_newline");
  }
});

// The shape the model returns must not change what is applied: flat vs wrapped by name, per operation.
test("every operation applies the same when wrapped by its name, with or without a matching op, or with a differently cased op", () => {
  const retireOp = { op: "retire", item: item(PATH_A, "落とし穴", 1), reason: "missing_path", evidence: { paths: ["src/old.ts"] } };
  const retired = apply([retireOp]);
  const histPath = "projects/owl/_history/テスト実行.md";
  const entry = parseHistory(retired.state.histories.get(histPath)).entries[0];
  const cases = [
    [{ op: "merge", items: [item(PATH_A, "落とし穴", 0), item(PATH_A, "落とし穴", 1)], into: { page: PATH_A, section: "落とし穴" }, text: "まとめ" }],
    [{ op: "move", item: item(PATH_A, "落とし穴", 1), to: { page: PATH_B, section: "決まりごと" } }],
    [retireOp],
    [{ op: "dormant", page: PATH_A }, {}, { allowCoreOps: true }],
    [{ op: "reactivate", page: PATH_A }, { isDormant: () => true }],
    [{ op: "link", from: PATH_A, to: PATH_B, relation: "同じ" }],
    [{ op: "split", page: PATH_A, new_title: "古い手順", new_summary: "要約", items: [item(PATH_A, "落とし穴", 2)], relation: "切り出し" }],
    [{ op: "promote_common", items: [item(PATH_A, "落とし穴", 0), item(PATH_B, "落とし穴", 0)], to: { title: "tmp の共有", section: "落とし穴" } }],
    [{ op: "restore", history: histPath, entry: entry.id }, {}, undefined, retired.state],
  ];
  assert.equal(cases.length, 9);
  for (const [flat, over, opts, st] of cases) {
    const { op, ...fields } = flat;
    const run = (o) => {
      let n = 0; // the same ids for every run, so the written text can be compared
      const r = apply([o], st ?? state(), { ...over, newId: () => `01M44${String(++n).padStart(21, "0")}` }, opts);
      return { applied: r.applied.length, rejected: r.rejected.map((x) => x.code), pages: [...r.state.pages], histories: [...r.state.histories] };
    };
    const expected = run(flat);
    assert.equal(expected.applied, 1, op);
    for (const wrapped of [{ [op]: fields }, { op, [op]: fields }, { op: ` ${op.toUpperCase()} `, ...fields }]) assert.deepEqual(run(wrapped), expected, op);
  }
});

test("a rejection reports field names and hash prefixes, never line text", () => {
  const good = item(PATH_A, "落とし穴", 1);
  const r = apply([
    { op: "link", from: PATH_A, to: PATH_B },
    { op: "retire", item: { ...good, h: "deadbeefcafe" }, reason: "missing_path", evidence: { paths: ["src/old.ts"] } },
  ]);
  assert.deepEqual(r.rejected[0].detail, { missing: ["relation"], unknown: [] });
  const d = r.rejected[1].detail;
  assert.deepEqual([d.page, d.section, d.h_given, d.changed_earlier], [PATH_A, "落とし穴", "deadbeef", false]);
  assert.ok(d.h_checked.includes(good.h.slice(0, 8)));
  assert.ok(!JSON.stringify(r.rejected.map((x) => x.detail)).includes("別の落とし穴"));
  // the same page after an earlier operation of the run changed it
  const later = apply([
    { op: "retire", item: item(PATH_A, "落とし穴", 2), reason: "missing_path", evidence: { paths: ["src/old.ts"] } },
    { op: "move", item: { ...good, h: "deadbeefcafe" }, to: { page: PATH_B, section: "落とし穴" } },
  ]);
  assert.equal(later.rejected[0].detail.changed_earlier, true);
  {
    const a = item(PATH_A, "落とし穴", 0);
    const d = (op) => apply([op]).rejected[0].detail;
    const inRef = d({ op: "retire", item: { ...a, extra: "SECRET" }, reason: "missing_path", evidence: { paths: ["x"] } });
    assert.deepEqual(inRef.unknown, ["extra"]);
    assert.ok(!JSON.stringify(inRef).includes("SECRET"));
    assert.deepEqual(d({ op: "retire", item: a, reason: "missing_path", evidence: { paths: ["x"], bogus: "SECRET" } }).unknown, ["bogus"]);
  }
  {
    const a = item(PATH_A, "落とし穴", 0);
    const retire = (evidence) => apply([{ op: "retire", item: a, reason: "duplicate", evidence }]).rejected[0];
    const same = retire({ kept: a });
    assert.equal(same.code, "evidence_item_missing");
    assert.deepEqual(same.detail, { field: "kept", page: PATH_A, section: "落とし穴", h_given: a.h.slice(0, 8), cause: "same_as_item" });
    const gone = retire({ kept: { ...item(PATH_B, "落とし穴", 0), h: "deadbeefcafe" } });
    assert.deepEqual([gone.detail.field, gone.detail.cause, gone.detail.h_given], ["kept", "line_hash_mismatch", "deadbeef"]);
  }
});
