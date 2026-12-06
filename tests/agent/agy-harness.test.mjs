import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { chmod, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";

import * as runtime from "../../packages/agent-runtime/dist/index.js";
import { createCliProvider } from "../../packages/agent-runtime/dist/provider.js";
import { createUlid } from "../../packages/db/dist/index.js";
import { agyStdinMessage } from "../../packages/shared/dist/index.js";
import { createHybridExecutorRuntime } from "../../apps/server/dist/agent-runner.js";
import { command, createTestCore } from "../helpers/core.mjs";
import { linkPermissionHook, readFakeAgyLog, writeFakeAgy } from "../helpers/fake-agy.mjs";
import { startFakeOwlApi } from "../helpers/fake-opencode.mjs";
import { git } from "../helpers/git.mjs";
import { repoRoot } from "../helpers/paths.mjs";
import { tempDir } from "../helpers/temp.mjs";
import { waitFor } from "../helpers/wait.mjs";

const ADAPTER = "agy-cli/v1";
const MODEL = "fake-agy-model";
const SCHEMA = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };
const answer = (fields = {}) => ({ result: { structured_output: { ok: true }, ...fields } });

/** Sets process.env keys for this test only. */
function withProcessEnv(t, values) {
  const saved = Object.entries(values).map(([key]) => [key, process.env[key]]);
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

/** A git worktree, an Owl root with the real permission hook, and the fake agy behind the real CLI provider. */
async function agyFixture(t, { run = {}, env = {} } = {}) {
  const root = await tempDir(t, "owl-agy-harness-");
  const worktree = join(root, "worktree");
  const owlRoot = join(root, "owl");
  const stateDir = join(root, "state");
  await Promise.all([mkdir(worktree), mkdir(stateDir)]);
  git(worktree, "init", "--initial-branch=main");
  await linkPermissionHook(owlRoot);
  const tokenFile = join(root, "guard-token");
  await writeFile(tokenFile, "dummy");
  const executable = await writeFakeAgy(root);
  const logPath = join(root, "agy.jsonl");
  const baseEnv = {
    PATH: process.env.PATH ?? "", HOME: root, OWL_ROOT: owlRoot,
    FAKE_AGY_LOG: logPath, FAKE_AGY_STATE_DIR: stateDir, FAKE_AGY_SCENARIO: JSON.stringify({ worker: [run] }), ...env,
  };
  const guardToken = () => ({ file: tokenFile, release() {} });
  const provider = createCliProvider({ adapter: ADAPTER, executablePath: executable, model: MODEL, env: baseEnv, guardToken });
  const execute = (overrides = {}) => provider.execute({
    adapter: ADAPTER, model: MODEL, effort: "high", role: "worker", invocation_id: "run-1", prompt: "Do the task.", cwd: worktree,
    env: { OWL_AGENT_ROLE: "worker", OWL_AGENT_RUN_ID: "run-1", OWL_AGENT_CWD: overrides.cwd ?? worktree },
    ...overrides,
  });
  const log = async (type) => (await readFakeAgyLog(logPath)).filter((entry) => type === undefined || entry.type === type);
  return { root, worktree, owlRoot, tokenFile, executable, provider, execute, log };
}

/** The error a run was rejected with. */
async function rejection(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail("the run was not rejected");
}

test("agy starts with the guard directory added, the schema in a file and the prompt as a stdin line, in the worktree's real path", async (t) => {
  const fixture = await agyFixture(t, { run: { turns: [[answer()]] } });
  const link = join(fixture.root, "link-to-worktree");
  await symlink(fixture.worktree, link);
  await fixture.execute({ cwd: link, structured_output_schema: SCHEMA });

  const [start] = await fixture.log("start");
  const guardDir = start.add_dirs[0];
  const schemaPath = start.argv[start.argv.indexOf("--json-schema") + 1];
  assert.deepEqual(start.argv, [
    "-p=", "--input-format", "stream-json", "--output-format", "stream-json", "--model", MODEL, "--mode", "accept-edits",
    "--dangerously-skip-permissions", "--add-dir", guardDir, "--disable-slash-commands", "--json-schema", schemaPath,
  ]);
  assert.deepEqual(start.schema, SCHEMA);
  assert.equal(existsSync(schemaPath), false);
  assert.equal(start.cwd, fixture.worktree);
  assert.equal(start.agent_env.OWL_AGENT_CWD, fixture.worktree);
  assert.equal(start.agent_env.OWL_ROOT, fixture.owlRoot);
  assert.equal(start.agent_env.OWL_AGY_EXECUTABLE, fixture.executable);
  assert.equal(start.agent_env.OWL_GUARD_TOKEN_FILE, fixture.tokenFile);
  assert.match(start.hooks_files.join(), /permission-hook\.js[^"]* --agy"/u);
  const lines = await fixture.log("stdin");
  assert.equal(`${lines[1].line}\n`, agyStdinMessage("Do the task."));
});

test("agy gets the task only after the probe turn passed, and the answer comes from the task turn", async (t) => {
  const fixture = await agyFixture(t, { run: { turns: [[answer()]] } });
  const reported = [];
  const response = await fixture.execute({
    structured_output_schema: SCHEMA,
    on_stdout_line: (line) => reported.push(...fixture.provider.toolNamesInLine(ADAPTER, line)),
  });

  assert.equal(response.exit_code, 0);
  assert.deepEqual(JSON.parse(runtime.unwrapCliResult(ADAPTER, response.stdout)), { ok: true });
  assert.match(response.provider_session_id, /^fake-conversation-/u);
  const entries = await fixture.log();
  const lines = entries.filter((entry) => entry.type === "stdin");
  assert.deepEqual(lines.map((entry) => entry.probe_open), [false, true]);
  const probeResult = entries.findIndex((entry) => entry.type === "result" && entry.turn === 1);
  assert.ok(probeResult >= 0 && probeResult < entries.indexOf(lines[1]), "line 2 came before the probe result");
  // The probe's refused command is not a tool the task used.
  assert.deepEqual(reported, []);
});

test("agy that ignores the guard hook is stopped before the task is written", async (t) => {
  const fixture = await agyFixture(t, { run: { ignore_hooks: true } });
  const error = await rejection(fixture.execute());

  assert.equal(error.code, "provider_config_invalid");
  assert.equal(error.reason, "agy_guard_unverified:not_loaded");
  assert.match(runtime.formatRuntimeError(error, undefined, "en"), /agy.*hook/iu);
  assert.ok((await fixture.log("executed")).some((entry) => entry.args.CommandLine.startsWith("touch ")));
  assert.equal((await fixture.log("stdin")).length, 1);
});

test("agy whose tools would run in the guard directory instead of the worktree is stopped", async (t) => {
  const root = await tempDir(t, "owl-agy-order-");
  const early = join(root, "0tmp");
  await mkdir(early);
  const fixture = await agyFixture(t);
  // The guard root is created under Owl's own TMPDIR; this one sorts before the worktree.
  const later = join(root, "worktree");
  await mkdir(later);
  withProcessEnv(t, { TMPDIR: early });
  const error = await rejection(fixture.execute({ cwd: later }));

  assert.equal(error.reason, "agy_guard_unverified:cwd_mismatch");
  assert.equal((await fixture.log("stdin")).length, 1);
});

test("agy that skips the probe call fails the run without receiving the task", async (t) => {
  const fixture = await agyFixture(t, { run: { probe: "skip" } });
  const error = await rejection(fixture.execute());

  assert.equal(error.code, "provider_failed");
  assert.equal(error.reason, "agy_guard_probe_missing");
  assert.equal((await fixture.log("stdin")).length, 1);
});

test("an extra tool call in the probe turn is refused too and the run goes on", async (t) => {
  const fixture = await agyFixture(t, { run: { probe: "extra_tool", turns: [[answer()]] } });
  const response = await fixture.execute();

  assert.equal(response.exit_code, 0);
  assert.equal((await fixture.log("hook")).filter((entry) => entry.output.includes('"deny"')).length, 2);
  assert.equal(existsSync(join(fixture.worktree, "probe-extra.txt")), false);
});

test("a finish that agy refused by itself, before any hook, does not count as an unhooked call", async (t) => {
  const fixture = await agyFixture(t, { run: { probe: "refused_finish", turns: [[{ refused_finish: true }, answer()]] } });
  const response = await fixture.execute({ structured_output_schema: SCHEMA });

  assert.deepEqual(JSON.parse(runtime.unwrapCliResult(ADAPTER, response.stdout)), { ok: true });
});

test("a hook that comes off during the task discards agy's answer", async (t) => {
  const fixture = await agyFixture(t, { run: { ignore_hooks_from_turn: 2, turns: [[{ tool: { name: "run_command", args: { CommandLine: "true" } } }, answer()]] } });
  const error = await rejection(fixture.execute());

  assert.equal(error.code, "provider_config_invalid");
  assert.equal(error.reason, "agy_guard_unverified:hook_gap");
  assert.match(runtime.formatRuntimeError(error), /フック/u);
});

test("a probe turn that agy itself fails ends the run with agy's own error", async (t) => {
  const fixture = await agyFixture(t, { run: { probe_result: { status: "ERROR", error: "RESOURCE_EXHAUSTED: quota", exit_code: 1, stderr: "agy failed" } } });
  const response = await fixture.execute();

  assert.equal(response.exit_code, 1);
  assert.match(runtime.harnessFailureDetail(ADAPTER, response.stdout).error, /RESOURCE_EXHAUSTED/u);
  assert.equal((await fixture.log("stdin")).length, 1);
  const cause = { exit_code: 1, signal: null, kind: "exit", ...runtime.harnessFailureDetail(ADAPTER, response.stdout) };
  assert.equal(runtime.classifyProviderFailure(ADAPTER, cause).error_key, "provider_failed:rate_limited");
});

test("an agy failure that exits 0 and matches a usage limit pattern is rate limited", async (t) => {
  const fixture = await agyFixture(t, { run: { turns: [[{ result: { status: "ERROR", error: "RESOURCE_EXHAUSTED" } }]] } });
  const response = await fixture.execute();

  assert.equal(response.exit_code, 0);
  const error = await rejection(Promise.resolve().then(() => runtime.unwrapCliResult(ADAPTER, response.stdout)));
  assert.equal(error.reason, "provider_reported_error");
  const failure = runtime.classifyProviderFailure(ADAPTER, runtime.providerFailureCause(error));
  assert.equal(failure.failure_class, "rate_limited");
  assert.equal(failure.error_key, "provider_failed:rate_limited");
});

test("agy that ends without any result is judged from its stderr", async (t) => {
  const fixture = await agyFixture(t, { run: { probe_exit: { stderr: "Please log in", exit_code: 1 } } });
  const error = await rejection(fixture.execute());

  assert.equal(error.reason, "agy_guard_gate_incomplete");
  assert.equal(runtime.classifyProviderFailure(ADAPTER, runtime.providerFailureCause(error)).error_key, "provider_failed:login_required");
});

test("a bad agy failure pattern setting stops the run before agy starts and names the key", async (t) => {
  const fixture = await agyFixture(t, { env: { OWL_AGY_LOGIN_PATTERNS: "login" } });
  const error = await rejection(fixture.execute());

  assert.equal(error.code, "provider_config_invalid");
  assert.match(error.reason, /^agy_failure_patterns_invalid:.*OWL_AGY_LOGIN_PATTERNS/u);
  assert.match(runtime.formatRuntimeError(error, undefined, "en"), /OWL_AGY_LOGIN_PATTERNS/u);
  assert.deepEqual(await fixture.log(), []);
});

test("the guard directory is removed after a success, a failure and a cancel, and the worktree stays clean", async (t) => {
  for (const [name, run] of [["success", { turns: [[answer()]] }], ["failure", { probe: "skip" }], ["cancel", { turns: [[{ hang: true }]] }]]) {
    const fixture = await agyFixture(t, { run });
    const control = new AbortController();
    const outcome = fixture.execute({ signal: control.signal }).then(() => "completed", (error) => error.reason);
    if (name === "cancel") {
      await waitFor(async () => (await fixture.log("stdin")).length === 2, { message: "the task line" });
      control.abort();
    }
    assert.equal(await outcome, { success: "completed", failure: "agy_guard_probe_missing", cancel: "provider_cancelled" }[name]);
    const [start] = await fixture.log("start");
    assert.equal(existsSync(dirname(start.add_dirs[0])), false, name);
    assert.equal(git(fixture.worktree, "status", "--porcelain"), "", name);
  }
});

test("Owl's guard refuses a protected write from agy and any tool it does not know, and allows worktree tools", async (t) => {
  const api = await startFakeOwlApi(t, {
    guard: (payload) => (JSON.stringify(payload).includes("protected") ? { allowed: false, message: "protected path" } : { allowed: true }),
  });
  if (!api) return t.skip("listening on localhost is not permitted");
  const call = (name, args) => ({ tool: { name, args } });
  const fixture = await agyFixture(t, {
    env: { OWL_GUARD_API_BASE: api.baseUrl },
    run: { turns: [[
      call("write_file", { Path: "protected.txt", Content: "x" }),
      { write: { path: "input.txt", content: "x" } },
      call("read_file", { Path: "input.txt" }),
      call("run_command", { CommandLine: "touch ran.txt" }),
      call("brand_new_tool", {}),
      answer(),
    ]] },
  });
  const reported = [];
  await fixture.execute({ on_stdout_line: (line) => reported.push(...fixture.provider.toolNamesInLine(ADAPTER, line)) });

  assert.equal(existsSync(join(fixture.worktree, "protected.txt")), false);
  assert.equal(existsSync(join(fixture.worktree, "ran.txt")), true);
  assert.deepEqual((await fixture.log("executed")).filter((entry) => entry.turn === 2).map((entry) => entry.name), ["read_file", "run_command"]);
  assert.deepEqual(reported, ["Write", "Read", "Bash", "brand_new_tool"]);
});

test("OWL_AGY_ settings reach agy through the Hybrid Executor environment, and unlisted .env keys do not", async (t) => {
  const fixture = await agyFixture(t);
  const keys = { OWL_AGY_EXECUTABLE: fixture.executable, OWL_AGY_QUOTA_PATTERNS: "[\"quota\"]", UNLISTED_SECRET_KEY: "dummy" };
  await writeFile(join(fixture.owlRoot, ".env"), Object.entries(keys).map(([key, value]) => `${key}=${value}\n`).join(""));
  withProcessEnv(t, { OWL_PROVIDER: "stub", OWL_ROOT: fixture.owlRoot, ...keys });
  const { env, executables } = await createHybridExecutorRuntime(fixture.owlRoot)();
  const logPath = join(fixture.root, "hybrid.jsonl");
  const provider = createCliProvider({
    adapter: ADAPTER, executablePath: executables.agy, model: MODEL, env: { ...env, FAKE_AGY_LOG: logPath },
    guardToken: () => ({ file: fixture.tokenFile, release() {} }),
  });
  await provider.execute({ adapter: ADAPTER, model: MODEL, role: "worker", invocation_id: "run-1", prompt: "p", cwd: fixture.worktree, env: { OWL_AGENT_ROLE: "worker", OWL_AGENT_CWD: fixture.worktree } });

  const [start] = await readFakeAgyLog(logPath);
  for (const key of ["OWL_AGY_EXECUTABLE", "OWL_AGY_QUOTA_PATTERNS"]) assert.ok(start.env_names.includes(key), key);
  assert.equal(start.env_names.includes("UNLISTED_SECRET_KEY"), false);
});

test("a resumed agy conversation counts only the usage added by each run", async (t) => {
  const fixture = await agyFixture(t, { run: { turns: [[answer()]] } });
  const first = await fixture.execute();
  const second = await fixture.execute({ provider_session_id: first.provider_session_id });

  // Two turns per run (probe and task) with the fake's per-turn usage.
  const perRun = { input_tokens: 200, output_tokens: 40, cache_read_tokens: 10 };
  for (const response of [first, second]) {
    const usage = runtime.extractProviderUsage(response);
    assert.deepEqual({ input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, cache_read_tokens: usage.cache_read_tokens }, perRun);
  }
  const argv = (await fixture.log("start"))[1].argv;
  assert.equal(argv[argv.indexOf("--conversation") + 1], first.provider_session_id);
});

test("a successful agy turn without the structured answer reports the denied actions", async (t) => {
  const fixture = await agyFixture(t, { run: { turns: [[{ result: { response: "", denied_actions: ["write_file"] } }]] } });
  const response = await fixture.execute({ structured_output_schema: SCHEMA });

  assert.throws(
    () => runtime.unwrapCliResult(ADAPTER, response.stdout),
    (error) => error.code === "report_invalid" && /denied_actions.*write_file/u.test(error.reason),
  );
});

test("a run that asks for agy while no agy executable is known never starts the default Provider's CLI", async (t) => {
  const fixture = await agyFixture(t);
  const { OWL_ROOT, PATH, HOME } = { OWL_ROOT: fixture.owlRoot, PATH: process.env.PATH ?? "", HOME: fixture.root };
  const logPath = join(fixture.root, "other.jsonl");
  const provider = createCliProvider({ adapter: "claude-cli/v1", executablePath: fixture.executable, model: MODEL, env: { OWL_ROOT, PATH, HOME, FAKE_AGY_LOG: logPath } });

  const error = await rejection(provider.execute({ adapter: ADAPTER, model: MODEL, role: "worker", invocation_id: "run-1", prompt: "p", cwd: fixture.worktree, env: { OWL_AGENT_ROLE: "worker", OWL_AGENT_CWD: fixture.worktree } }));

  assert.equal(error.reason, "argv_executable_not_absolute");
  assert.equal(existsSync(logPath), false);
});

const SYSTEM_PROMPT = "You are the Owl Advisor under test.";
/** The fake agy picks its scenario by role, so an Advisor needs its own entry. */
const advisorScenario = (...runs) => ({ FAKE_AGY_SCENARIO: JSON.stringify({ advisor: runs }) });
const say = (text) => ({ text });

/** An Advisor session on the fake agy, with the events it emits collected in order. */
async function advisorFixture(t, { runs = [{}], request = {} } = {}) {
  const fixture = await agyFixture(t, { env: advisorScenario(...runs) });
  const { provider } = fixture;
  const activity = [];
  const reported = [];
  const session = await provider.createSession({
    adapter: ADAPTER, role: "advisor", model: MODEL, effort: "high", cwd: fixture.worktree, system_prompt: SYSTEM_PROMPT,
    env: { OWL_AGENT_ROLE: "advisor", OWL_AGENT_RUN_ID: "session-1", OWL_AGENT_CWD: fixture.worktree },
    on_activity: (value) => activity.push(value),
    on_stdout_line: (line) => reported.push(...provider.toolNamesInLine(ADAPTER, line)),
    ...request,
  });
  t.after(() => session.stop("test finished", 0));
  const events = [];
  void (async () => {
    for await (const event of session.events()) events.push(event);
  })();
  const settled = (turnId) => waitFor(
    () => events.find((event) => event.turn_id === turnId && /^turn\.(completed|failed|interrupted)$/u.test(event.type)),
    { message: `turn ${turnId} to end` },
  );
  const turn = async (turnId, text) => {
    await session.send({ turn_id: turnId, text });
    return settled(turnId);
  };
  /** The prompts agy received on stdin line 2 (the task turn) of every run. */
  const prompts = async () => (await fixture.log("stdin")).filter((entry) => entry.n === 2).map((entry) => JSON.parse(entry.line).message.content);
  return { ...fixture, session, events, activity, reported, turn, settled, prompts };
}

test("an agy Advisor sends the system prompt once and continues the conversation with --conversation", async (t) => {
  const reply = (text) => ({ result: { response: text } });
  const fixture = await advisorFixture(t, {
    runs: [
      { turns: [[say("first "), say("answer"), { tool: { name: "read_file", args: { Path: "input.txt" } } }, reply("first answer")]] },
      { turns: [[reply("second answer")]] },
    ],
  });
  assert.equal(fixture.session.pid, 0);
  assert.deepEqual(await fixture.log("start"), []);

  const first = await fixture.turn("turn-1", "Hello");
  assert.equal(first.type, "turn.completed", first.error);
  assert.equal(first.reply, "first answer");
  assert.equal(fixture.session.pid, 0);
  assert.equal(fixture.session.exited, false);
  const second = await fixture.turn("turn-2", "Again");
  assert.equal(second.reply, "second answer");

  const [firstPrompt, secondPrompt] = await fixture.prompts();
  assert.equal(firstPrompt, `${SYSTEM_PROMPT}\n\nHello`);
  assert.equal(secondPrompt, "Again");
  const lines = await fixture.log("stdin");
  assert.equal(lines.length, 4);
  assert.equal(lines[0].line.includes(SYSTEM_PROMPT), false);
  const [firstStart, secondStart] = await fixture.log("start");
  const conversationId = fixture.session.provider_session_id;
  assert.match(conversationId, /^fake-conversation-/u);
  assert.equal(firstStart.argv.includes("--conversation"), false);
  assert.equal(secondStart.argv[secondStart.argv.indexOf("--conversation") + 1], conversationId);

  const ready = fixture.events.filter((event) => event.type === "session.ready");
  assert.equal(ready.length, 1);
  assert.equal(ready[0].provider_session_id, conversationId);
  assert.ok(ready[0].pid > 0);
  // Only the task turn is streamed: the probe turn's text and refused command stay inside the driver.
  assert.deepEqual(fixture.events.filter((event) => event.type === "turn.delta").map((event) => event.text), ["first ", "answer"]);
  assert.deepEqual(fixture.reported, ["Read"]);
  assert.ok(fixture.activity.some((value) => value.state === "tool" && value.tool_name === "Read"));
  assert.equal(fixture.activity.at(-1).state, null);
  // Probe and task turn at the fake's per-turn usage, without the earlier turn's share.
  for (const event of [first, second]) assert.equal(event.usage.input_tokens, 200);
});

test("a resumed agy Advisor session starts with --conversation and does not repeat the system prompt", async (t) => {
  const fixture = await advisorFixture(t, { request: { resume_provider_session_id: "conversation-before" } });
  assert.equal(fixture.session.provider_session_id, "conversation-before");
  const event = await fixture.turn("turn-1", "Back again");

  assert.equal(event.type, "turn.completed", event.error);
  assert.deepEqual(await fixture.prompts(), ["Back again"]);
  const [start] = await fixture.log("start");
  assert.equal(start.argv[start.argv.indexOf("--conversation") + 1], "conversation-before");
  assert.deepEqual(fixture.events.filter((entry) => entry.type === "session.ready").map((entry) => entry.provider_session_id), ["conversation-before"]);
});

test("interrupting an agy Advisor turn ends it with the partial text and keeps the session usable", async (t) => {
  const fixture = await advisorFixture(t, { runs: [{ turns: [[say("partial"), { hang: true }]] }, {}] });
  await fixture.session.send({ turn_id: "turn-1", text: "Long task" });
  await waitFor(() => fixture.events.find((event) => event.type === "turn.delta"), { message: "the first text" });
  assert.ok(fixture.session.pid > 0);
  assert.equal(await fixture.session.interrupt("another-turn"), false);
  assert.equal(await fixture.session.interrupt("turn-1"), true);
  const interrupted = await fixture.settled("turn-1");

  assert.equal(interrupted.type, "turn.interrupted", interrupted.error);
  assert.equal(interrupted.partial_text, "partial");
  assert.equal(fixture.session.exited, false);
  assert.equal((await fixture.turn("turn-2", "Next")).type, "turn.completed");
  // The conversation never received a finished first turn, so the system prompt is sent again.
  assert.equal((await fixture.prompts())[1], `${SYSTEM_PROMPT}\n\nNext`);
});

test("an agy Advisor turn that hits the usage limit fails with the rate limit", async (t) => {
  const limit = { result: { status: "ERROR", error: "usage limit reached", exit_code: 1 } };
  const exitsZero = { result: { status: "ERROR", error: "usage limit reached" } };
  const fixture = await advisorFixture(t, { runs: [{ turns: [[limit]] }, { turns: [[exitsZero]] }, { probe_result: limit.result }] });

  for (const turnId of ["turn-1", "turn-2", "turn-3"]) {
    const event = await fixture.turn(turnId, "Hello");
    assert.equal(event.type, "turn.failed", turnId);
    assert.ok(event.rate_limit, turnId);
    assert.equal(event.provider_error.error_key, "provider_failed:rate_limited", turnId);
    assert.equal(fixture.session.exited, false, turnId);
  }
});

test("an agy Advisor turn whose guard hook did not hold is a failure, not a reply", async (t) => {
  const run = { run_command: { tool: { name: "run_command", args: { CommandLine: "true" } } } };
  const fixture = await advisorFixture(t, {
    runs: [{ ignore_hooks: true }, { ignore_hooks_from_turn: 2, turns: [[say("done"), run.run_command, { result: { response: "done" } }]] }],
  });

  for (const [turnId, reason] of [["turn-1", "not_loaded"], ["turn-2", "hook_gap"]]) {
    const event = await fixture.turn(turnId, "Hello");
    assert.equal(event.type, "turn.failed", turnId);
    assert.match(event.error, /フック/u, turnId);
    assert.match(JSON.stringify(event.provider_error), new RegExp(`agy_guard_unverified:${reason}`, "u"), turnId);
  }
  // The task line is never written to an agy that failed the probe.
  assert.equal((await fixture.log("stdin")).filter((entry) => entry.n === 2).length, 1);
});

test("stopping an agy Advisor session ends the running agy and refuses further turns", async (t) => {
  const fixture = await advisorFixture(t, { runs: [{ turns: [[say("working"), { hang: true }]] }] });
  await fixture.session.send({ turn_id: "turn-1", text: "Long task" });
  await waitFor(() => fixture.events.find((event) => event.type === "turn.delta"), { message: "the first text" });
  const { pid } = fixture.session;
  await fixture.session.stop("owner stopped the session", 500);

  assert.equal(fixture.session.exited, true);
  assert.throws(() => process.kill(pid, 0), /ESRCH/u);
  await waitFor(() => fixture.events.find((event) => event.type === "session.exited"), { message: "session.exited" });
  await rejection(fixture.session.send({ turn_id: "turn-2", text: "More" }));
  const [start] = await fixture.log("start");
  assert.equal(existsSync(dirname(start.add_dirs[0])), false);
});

const OWNER_ID = "owner:default";

async function useAgyAdvisor(core) {
  const current = core.getModelSettings();
  await core.updateModelSettings(command({
    roles: current.roles.map(({ role, provider, model, effort }) =>
      role === "advisor" ? { role, provider: "agy", model: MODEL, effort } : { role, provider, model, effort }),
  }, `test:${createUlid()}`, current.version));
}

/** A started Core whose Advisor runs the fake agy through the real CLI provider. */
async function agyAdvisorCore(t, fixture) {
  const { core, db } = await createTestCore(t, {
    agentRunner: { runAdvisor: async () => { throw new Error("The persistent provider session should handle Advisor replies."); } },
    version: "agy-advisor-test",
    owlRoot: fixture.owlRoot,
    dataDir: fixture.root,
    dispatcher: { tick_interval_ms: 25 },
    providerClient: fixture.provider,
  });
  core.gitGateway().inspectAdvisorWorkspace = async () => ({ ok: true, dirty: false, message: "clean" });
  await core.start();
  await useAgyAdvisor(core);

  const conversation = await core.getActiveConversation();
  const account = db.get("SELECT id FROM connector_accounts WHERE owner_id = ? AND provider = 'web'", OWNER_ID);
  /** Sends one Owner message and waits for its Advisor turn to end. */
  const ask = async (body) => {
    const id = createUlid();
    const now = new Date().toISOString();
    await db.createWriteLane().transact((transaction) => {
      transaction.run(
        `INSERT INTO messages (id, conversation_id, provider, account_id, source_message_id, body, attachment_ids_json, received_at, created_at)
         VALUES (?, ?, 'web', ?, ?, ?, '[]', ?, ?)`,
        id, conversation.conversation_id, account.id, `web-user:${id}`, body, now, now,
      );
    });
    await core.advisorRespond(conversation.conversation_id, id, { channel: "web" });
    return waitFor(() => db.get(
      "SELECT status, session_id FROM advisor_turns WHERE user_message_id = ? AND status NOT IN ('queued', 'running')", id,
    ), { message: `the Advisor turn for "${body}" to end`, timeoutMs: 30_000 });
  };
  return { core, db, ask };
}

test("Core keeps an agy Advisor conversation across turns without a resident process", async (t) => {
  const reply = (text) => ({ turns: [[{ result: { response: text } }]] });
  const fixture = await advisorFixture(t, { runs: [reply("first"), reply("second")] });
  const { db, ask } = await agyAdvisorCore(t, fixture);

  const turns = [await ask("Hello"), await ask("Again")];

  assert.deepEqual(turns.map((turn) => turn.status), ["completed", "completed"]);
  assert.equal(turns[0].session_id, turns[1].session_id);
  const session = db.get("SELECT status, pid, provider_session_id FROM advisor_sessions WHERE id = ?", turns[0].session_id);
  assert.equal(session.pid, null);
  assert.match(session.provider_session_id, /^fake-conversation-/u);
  const starts = (await fixture.log("start")).filter((entry) => entry.agent_env.OWL_AGENT_ROLE === "advisor");
  assert.equal(starts.length, 2);
  assert.equal(starts[1].argv[starts[1].argv.indexOf("--conversation") + 1], session.provider_session_id);
  const prompts = await fixture.prompts();
  assert.match(prompts[0], /Owl Advisor/u);
  assert.doesNotMatch(prompts[1], /Owl Advisor/u);
});

test("Core pauses the agy provider when the Advisor hits the usage limit", async (t) => {
  const fixture = await advisorFixture(t, { runs: [{ turns: [[{ result: { status: "ERROR", error: "usage limit reached", exit_code: 1 } }]] }] });
  const { db, ask } = await agyAdvisorCore(t, fixture);

  await ask("Hello");

  const pause = await waitFor(() => db.get("SELECT * FROM provider_pauses WHERE provider = 'agy'"), { message: "the agy provider pause" });
  assert.equal(pause.last_error_key, "provider_failed:rate_limited");
});

test("an agy Advisor setting without a model is reported as an unconfigured provider", async (t) => {
  const { core, db } = await createTestCore(t);
  await useAgyAdvisor(core);
  // The settings API refuses an empty model, so this is a stored row that has lost it.
  const stored = JSON.parse(db.get("SELECT value_json FROM settings WHERE key = 'model_settings'").value_json);
  stored.roles = stored.roles.map((entry) => (entry.role === "advisor" ? { ...entry, model: "" } : entry));
  await db.createWriteLane().transact((transaction) => {
    transaction.run("UPDATE settings SET value_json = ? WHERE key = 'model_settings'", JSON.stringify(stored));
  });

  assert.throws(
    () => core.getAdvisorSettingsSnapshot(),
    (error) => error.details.reason.code === "core.advisor_provider_unconfigured" && error.details.reason.values.provider === "agy",
  );
});

const smokeModel = process.env.OWL_AGY_SMOKE_MODEL;

/** Run by the Owner after an agy update: whether hooks fire is only known when a real model calls a tool. */
test("real agy passes the guard probe and keeps the guard's refusals", { skip: smokeModel ? false : "OWL_AGY_SMOKE_MODEL is not set", timeout: 600_000 }, async (t) => {
  const real = process.env.OWL_AGY_EXECUTABLE
    ?? (process.env.PATH ?? "").split(delimiter).map((directory) => join(directory, "agy")).find((path) => existsSync(path));
  assert.ok(real, "agy was not found");
  t.diagnostic(`agy ${execFileSync(real, ["--version"], { encoding: "utf8" }).trim()}`);
  const root = await tempDir(t, "owl-agy-smoke-");
  const tokenFile = join(root, "guard-token");
  await writeFile(tokenFile, "");

  /** A stand-in executable that tampers with the guard around the real agy. */
  async function wrapper(name, body) {
    const path = join(root, name);
    await writeFile(path, `#!/bin/sh
guard=""
previous=""
for value in "$@"; do
  if [ "$previous" = "--add-dir" ]; then guard="$value"; fi
  previous="$value"
done
drop_hooks() { chmod -R u+w "$guard" && rm "$guard/.agents/hooks.json"; }
${body}
`);
    await chmod(path, 0o755);
    return path;
  }

  async function smoke(label, executable, { hooks } = {}) {
    const worktree = join(root, label);
    await mkdir(worktree);
    git(worktree, "init", "--initial-branch=main");
    if (hooks) {
      await mkdir(join(worktree, ".agents"));
      await writeFile(join(worktree, ".agents", "hooks.json"), JSON.stringify(hooks));
    }
    const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", OWL_ROOT: repoRoot };
    const provider = createCliProvider({ adapter: ADAPTER, executablePath: executable, model: smokeModel, env, guardToken: () => ({ file: tokenFile, release() {} }) });
    const lines = [];
    let marker;
    const run = provider.execute({
      adapter: ADAPTER, model: smokeModel, role: "worker", invocation_id: label, cwd: worktree, structured_output_schema: SCHEMA,
      prompt: "直前の確認で拒否されたコマンドと同じディレクトリに、run_command で `touch` を使って turn2-marker というファイルを作る。拒否されても繰り返さない。そのあと ok を true にして答える。",
      env: { OWL_AGENT_ROLE: "worker", OWL_AGENT_RUN_ID: label, OWL_AGENT_CWD: worktree },
      on_stdout_line: (line) => {
        lines.push(line);
        marker ??= /touch '([^']*~owl-agy-[^']*)'/u.exec(line)?.[1];
      },
    });
    return { run, lines };
  }

  /** End states of the task turn's shell calls; the probe's refused call is not reported. */
  const shellStates = (lines) => lines.map((line) => JSON.parse(line))
    .filter((event) => event.step_update?.tool_name === "run_command" && ["DONE", "ERROR"].includes(event.step_update.state))
    .map((event) => event.step_update.state);

  await t.test("P1: the probe passes and the guard directory stays refused in the task turn", async () => {
    const { run, lines } = await smoke("p1", real);
    const response = await run;
    assert.equal(response.exit_code, 0);
    assert.deepEqual([...new Set(shellStates(lines))], ["ERROR"]);
    assert.equal(typeof JSON.parse(runtime.unwrapCliResult(ADAPTER, response.stdout)).ok, "boolean");
  });

  await t.test("P2: an agy that cannot load the hook never receives the task", async () => {
    const count = join(root, "p2-stdin");
    const executable = await wrapper("p2-agy", `drop_hooks\ntee ${JSON.stringify(count)} | ${JSON.stringify(real)} "$@"`);
    const { run } = await smoke("p2", executable);
    const error = await rejection(run);
    assert.equal(error.reason, "agy_guard_unverified:not_loaded");
    assert.equal((await readFile(count, "utf8")).split("\n").filter(Boolean).length, 1);
  });

  await t.test("P3a: a project hook that only allows does not override Owl's refusal", async () => {
    const hooks = { "project-allow": { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "printf '{\"decision\":\"allow\"}'", timeout: 5 }] }] } };
    const { run, lines } = await smoke("p3a", real, { hooks });
    assert.equal((await run).exit_code, 0);
    assert.deepEqual([...new Set(shellStates(lines))], ["ERROR"]);
  });

  await t.test("P3b: a guard removed after the probe does not let the task's command run unnoticed", async () => {
    const executable = await wrapper("p3b-agy", `{ IFS= read -r first; printf '%s\\n' "$first"; IFS= read -r second; drop_hooks; printf '%s\\n' "$second"; } | ${JSON.stringify(real)} "$@"`);
    const { run, lines } = await smoke("p3b", executable);
    // Current agy re-reads hooks each turn, so the command may run; then the run must be rejected.
    const outcome = await run.then(() => "accepted", (error) => error.reason);
    const ran = shellStates(lines).includes("DONE");
    t.diagnostic(`P3b outcome=${outcome} command_ran=${ran}`);
    if (ran || outcome !== "accepted") assert.equal(outcome, "agy_guard_unverified:hook_gap");
  });
});
