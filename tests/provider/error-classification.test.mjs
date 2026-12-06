// Provider failure classification: structured signals decide first, and the
// pattern fallback reads only the end of stderr and the error message.
import assert from "node:assert/strict";
import { test } from "node:test";

import { classifyProviderFailure, providerFailureCause } from "../../packages/agent-runtime/dist/index.js";
import { agyFailureDetail, agyFinalLine } from "../../packages/agent-runtime/dist/agy-result.js";
import { providerFailed } from "../../packages/agent-runtime/dist/errors.js";
import { harnessFailureDetail, unwrapClaudeCliResult } from "../../packages/agent-runtime/dist/protocol.js";
import { createCliProvider } from "../../packages/agent-runtime/dist/provider.js";
import { agyConfiguredFailure, agyFailurePatterns } from "../../packages/shared/dist/index.js";

function exited(fields) {
  return { exit_code: 1, signal: null, kind: "exit", ...fields };
}

function thrown(run) {
  try {
    run();
  } catch (error) {
    return error;
  }
  assert.fail("expected a throw");
}

test("words in the model's stdout do not make a failure transient", () => {
  const failure = classifyProviderFailure("codex-cli/v1", exited({ stdout: "retrying after ECONNRESET on the socket", stderr: "" }));
  assert.equal(failure.failure_class, "deterministic");
  assert.equal(failure.retry_allowed, false);
  assert.equal(failure.error_key, "provider_failed:exit:1");
});

test("words in the model's stdout do not block a retry", () => {
  const stderr = "429 Too Many Requests";
  const plain = classifyProviderFailure("claude-cli/v1", exited({ stdout: "done", stderr }));
  const noisy = classifyProviderFailure("claude-cli/v1", exited({ stdout: "could not parse the config; malformed input", stderr }));
  assert.deepEqual(
    { failure_class: noisy.failure_class, retry_allowed: noisy.retry_allowed },
    { failure_class: plain.failure_class, retry_allowed: plain.retry_allowed },
  );
  assert.equal(noisy.failure_class, "transient");
  assert.equal(noisy.error_key, "provider_failed:rate_limit_transient");
  assert.equal(noisy.retry_allowed, true);
});

test("the harness HTTP status decides before any text", () => {
  const limited = classifyProviderFailure("claude-cli/v1", exited({ harness_status: 429, stderr: "unauthorized" }));
  assert.equal(limited.failure_class, "transient");
  assert.equal(limited.error_key, "provider_failed:rate_limit_transient");
  assert.equal(limited.rate_limit, undefined);
  assert.equal(limited.retry_allowed, true);
  const unauthorized = classifyProviderFailure("claude-cli/v1", exited({ harness_status: 401, stderr: "connection reset" }));
  assert.equal(unauthorized.failure_class, "deterministic");
  assert.equal(unauthorized.retry_allowed, false);
  assert.match(unauthorized.message, /認証に失敗しました（HTTP 401）/u);
  const overloaded = classifyProviderFailure("claude-cli/v1", exited({ harness_status: 529 }));
  assert.equal(overloaded.failure_class, "transient");
  const badRequest = classifyProviderFailure("claude-cli/v1", exited({ harness_status: 400, stderr: "socket hang up" }));
  assert.equal(badRequest.failure_class, "deterministic");
});

test("authentication comes before rate limit when only the text names them", () => {
  const failure = classifyProviderFailure("claude-cli/v1", exited({ stderr: "401 Unauthorized: please log in again. rate limit documentation: https://example.com" }));
  assert.equal(failure.failure_class, "deterministic");
  assert.equal(failure.retry_allowed, false);
  assert.match(failure.message, /認証に失敗しました/u);
});

test("an expired Claude login is reported as an authentication failure", () => {
  const failure = classifyProviderFailure("claude-cli/v1", {
    exit_code: 0,
    signal: null,
    kind: "harness_error",
    error: "Failed to authenticate: OAuth session expired and could not be refreshed",
  });
  assert.equal(failure.failure_class, "deterministic");
  assert.equal(failure.retry_allowed, false);
  assert.match(failure.message, /認証に失敗しました/u);
});

test("a timeout is transient whatever the output says, and the key names its kind", () => {
  const idle = classifyProviderFailure("codex-cli/v1", {
    exit_code: null,
    signal: "SIGTERM",
    kind: "timeout",
    timeout_kind: "idle",
    stdout: "invalid api key",
    stderr: "unauthorized\nprovider_timeout",
  });
  assert.equal(idle.failure_class, "transient");
  assert.equal(idle.retry_allowed, true);
  assert.equal(idle.error_key, "provider_failed:timeout:idle");
  assert.match(idle.message, /進捗を出さなかったため停止しました/u);
  const wall = classifyProviderFailure("codex-cli/v1", { exit_code: null, signal: "SIGTERM", kind: "timeout", timeout_kind: "wall" }, "en");
  assert.equal(wall.error_key, "provider_failed:timeout:wall");
  assert.match(wall.message, /timed out/u);
});

test("a cancelled run is never retried", () => {
  const error = providerFailed("provider_cancelled", { exit_code: null, signal: "SIGTERM", stdout: "", stderr: "network unreachable" });
  const failure = classifyProviderFailure("claude-cli/v1", providerFailureCause(error));
  assert.equal(failure.failure_class, "deterministic");
  assert.equal(failure.retry_allowed, false);
  assert.equal(failure.error_key, "provider_failed:cancelled");
});

test("a harness that cannot be started is a configuration failure", () => {
  const cause = Object.assign(new Error("spawn /opt/missing/claude ENOENT"), { code: "ENOENT" });
  const failure = classifyProviderFailure("claude-cli/v1", providerFailureCause(providerFailed("child_process_error", cause)));
  assert.equal(failure.failure_class, "deterministic");
  assert.equal(failure.retry_allowed, false);
  assert.equal(failure.error_key, "provider_failed:spawn_error");
  assert.match(failure.message, /実行設定が不正です/u);
});

test("createCliProvider execute rejects a missing executable as spawn_failed without an unhandled rejection", async (t) => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  await assert.rejects(
    createCliProvider({
      adapter: "claude-cli/v1",
      executablePath: "/nonexistent-owl-provider/claude",
      model: "m",
      env: { PATH: process.env.PATH || "/usr/bin", HOME: process.env.HOME || "/tmp" },
    }).execute({ adapter: "claude-cli/v1", role: "worker", model: "m", prompt: "p", invocation_id: "inv-1", cwd: process.cwd(), env: {} }),
    (error) => error.reason === "child_process_error",
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
});

test("an unexpected signal is deterministic even when stderr mentions a timeout", () => {
  const failure = classifyProviderFailure("codex-cli/v1", { exit_code: null, signal: "SIGSEGV", kind: "exit", stderr: "request timed out" });
  assert.equal(failure.failure_class, "deterministic");
  assert.equal(failure.error_key, "provider_failed:signal:SIGSEGV");
});

test("only the end of stderr is searched", () => {
  const stderr = `network is down\n${"x".repeat(5_000)}`;
  const failure = classifyProviderFailure("codex-cli/v1", exited({ stderr }));
  assert.equal(failure.failure_class, "deterministic");
});

test("a Claude error result with an overloaded status is transient", () => {
  const stdout = JSON.stringify({ type: "result", subtype: "success", is_error: true, api_error_status: 529, result: "API Error: Overloaded" });
  const cause = providerFailureCause(thrown(() => unwrapClaudeCliResult(stdout)));
  assert.equal(cause.kind, "harness_error");
  assert.equal(cause.harness_status, 529);
  const failure = classifyProviderFailure("claude-cli/v1", cause);
  assert.equal(failure.failure_class, "transient");
  assert.equal(failure.retry_allowed, true);
  assert.equal(failure.error_key, "provider_failed:harness_error:529");
});

test("a non-zero exit reads the failure the harness reported in its structured output", () => {
  const claude = harnessFailureDetail("claude-cli/v1", JSON.stringify({ type: "result", is_error: true, api_error_status: 401, result: "Invalid API key" }));
  assert.deepEqual(claude, { harness_status: 401, error: "Invalid API key" });
  const codex = harnessFailureDetail("codex-cli/v1", [
    JSON.stringify({ type: "thread.started", thread_id: "t" }),
    JSON.stringify({ type: "error", message: "Reconnecting... 1/5" }),
    JSON.stringify({ type: "turn.failed", error: { message: "unexpected status 401 Unauthorized" } }),
  ].join("\n"));
  assert.deepEqual(codex, { error: "unexpected status 401 Unauthorized" });
  assert.equal(harnessFailureDetail("claude-cli/v1", "not json"), null);
  assert.equal(harnessFailureDetail("codex-cli/v1", JSON.stringify({ type: "thread.started" })), null);

  const failure = classifyProviderFailure("codex-cli/v1", exited({ ...codex, stdout: "", stderr: "" }));
  assert.equal(failure.failure_class, "deterministic");
  assert.equal(failure.retry_allowed, false);
  assert.match(failure.message, /認証に失敗しました（HTTP 401）/u);
});

test("harness_transient decides transient or deterministic without reading the message", () => {
  const transient = classifyProviderFailure("opencode-serve/v1", exited({ harness_transient: true, error: "the upstream said no" }));
  assert.equal(transient.failure_class, "transient");
  assert.equal(transient.retry_allowed, true);
  const deterministic = classifyProviderFailure("opencode-serve/v1", exited({ harness_transient: false, error: "request timeout while reading" }));
  assert.equal(deterministic.failure_class, "deterministic");
  assert.equal(deterministic.retry_allowed, false);
});

test("an HTTP status decides before harness_transient", () => {
  const failure = classifyProviderFailure("opencode-serve/v1", exited({ harness_status: 401, harness_transient: true }));
  assert.equal(failure.failure_class, "deterministic");
  assert.equal(failure.retry_allowed, false);
});

test("providerFailureCause reads harness_transient only when it is a boolean", () => {
  const read = (value) => providerFailureCause(providerFailed("provider_reported_error", { harness_transient: value }));
  assert.equal(read(true).harness_transient, true);
  assert.equal(read(false).harness_transient, false);
  assert.equal(read("true").harness_transient, undefined);
});

test("opencode errors map to the classes of design 2.5", async () => {
  const { opencodeFailureDetail } = await import("../../packages/agent-runtime/dist/index.js");
  const classify = (error) => classifyProviderFailure("opencode-serve/v1", exited({ ...opencodeFailureDetail(error) }));
  assert.equal(classify({ type: "provider.transport", message: "bad request" }).failure_class, "transient");
  assert.equal(classify({ type: "provider.timeout", message: "invalid" }).retry_allowed, true);
  assert.equal(classify({ type: "context-overflow", message: "timeout in the prompt" }).failure_class, "deterministic");
  assert.equal(classify({ type: "provider.auth", message: "x" }).failure_class, "deterministic");
  assert.equal(classify({ type: "provider.rate-limit", message: "slow down" }).failure_class, "rate_limited");
});

test("Claude's 'Prompt is too long' result is an input-size failure, not a configuration or transient one", () => {
  const stdout = JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "Prompt is too long" });
  const failure = classifyProviderFailure("claude-cli/v1", exited({ ...harnessFailureDetail("claude-cli/v1", stdout), stdout: "", stderr: "" }));
  assert.equal(failure.failure_class, "deterministic");
  assert.equal(failure.retry_allowed, false);
  assert.equal(failure.error_key, "provider_failed:context_length_exceeded");
  assert.match(failure.message, /コンテキスト上限/u);
  assert.doesNotMatch(failure.message, /実行設定が不正/u);
});

test("E2BIG stays argument_list_too_long, apart from the context overflow key", () => {
  const failure = classifyProviderFailure("claude-cli/v1", exited({ stderr: "spawn E2BIG: argument list too long", stdout: "" }));
  assert.equal(failure.error_key, "provider_failed:argument_list_too_long");
});

test("agy failure text is judged by the default patterns, the usage limit first", () => {
  const patterns = agyFailurePatterns({});
  assert.equal(agyConfiguredFailure("RESOURCE_EXHAUSTED", patterns), "usage_limit");
  assert.equal(agyConfiguredFailure("Please Sign In again", patterns), "login_required");
  assert.equal(agyConfiguredFailure("login failed: quota", patterns), "usage_limit");
  assert.equal(agyConfiguredFailure("socket hang up", patterns), null);
});

test("agy failure patterns can be replaced or emptied by settings, and a bad value names its key", () => {
  const patterns = agyFailurePatterns({ OWL_AGY_QUOTA_PATTERNS: '["out of credits"]', OWL_AGY_LOGIN_PATTERNS: "[]" });
  assert.equal(agyConfiguredFailure("Out of credits", patterns), "usage_limit");
  assert.equal(agyConfiguredFailure("quota, please login", patterns), null);
  for (const key of ["OWL_AGY_QUOTA_PATTERNS", "OWL_AGY_LOGIN_PATTERNS"]) {
    for (const value of ["quota", "[1]"]) assert.throws(() => agyFailurePatterns({ [key]: value }), new RegExp(key, "u"));
  }
});

test("only a failed agy run is judged, from its error, stderr and unreadable stdout lines, never its response", () => {
  const judged = (result, { lines = [], ...outcome } = {}) => {
    const stdout = [JSON.stringify({ event: "result", result }), ...lines].join("\n");
    const run = { outcome: { stderr: "", code: 0, signal: null, ...outcome }, patterns: agyFailurePatterns({}) };
    return agyFailureDetail(agyFinalLine(stdout.split("\n"), new Map(), run))?.configured_failure ?? null;
  };
  assert.equal(judged({ status: "ERROR", error: "quota" }), "usage_limit");
  assert.equal(judged({ status: "ERROR", error: { code: "RESOURCE_EXHAUSTED" } }), "usage_limit");
  assert.equal(judged({ status: "ERROR" }, { stderr: "please log in" }), "login_required");
  assert.equal(judged({ status: "ERROR" }, { lines: ["429 Too Many Requests"] }), "usage_limit");
  assert.equal(judged({ status: "SUCCESS" }, { code: 1, stderr: "quota" }), "usage_limit");
  assert.equal(judged({ status: "SUCCESS", response: "OK" }, { stderr: "quota", lines: ["quota"] }), null);
  assert.equal(judged({ status: "ERROR", response: "the quota and login code" }), null);
  // Only the end of stderr is read, as for the built-in patterns.
  assert.equal(judged({ status: "ERROR" }, { stderr: `quota${" ".repeat(5_000)}` }), null);
});
