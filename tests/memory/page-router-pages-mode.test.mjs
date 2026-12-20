import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { createUlid } from "../../packages/db/dist/index.js";
import { PageRouter } from "../../packages/core/dist/memory/page-router.js";
import { emptyThemePage, parsePage, renderPage } from "../../packages/core/dist/memory/page-format.js";
import { tempDir } from "../helpers/temp.mjs";

const PROJECT_ID = createUlid();
const NOW = () => new Date("2026-10-03T00:00:00Z");
const passthrough = (fn) => fn();
const source = (n) => ({ work_number: n, work_id: null, actor: "final-manager" });

async function vault(t) {
  const root = await tempDir(t, "owl-page-router-");
  const router = new PageRouter({ knowledgeDir: () => root, withWrite: passthrough, projectName: () => "Demo", now: NOW });
  return { root, router };
}

async function projectDir(root) {
  const [slug] = await readdir(join(root, "projects"));
  return join(root, "projects", slug);
}

async function addTheme(root, title, extra = {}) {
  const dir = await projectDir(root);
  const page = emptyThemePage({ id: createUlid(), title, summary: `${title}の話`, scope: "project", project_id: PROJECT_ID, today: "2026-10-01" });
  const merged = { ...page, frontmatter: { ...page.frontmatter, ...extra }, frontmatter_order: [...page.frontmatter_order, ...Object.keys(extra)] };
  const path = extra.status === "archived" ? join(root, "archive") : dir;
  await mkdir(path, { recursive: true });
  await writeFile(join(path, `${title}.md`), renderPage(merged));
  return join(path, `${title}.md`);
}

const input = (kind, text, extra = {}) => ({ kind, text, project_id: PROJECT_ID, source: source(815), ...extra });
const sectionLines = (page, heading) => page.sections.find((section) => section.heading === heading)?.lines ?? [];

test("PageRouter maps kinds to sections, sends a specified theme to its page and an unspecified one to the miscellaneous-cautions page, with owl:new marks", async (t) => {
  const { root, router } = await vault(t);
  const first = await router.route(input("pitfall", "未指定の落とし穴"));
  assert.equal(first.status, "appended");
  assert.equal(first.section, "落とし穴");
  assert.match(first.page, /その他の注意/u);
  const dir = await projectDir(root);
  const files = (await readdir(dir)).sort();
  assert.deepEqual(files, ["_index.md", "その他の注意.md", "プロジェクトの構成.md"]);

  await addTheme(root, "デプロイ");
  const decision = await router.route(input("decision", "決めたこと", { theme: "デプロイ" }));
  const fact = await router.route(input("fact", "分かった事実", { theme: "デプロイ" }));
  const pit = await router.route(input("pitfall", "デプロイの罠", { theme: "デプロイ" }));
  assert.deepEqual([decision.section, fact.section, pit.section], ["決まりごと", "概要", "落とし穴"]);
  for (const result of [decision, fact, pit]) assert.match(result.page, /デプロイ/u);
  const page = parsePage(await readFile(join(dir, "デプロイ.md"), "utf8"));
  const line = sectionLines(page, "決まりごと").find((item) => item.includes("決めたこと"));
  assert.match(line, /（W815）/u);
  assert.match(line, /<!-- owl:new 2026-10-03 W815 -->/u);
  assert.ok(sectionLines(page, "落とし穴").some((item) => item.includes("デプロイの罠")));
  assert.ok(sectionLines(page, "概要").some((item) => item.includes("分かった事実")));

  const proc = await router.route(input("procedure", "手順タイトル", { procedure: "1. 一つ目\n2. 二つ目", theme: "デプロイ" }));
  assert.equal(proc.status, "appended");
  assert.equal(proc.section, "手順");
  const withProc = await readFile(join(dir, "デプロイ.md"), "utf8");
  assert.match(withProc, /### 手順タイトル <!-- owl:new/u);
  const noSteps = await router.route(input("procedure", "手順なし", { theme: "デプロイ" }));
  assert.equal(noSteps.status, "skill_proposal");
});

test("PageRouter routes an archived page to its merged_into target", async (t) => {
  const { root, router } = await vault(t);
  await router.route(input("fact", "初期化"));
  await addTheme(root, "新しいテーマ");
  await addTheme(root, "古いテーマ", { status: "archived", merged_into: "[[新しいテーマ]]" });
  const result = await router.route(input("decision", "古い名前で来た決まりごと", { theme: "古いテーマ" }));
  assert.equal(result.status, "appended");
  assert.match(result.page, /新しいテーマ/u);
  assert.equal(result.section, "決まりごと");
});

test("PageRouter keeps every line when appends to one page run in parallel", async (t) => {
  const { root, router } = await vault(t);
  await router.route(input("fact", "初期化"));
  await addTheme(root, "並列");
  await Promise.all(Array.from({ length: 8 }, (_, i) => router.route(input("pitfall", `並列の罠 ${i}`, { theme: "並列" }))));
  const page = parsePage(await readFile(join(await projectDir(root), "並列.md"), "utf8"));
  assert.equal(sectionLines(page, "落とし穴").filter((line) => line.includes("並列の罠")).length, 8);
});
