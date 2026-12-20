import assert from "node:assert/strict";
import { test } from "node:test";

import {
  classifyResearchTarget,
  redactResearchText,
} from "../../packages/core/dist/research-filter.js";

test("redacts credentials, token forms, PEM blocks, webhook URLs, and userinfo", () => {
  const secret = "sk-ant-fakefakefakefakefakefake";
  const input = `password: fake-password-value Authorization: Bearer fake-bearer-value bearer: fake-key-value ${secret} sk-fakefakefakefakefakefake sk_live_fakefakefakefakefake rk_live_fakefakefakefakefake ghp_fakefakefakefakefakefake gho_fakefakefakefakefakefake ghu_fakefakefakefakefakefake ghs_fakefakefakefakefakefake ghr_fakefakefakefakefakefake github_pat_fakefakefakefakefakefake xoxb-fake-fake-fake-fake xapp-fake-fake-fake-fake AKIA1234567890ABCDEF ASIA1234567890ABCDEF AIza12345678901234567890123456789012345 ya29.fakefakefakefakefake eyJabcdefghij.abcdefghij.abcdefghij npm_fakefakefakefake glpat-fakefakefakefake -----BEGIN RSA PRIVATE KEY----- fake-key-data -----END RSA PRIVATE KEY----- https://user:pass@example.test/x https://hooks.slack.com/services/Tfake/Bfake/fake https://discord.com/api/webhooks/fake/fake`;
  const result = redactResearchText(input);
  assert.ok(result.redactions >= 5);
  assert.ok(result.redacted_chars > 0);
  assert.doesNotMatch(result.text, /fake-password-value|fake-bearer-value|fake-key-value|sk-ant-fake|github_pat_fake|AKIA1234567890ABCDEF|ASIA1234567890ABCDEF|AIza12345678901234567890123456789012345|ya29\.fake|eyJabcdefghij|npm_fake|glpat-fake|fake-key-data|user:pass|hooks\.slack\.com\/services\/Tfake|discord\.com\/api\/webhooks\/fake/u);
  assert.match(result.text, /\[REDACTED\]/u);
  assert.deepEqual(redactResearchText("Authorization: Bearer fake-header-value"), {
    text: "Authorization: [REDACTED]",
    redactions: 1,
    redacted_chars: "fake-header-value".length,
  });
});

test("detects password forms after the first 5,000 characters", () => {
  const content = `${"x".repeat(5_001)}<input type="password">`;
  assert.equal(classifyResearchTarget({
    tool: "WebFetch", url: "https://example.test/account", query: null, prompt: null, title: null, content,
    links: [], http_status: null, is_error: false,
  }).reason, "auth_page");
});
