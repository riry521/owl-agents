import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { findSecretPatterns, parsePage, validatePage } from "../../dist/memory/page-format.js";

const fixture = (kind) => readFileSync(new URL(`./fixtures/pages/${kind}.md`, import.meta.url), "utf8");
const codes = (issues) => issues.map((i) => i.code);
const fake = { sk: `sk-${"a1B2".repeat(8)}`, slack: `xoxb-${"1234567890".repeat(2)}`, gh: `ghp_${"aB3d".repeat(6)}`, aws: `AKIA${"ABCD1234".repeat(2)}` };

test("secret shapes: owl is rejected, owner is reported", () => {
  assert.deepEqual(findSecretPatterns("plain text sk-short"), []);
  assert.deepEqual(findSecretPatterns(Object.values(fake).join(" ")), ["sk-", "xox[bp]-", "ghp_", "AKIA"]);
  for (const secret of Object.values(fake)) {
    const page = parsePage(fixture("theme").replace("テスト用の DB は毎回作り直す", `鍵は ${secret}`));
    assert.deepEqual(codes(validatePage(page, { writer: "owl" }).errors), ["secret_pattern"]);
    const owner = validatePage(page, { writer: "owner" });
    assert.equal(owner.ok, true);
    assert.deepEqual(codes(owner.warnings), ["secret_pattern"]);
    assert.ok(!JSON.stringify(owner).includes(secret));
  }
  {
    const body = "x".repeat(24);
    assert.deepEqual(findSecretPatterns("task-decision-blocks-work-for-owl-agents"), []);
    assert.deepEqual(findSecretPatterns(`ask-${body}`), []);
    for (const text of [`${"sk-"}${body}`, `key ${"sk-"}${body}`, `k=${"sk-"}${body}`, `"${"sk-"}${body}"`, `${"sk-"}${"ant-"}${body}`]) assert.deepEqual(findSecretPatterns(text), ["sk-"], text);
  }
});

