import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { MemoryService } from "../../dist/memory/memory-service.js";
import { estimatePageTokens } from "../../dist/memory/page-format.js";

const fixture = (kind) => readFileSync(new URL(`./fixtures/pages/${kind}.md`, import.meta.url), "utf8");
const PROJECT = "01HZZZZZZZZZZZZZZZZZZZZZZP";
const ctx = (over = {}) => ({ caller: "worker", agent_run_id: "run-1", work_id: null, task_id: null, project_id: PROJECT, ...over });
/** The fixture theme under another title and id. */
const theme = (title, n) => fixture("theme").replace(/^id: \w{25}\w$/mu, `id: 01HZZZZZZZZZZZZZZZZZZZZZZ${n}`).replaceAll("テストの落とし穴", title);

async function setup({ available = true, extra = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "owl-service-pages-"));
  const vault = join(root, "vault");
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { recursive: true });
  const write = (rel, text) => { mkdirSync(dirname(join(vault, rel)), { recursive: true }); writeFileSync(join(vault, rel), text); };
  for (const [i, title] of ["第一", "第二", "第三", "第四"].entries()) write(`projects/kotori/${title}.md`, theme(title, String(i + 1)));
  write("projects/kotori/_index.md", fixture("project-index"));
  write("works/2026-10/W815-月末.md", fixture("work-log"));
  write("materials/common/構想.md", "---\ntype: theme\ntitle: 構想\n---\n馬の予測方式の作り替え\n");
  write("materials/projects/kotori/メモ.md", "馬の予測方式のメモ\n");
  write("research/2026-10-01-日付.md", fixture("clipping"));
  write("research/2026-10-02-長い資料.md", fixture("clipping").replace(/^id: \w{25}\w$/mu, "id: 01HZZZZZZZZZZZZZZZZZZZZZZD").replace("バンドルサイズは最大で 10 倍違う", "日付の扱いに関する長い説明。".repeat(400)));
  const storage = {
    isAvailable: () => available, activeDir: () => vault, withRead: async (op) => op(),
    status: () => ({ available, dir: vault, since: null }),
  };
  const service = new MemoryService({
    dataDir, storage, embedder: { enabled: false, canEmbed: () => false, health: () => ({}), stop: async () => {} }, indexOptions: { watch: false },
    mode: () => "pages", ...extra,
  });
  await service.start();
  await service.reindex({ mode: "full" });
  return { service, vault, root, cleanup: async () => { await service.stop(); rmSync(root, { recursive: true, force: true }); } };
}

test("a Worker's 4th theme page is refused with an outline; reopening an opened page is free", async () => {
  const t = await setup();
  try {
    for (const title of ["第一", "第二", "第三"]) {
      const out = await t.service.page({ page: title }, ctx());
      assert.equal(out.found, true, title);
    }
    assert.equal((await t.service.page({ page: "第一" }, ctx())).found, true);
    const refused = await t.service.page({ page: "第四" }, ctx());
    assert.equal(refused.error, "page_budget_exceeded");
    assert.ok(refused.outline.some((s) => s.section === "落とし穴" && s.lines > 0));
    assert.equal(refused.budget.pages_limit, 3);
    // Another run starts from zero.
    assert.equal((await t.service.page({ page: "第四" }, ctx({ agent_run_id: "run-2" }))).found, true);
  } finally { await t.cleanup(); }
});

test("search covers clippings, adds work logs on request, and stays within 5 items and 800 tokens", async () => {
  const t = await setup();
  try {
    const clippings = await t.service.searchPages({ query: "日付" }, ctx());
    assert.ok(clippings.items.length > 0);
    assert.ok(clippings.items.every((i) => i.path.startsWith("research/")));
    assert.ok(clippings.items.length <= 5);
    assert.ok(estimatePageTokens(JSON.stringify(clippings)) <= 800);
    const withLogs = await t.service.searchPages({ query: "月末", include_work_log: true }, ctx({ agent_run_id: "run-3" }));
    assert.ok(withLogs.items.some((i) => i.path.startsWith("works/")));
    const without = await t.service.searchPages({ query: "月末" }, ctx({ agent_run_id: "run-4" }));
    assert.ok(without.items.every((i) => !i.path.startsWith("works/")));
    // Worker: 2 searches per run.
    await t.service.searchPages({ query: "日付" }, ctx({ agent_run_id: "run-5" }));
    await t.service.searchPages({ query: "日付" }, ctx({ agent_run_id: "run-5" }));
    assert.equal((await t.service.searchPages({ query: "日付" }, ctx({ agent_run_id: "run-5" }))).error, "search_budget_exceeded");
  } finally { await t.cleanup(); }
});
