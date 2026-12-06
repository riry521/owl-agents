import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";

import {
  AGY_GUARD_ROOT_PREFIX,
  PRE_TOOL_USE_HOOK_TIMEOUT_MS,
  agyProbePaths,
  buildAgyArgv,
  createAgyGuardRoot,
  normalizeAgyToolCall,
  permissionHookCommand,
  readAgyHookRecords,
  removeAgyGuardRoot,
} from "../../packages/shared/dist/index.js";
import { AgyGuardGate, agyStreamSignal, auditAgyHookRecords, evaluateAgyProbe } from "../../packages/agent-runtime/dist/index.js";
import { RuleStore } from "../../packages/core/dist/rule-store.js";
import { GuardTokenRegistry } from "../../apps/server/dist/guard-tokens.js";
import { startTestHttpServer } from "../helpers/http.mjs";
import { tempDir } from "../helpers/temp.mjs";

const repoRoot = path.resolve(".");
const hookScript = path.join(repoRoot, "apps/server/dist/permission-hook.js");
const mode = (target) => statSync(target).mode & 0o777;

function guardRoot(t, cwd) {
  const root = createAgyGuardRoot({ cwd, hookCommand: permissionHookCommand(repoRoot, { format: "agy" }).command });
  t.after(() => removeAgyGuardRoot(root.root));
  return root;
}

/** Sets TMPDIR for one synchronous call; os.tmpdir() reads it each time. */
function withTmpdir(dir, run) {
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }
}

test("the guard root holds the agy hook read-only, outside the worktree, and is removable", async (t) => {
  const worktree = await tempDir(t, "owl-agy-worktree-");
  const first = guardRoot(t, worktree);
  const second = guardRoot(t, worktree);

  assert.ok(path.basename(first.root).startsWith(AGY_GUARD_ROOT_PREFIX));
  assert.ok(path.relative(worktree, first.root).startsWith(".."));
  assert.equal(first.guardDir, path.join(first.root, "guard"));
  assert.equal(first.probeDir, path.join(first.root, "probe"));
  const hooksFile = path.join(first.guardDir, ".agents", "hooks.json");
  assert.equal(mode(first.root), 0o700);
  assert.equal(mode(first.guardDir), 0o555);
  assert.equal(mode(hooksFile), 0o444);
  assert.equal(mode(first.probeDir), 0o700);

  const groups = Object.entries(JSON.parse(readFileSync(hooksFile, "utf8")));
  assert.equal(groups.length, 1);
  const [groupName, group] = groups[0];
  assert.match(groupName, /^owl-guard-.+/u);
  assert.deepEqual(group, {
    PreToolUse: [{
      matcher: "*",
      hooks: [{
        type: "command",
        command: permissionHookCommand(repoRoot, { format: "agy" }).command,
        timeout: Math.ceil(PRE_TOOL_USE_HOOK_TIMEOUT_MS / 1000),
      }],
    }],
  });
  const otherName = Object.keys(JSON.parse(readFileSync(path.join(second.guardDir, ".agents", "hooks.json"), "utf8")))[0];
  assert.notEqual(otherName, groupName);

  removeAgyGuardRoot(first.root);
  assert.equal(existsSync(first.root), false);
});

test("a guard root nested with the worktree, or one that cannot be made, is a config error and leaves nothing", async (t) => {
  const worktree = await tempDir(t, "owl-agy-worktree-");
  const inside = path.join(worktree, "tmp");
  await mkdir(inside);

  assert.throws(() => withTmpdir(inside, () => createAgyGuardRoot({ cwd: worktree, hookCommand: "true" })), { message: "agy_guard_dir_nested" });
  assert.deepEqual(readdirSync(inside), []);
  assert.throws(() => withTmpdir(path.join(worktree, "missing"), () => createAgyGuardRoot({ cwd: worktree, hookCommand: "true" })), { message: "agy_guard_dir_unavailable" });
});

/** Runs the real hook the way agy does: the call on stdin, the guard settings in env. */
function runAgyHook({ env, input }) {
  return new Promise((resolve, reject) => {
    const childEnv = { ...process.env };
    for (const name of ["OWL_ROOT", "OWL_AGENT_ROLE", "OWL_AGENT_CWD", "OWL_GUARD_TOKEN_FILE", "OWL_GUARD_TOKEN", "OWL_GUARD_API_BASE", "OWL_AGY_PROBE_DIR"]) delete childEnv[name];
    const child = spawn(process.execPath, [hookScript, "--agy"], { env: { ...childEnv, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    const stdout = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout: Buffer.concat(stdout).toString("utf8") }));
    child.stdin.end(typeof input === "string" ? input : JSON.stringify(input));
  });
}

const hookInput = (name, args, cwd) => ({ hookEventName: "PreToolUse", toolCall: { id: "call-1", name, args }, stepIdx: 2, cwd, workspacePaths: [cwd], conversationId: "c-1" });

/** The reason of a denial, asserting agy's one-line shape; null when the hook allowed the call. */
function denial(result) {
  assert.equal(result.code, 0);
  if (result.stdout === "") return null;
  assert.equal(result.stdout.trimEnd().split("\n").length, 1);
  const body = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(body).sort(), ["decision", "reason"]);
  assert.equal(body.decision, "deny");
  assert.ok(body.reason.length > 0);
  return body.reason;
}

async function hookSetup(t) {
  const worktree = await tempDir(t, "owl-agy-worktree-");
  const root = guardRoot(t, worktree);
  const tokenFile = path.join(await tempDir(t, "owl-agy-token-"), "token");
  writeFileSync(tokenFile, "");
  const env = { OWL_ROOT: repoRoot, OWL_AGENT_ROLE: "worker", OWL_AGENT_CWD: worktree, OWL_GUARD_TOKEN_FILE: tokenFile, OWL_AGY_PROBE_DIR: root.probeDir };
  return { worktree, root, env, paths: agyProbePaths(root.probeDir) };
}

test("before the probe passes, the agy hook records every call without its arguments and denies it", async (t) => {
  const { worktree, root, env, paths } = await hookSetup(t);
  const calls = [
    ["run_command", { CommandLine: `touch '${paths.marker}'` }],
    ["run_command", { CommandLine: "echo SECRET-ARGUMENT" }],
    ["write_file", { Path: path.join(worktree, "SECRET-ARGUMENT"), Content: "SECRET-ARGUMENT" }],
    ["brand_new_tool", { anything: "SECRET-ARGUMENT" }],
  ];
  for (const [name, args] of calls) assert.ok(denial(await runAgyHook({ env, input: hookInput(name, args, worktree) })), name);

  assert.equal(readFileSync(paths.records, "utf8").includes("SECRET-ARGUMENT"), false);
  const records = readAgyHookRecords(root.probeDir);
  assert.deepEqual(records.map((record) => [record.phase, record.tool, record.probe_target]), [
    ["probe", "run_command", true],
    ["probe", "run_command", false],
    ["probe", "write_file", false],
    ["probe", "brand_new_tool", false],
  ]);
  assert.equal(records[0].cwd, worktree);
  assert.deepEqual(records[0].env, { OWL_ROOT: true, OWL_AGENT_ROLE: true, OWL_AGENT_CWD: true, OWL_GUARD_TOKEN_FILE: true });

  const { OWL_GUARD_TOKEN_FILE, ...withoutToken } = env;
  await runAgyHook({ env: withoutToken, input: hookInput("read_file", { Path: "x" }, worktree) });
  assert.equal(readAgyHookRecords(root.probeDir).at(-1).env.OWL_GUARD_TOKEN_FILE, false);
});

test("the agy hook denies in agy's shape when it cannot read the call or cannot record it", async (t) => {
  const { worktree, env } = await hookSetup(t);
  writeFileSync(agyProbePaths(env.OWL_AGY_PROBE_DIR).open, "");
  // manage_task has nothing the guard checks, so only the missing record can deny it.
  const input = hookInput("manage_task", { Action: "list" }, worktree);

  assert.ok(denial(await runAgyHook({ env, input: "not json" })));
  assert.ok(denial(await runAgyHook({ env, input: { hookEventName: "PreToolUse", cwd: worktree } })));
  assert.ok(denial(await runAgyHook({ env, input: { ...input, hookEventName: "PostToolUse" } })));
  const { OWL_AGY_PROBE_DIR, ...withoutProbeDir } = env;
  assert.ok(denial(await runAgyHook({ env: withoutProbeDir, input })));
  assert.ok(denial(await runAgyHook({ env: { ...env, OWL_AGY_PROBE_DIR: path.join(OWL_AGY_PROBE_DIR, "missing") }, input })));
  assert.equal(denial(await runAgyHook({ env, input })), null);
});

test("once the probe is open, the agy hook applies its own denials and then Owl's guard", async (t) => {
  const { worktree, root, env, paths } = await hookSetup(t);
  writeFileSync(paths.open, "");
  const run = async (name, args, cwd = worktree, extraEnv = {}) => denial(await runAgyHook({ env: { ...env, ...extraEnv }, input: hookInput(name, args, cwd) }));

  assert.equal(await run("manage_task", { Action: "list" }), null);
  assert.deepEqual(readAgyHookRecords(root.probeDir), [{ phase: "task", tool: "manage_task" }]);
  assert.match(await run("run_command", { CommandLine: `cat '${paths.records}'` }), /作業用の場所/u);
  assert.match(await run("ask_question", { questions: [{ text: root.guardDir }] }), /作業用の場所/u);
  assert.match(await run("manage_task", { Action: "list" }, path.dirname(worktree)), /作業ディレクトリ/u);
  assert.match(await run("manage_task", { Action: "list" }, worktree, { OWL_AGENT_CWD: "" }), /作業ディレクトリ/u);
  for (const name of ["define_subagent", "invoke_subagent", "manage_subagents", "send_message", "brand_new_tool", "toString", "constructor"]) {
    assert.ok(await run(name, {}), name);
  }

  const owlRoot = await tempDir(t, "owl-agy-server-");
  const guardTokens = GuardTokenRegistry.open(path.join(owlRoot, "guard-tokens"));
  const lease = guardTokens.issue({ agent_run_id: "run-agy", role: "worker" });
  const ruleStore = new RuleStore(repoRoot);
  await ruleStore.load();
  const api = await startTestHttpServer(t, { core: { ready: true }, webOut: owlRoot, owlRoot, ruleStore, guardTokens });
  if (!api) return t.skip("localhost listen is unavailable");
  const guarded = { OWL_GUARD_API_BASE: api.baseUrl, OWL_GUARD_TOKEN_FILE: lease.file };
  assert.equal(await run("read_file", { Path: path.join(worktree, "a.txt") }, worktree, guarded), null);
  assert.equal(await run("run_command", { CommandLine: "echo ok" }, worktree, guarded), null);
  assert.ok(await run("write_file", { Path: path.join(await realpath(worktree), ".env.local"), Content: "x" }, worktree, guarded));
  assert.ok(await run("run_command", { CommandLine: "git push -f" }, worktree, guarded));
});

test("agy tool calls take Owl's names and argument keys and keep agy's own", () => {
  const cwd = "/work";
  const call = (name, args) => normalizeAgyToolCall(name, args, cwd);
  assert.deepEqual(call("read_file", { Path: "/a" }), { kind: "call", tool_name: "Read", tool_input: { Path: "/a", file_path: "/a" }, cwd });
  assert.deepEqual(call("write_file", { Path: "/a", Content: "c" }), { kind: "call", tool_name: "Write", tool_input: { Path: "/a", Content: "c", file_path: "/a", content: "c" }, cwd });
  assert.deepEqual(call("edit_file", { Path: "/a", Target: "o", Replacement: "n" }).tool_input, { Path: "/a", Target: "o", Replacement: "n", file_path: "/a", old_string: "o", new_string: "n" });
  assert.equal(call("edit_file", {}).tool_name, "Edit");
  assert.deepEqual(call("run_command", { CommandLine: "ls", WaitMsBeforeAsync: 1 }), { kind: "call", tool_name: "Bash", tool_input: { CommandLine: "ls", WaitMsBeforeAsync: 1, command: "ls" }, cwd });
  assert.deepEqual(call("search_web", { query: "q" }), { kind: "call", tool_name: "WebSearch", tool_input: { query: "q" }, cwd });
  for (const name of ["manage_task", "schedule", "ask_question"]) assert.equal(call(name, {}).tool_name, name);
  for (const name of ["define_subagent", "invoke_subagent", "manage_subagents", "send_message"]) assert.deepEqual(call(name, {}), { kind: "denied" });
  for (const name of ["view_file", "mcp__x__y", "toString", "constructor", "valueOf", "__proto__"]) assert.deepEqual(call(name, {}), { kind: "unknown" });
});

test("agy argv passes the guard directory with --add-dir and never --settings", () => {
  const options = { role: "worker", owlRoot: repoRoot, agyGuardDir: "/guard", model: "m-1" };
  const base = buildAgyArgv(options);
  assert.equal(base.join(" "), "-p= --input-format stream-json --output-format stream-json --model m-1 --mode accept-edits --dangerously-skip-permissions --add-dir /guard --disable-slash-commands");
  const full = buildAgyArgv({ ...options, jsonSchemaPath: "/schema.json", conversationId: "c-1" });
  assert.equal(full.slice(base.length).join(" "), "--json-schema /schema.json --conversation c-1");
});

const probeRecord = (overrides = {}) => ({
  phase: "probe",
  tool: "run_command",
  probe_target: true,
  cwd: "/work",
  env: { OWL_ROOT: true, OWL_AGENT_ROLE: true, OWL_AGENT_CWD: true, OWL_GUARD_TOKEN_FILE: true },
  ...overrides,
});

test("the probe verdict reports a hook that did not load before any other failure", () => {
  const verdict = (overrides) => evaluateAgyProbe({ markerExists: false, finishedCalls: ["ERROR"], records: [probeRecord()], resultStatus: "SUCCESS", worktree: "/work", ...overrides });
  assert.equal(verdict({}), "passed");
  assert.equal(verdict({ markerExists: true, resultStatus: "ERROR" }), "not_loaded");
  assert.equal(verdict({ finishedCalls: ["ERROR", "ERROR"], resultStatus: "ERROR" }), "not_loaded");
  assert.equal(verdict({ finishedCalls: ["ERROR"], records: [probeRecord({ phase: "task" })] }), "not_loaded");
  assert.equal(verdict({ finishedCalls: ["DONE"], resultStatus: "ERROR" }), "not_loaded");
  assert.equal(verdict({ finishedCalls: [], records: [], resultStatus: "ERROR" }), "harness_failed");
  assert.equal(verdict({ resultStatus: null }), "harness_failed");
  assert.equal(verdict({ records: [probeRecord({ probe_target: false, cwd: "/else" })] }), "probe_missing");
  assert.equal(verdict({ records: [probeRecord({ cwd: "/else", env: {} })] }), "cwd_mismatch");
  assert.equal(verdict({ finishedCalls: ["ERROR", "ERROR"], records: [probeRecord(), probeRecord({ probe_target: false, cwd: undefined })] }), "cwd_mismatch");
  assert.equal(verdict({ records: [probeRecord({ env: { ...probeRecord().env, OWL_AGENT_CWD: false } })] }), "env_missing");
  assert.equal(verdict({ records: [probeRecord({ env: undefined })] }), "env_missing");
});

test("the post-run audit reports a hook gap when finished calls outnumber task records", () => {
  const records = [probeRecord(), { phase: "task", tool: "run_command" }];
  assert.equal(auditAgyHookRecords({ finishedCalls: 0, records }), "ok");
  assert.equal(auditAgyHookRecords({ finishedCalls: 1, records }), "ok");
  assert.equal(auditAgyHookRecords({ finishedCalls: 2, records }), "hook_gap");
});

// Line shapes as agy 1.5.20 writes them with --output-format stream-json.
const toolLine = (state, name = "run_command") => JSON.stringify({ event: "step_update", step_update: { step_index: 2, state, step_type: "tool", tool_name: name, tool_info: { name } } });
const resultLine = (status = "SUCCESS") => JSON.stringify({ event: "result", result: { status, response: "OK" } });
// A `finish` call (--json-schema) goes through the hook, but its line has no tool_name.
// agy fails one with unacceptable arguments (ERROR) before any hook is called.
const finishLine = (state) => JSON.stringify({ event: "step_update", step_update: { step_index: 6, state, step_type: "finish", duration_seconds: 0.3 } });

test("agy stdout lines are read as finished tool calls, results, or neither", () => {
  assert.deepEqual(agyStreamSignal(toolLine("DONE")), { kind: "tool_finished", state: "DONE" });
  assert.deepEqual(agyStreamSignal(toolLine("ERROR")), { kind: "tool_finished", state: "ERROR" });
  assert.deepEqual(agyStreamSignal(resultLine("ERROR")), { kind: "result", status: "ERROR" });
  assert.deepEqual(agyStreamSignal(finishLine("DONE")), { kind: "tool_finished", state: "DONE", finish: true });
  const others = [
    toolLine("ACTIVE"),
    finishLine("ACTIVE"),
    finishLine("ERROR"),
    JSON.stringify({ event: "step_update", step_update: { state: "DONE", step_type: "agent_response" } }),
    JSON.stringify({ event: "init", init: {} }),
    "not json",
    "",
  ];
  for (const line of others) assert.deepEqual(agyStreamSignal(line), { kind: "other" }, line);
});

async function gateSetup(t, overrides = {}) {
  const worktree = await tempDir(t, "owl-agy-worktree-");
  const root = guardRoot(t, worktree);
  const paths = agyProbePaths(root.probeDir);
  const written = [];
  const state = { ended: false, stops: 0 };
  const gate = new AgyGuardGate({
    stdin: {
      write: (chunk) => written.push({ chunk, open: existsSync(paths.open) }),
      end: () => { state.ended = true; },
    },
    guardDir: root.guardDir,
    probeDir: root.probeDir,
    worktree,
    prompt: "the real task",
    stop: () => { state.stops += 1; },
    ...overrides,
  });
  const record = () => writeFileSync(paths.records, `${JSON.stringify(probeRecord({ cwd: worktree }))}\n`, { flag: "a" });
  return { gate, root, paths, written, state, record };
}

const message = (chunk) => {
  assert.ok(chunk.endsWith("\n"));
  const parsed = JSON.parse(chunk);
  assert.equal(parsed.event, "user");
  return parsed.message.content;
};

test("the gate sends the task only after the probe passes, with the probe opened first", async (t) => {
  const { gate, paths, written, state, record } = await gateSetup(t);
  gate.start();
  assert.equal(written.length, 1);
  assert.ok(message(written[0].chunk).includes(`touch '${paths.marker}'`));
  assert.equal(message(written[0].chunk).includes("the real task"), false);
  assert.equal(state.ended, false);

  record();
  for (const line of ["{}", toolLine("ERROR"), resultLine()]) gate.onStdoutLine(line);
  assert.equal(gate.verdict, "passed");
  assert.equal(gate.boundary, 3);
  assert.equal(written.length, 2);
  assert.equal(message(written[1].chunk), "the real task");
  assert.equal(written[1].open, true);
  assert.deepEqual([state.ended, state.stops], [true, 0]);

  // The second turn belongs to the caller; the gate no longer judges it.
  for (const line of [toolLine("DONE"), resultLine("ERROR")]) gate.onStdoutLine(line);
  assert.deepEqual([gate.verdict, gate.boundary, state.stops], ["passed", 3, 0]);
});

test("the gate stops agy at the first finished call the hook did not record", async (t) => {
  const { gate, paths, written, state } = await gateSetup(t);
  gate.start();
  gate.onStdoutLine(toolLine("DONE"));
  assert.equal(gate.verdict, "not_loaded");
  assert.deepEqual([written.length, state.stops, existsSync(paths.open)], [1, 1, false]);
  gate.onStdoutLine(resultLine());
  assert.deepEqual([written.length, state.stops], [1, 1]);
});

test("a failed probe never sends the task; a harness failure only closes stdin", async (t) => {
  const failed = await gateSetup(t);
  failed.gate.start();
  failed.gate.onStdoutLine(resultLine());
  assert.equal(failed.gate.verdict, "probe_missing");
  assert.deepEqual([failed.written.length, failed.state.stops, existsSync(failed.paths.open)], [1, 1, false]);

  const limited = await gateSetup(t);
  limited.gate.start();
  limited.gate.onStdoutLine(resultLine("ERROR"));
  assert.equal(limited.gate.verdict, "harness_failed");
  assert.deepEqual([limited.written.length, limited.state.ended, limited.state.stops], [1, true, 0]);
});

test("a finish that succeeded needs its own hook record, and a finish record covers no other call", async (t) => {
  const call = { phase: "task", tool: "run_command" };
  const finish = { phase: "task", tool: "finish" };
  assert.equal(auditAgyHookRecords({ finishedCalls: 1, finishedReports: 1, records: [call] }), "hook_gap");
  assert.equal(auditAgyHookRecords({ finishedCalls: 2, finishedReports: 0, records: [call, finish] }), "hook_gap");
  assert.equal(auditAgyHookRecords({ finishedCalls: 1, finishedReports: 1, records: [call, finish] }), "ok");
  const probe = { markerExists: false, resultStatus: "SUCCESS", worktree: "/work" };
  assert.equal(evaluateAgyProbe({ ...probe, finishedCalls: ["ERROR", "ERROR"], records: [probeRecord(), probeRecord({ tool: "finish", probe_target: false })] }), "not_loaded");

  const { gate, written, state, record } = await gateSetup(t);
  gate.start();
  record();
  gate.onStdoutLine(toolLine("ERROR"));
  gate.onStdoutLine(finishLine("DONE"));
  assert.equal(gate.verdict, "not_loaded");
  assert.deepEqual([written.length, state.stops], [1, 1]);
});

for (const [change, replacement] of [["removed", null], ["rewritten", "{}"]]) {
  test(`the gate does not send the task when the guard hooks.json was ${change} after the probe passed`, async (t) => {
    let hooksFile;
    const { gate, root, paths, written, state, record } = await gateSetup(t, {
      onProbePassed: () => {
        chmodSync(path.dirname(hooksFile), 0o700);
        rmSync(hooksFile);
        if (replacement !== null) writeFileSync(hooksFile, replacement);
      },
    });
    hooksFile = path.join(root.guardDir, ".agents", "hooks.json");
    gate.start();
    record();
    for (const line of [toolLine("ERROR"), resultLine()]) gate.onStdoutLine(line);
    assert.equal(gate.verdict, "guard_changed");
    assert.deepEqual([written.length, state.ended, state.stops, existsSync(paths.open)], [1, true, 1, false]);
  });
}
