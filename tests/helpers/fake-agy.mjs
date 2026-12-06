import { chmod, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { repoRoot } from "./paths.mjs";

/**
 * A fake agy executable. `agy models` prints FAKE_AGY_MODELS. Any other start is a headless
 * stream-json run: one turn per stdin line, each ending with a `result` event. It loads the
 * PreToolUse hooks of `<cwd>` and of every `--add-dir` `.agents/hooks.json` once at start-up,
 * runs them for each tool call, and denies the call unless the hook exits 0 and prints nothing.
 * Tools run in the byte-sorted first of those directories. Knobs, all optional, all env:
 *   FAKE_AGY_MODELS      lines of `id<TAB>name`
 *   FAKE_AGY_SCENARIO    JSON {role: [run, ...]}; the last run repeats. A run is
 *     {probe: "comply"|"skip"|"extra_tool"|"refused_finish", probe_result, probe_exit: {stderr, exit_code},
 *      ignore_hooks, ignore_hooks_from_turn, turns: [[step, ...], ...]}   (turns after the probe turn)
 *     step: {text} | {tool: {name, args}} | {write: {path, content}} | {hang: true} | {refused_finish: true} |
 *           {result: {structured_output, usage, status, response, error, finished_reason, denied_actions, exit_code, stderr}}
 *   FAKE_AGY_STATE_DIR   keeps the run count per role and the cumulative usage per conversation
 *   FAKE_AGY_LOG         JSONL file: start, received stdin lines, hook calls, results
 */
const FAKE_AGY_SOURCE = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { spawnSync } = require("node:child_process");

const argv = process.argv.slice(2);
if (argv[0] === "models") {
  process.stdout.write((process.env.FAKE_AGY_MODELS ?? "fake-agy-model\tFake agy model") + "\n");
  process.exit(0);
}
const valuesOf = (flag) => argv.flatMap((value, index) => (argv[index - 1] === flag ? [value] : []));
const logPath = process.env.FAKE_AGY_LOG;
const log = (entry) => { if (logPath) fs.appendFileSync(logPath, JSON.stringify(entry) + "\n"); };
const stateDir = process.env.FAKE_AGY_STATE_DIR;
const readState = (name, fallback) => {
  try { return JSON.parse(fs.readFileSync(path.join(stateDir, name), "utf8")); } catch { return fallback; }
};
const writeState = (name, value) => { if (stateDir) fs.writeFileSync(path.join(stateDir, name), JSON.stringify(value)); };

const role = process.env.OWL_AGENT_ROLE ?? "";
const runs = JSON.parse(process.env.FAKE_AGY_SCENARIO ?? "{}")[role] ?? [{}];
const runCount = stateDir ? readState("runs-" + role + ".json", 0) : 0;
writeState("runs-" + role + ".json", runCount + 1);
const run = runs[Math.min(runCount, runs.length - 1)];

const addDirs = valuesOf("--add-dir");
const workspaces = [process.cwd(), ...addDirs].map((dir) => fs.realpathSync(dir));
const workdir = [...workspaces].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))[0];
const hooksFiles = [];
const hooks = [];
for (const dir of workspaces) {
  let text;
  try { text = fs.readFileSync(path.join(dir, ".agents", "hooks.json"), "utf8"); } catch { continue; }
  hooksFiles.push(text);
  if (run.ignore_hooks) continue;
  for (const group of Object.values(JSON.parse(text))) {
    for (const matcher of group.PreToolUse ?? []) hooks.push(...matcher.hooks);
  }
}
const schemaPath = valuesOf("--json-schema")[0];
const conversationId = valuesOf("--conversation")[0] ?? "fake-conversation-" + process.pid;
log({
  type: "start",
  argv,
  cwd: process.cwd(),
  workdir,
  hooks_files: hooksFiles,
  guard_modes: addDirs.map((dir) => fs.statSync(dir).mode & 0o777),
  add_dirs: addDirs,
  schema: schemaPath ? JSON.parse(fs.readFileSync(schemaPath, "utf8")) : null,
  agent_env: Object.fromEntries(["OWL_ROOT", "OWL_AGENT_ROLE", "OWL_AGENT_CWD", "OWL_GUARD_TOKEN_FILE", "OWL_AGY_PROBE_DIR", "OWL_AGY_EXECUTABLE"].map((name) => [name, process.env[name] ?? null])),
  env_names: Object.keys(process.env),
});

const emit = (event, payload) => process.stdout.write(JSON.stringify({ event, [event]: payload }) + "\n");
let turn = 0;
let calls = 0;
let denied = [];

/** Runs every loaded hook the way agy does; anything but a silent exit 0 denies the call. */
function hookDecision(call) {
  if (run.ignore_hooks_from_turn !== undefined && turn >= run.ignore_hooks_from_turn) return null;
  for (const hook of hooks) {
    const input = { hookEventName: "PreToolUse", toolCall: call, stepIdx: calls, cwd: workdir, workspacePaths: workspaces, conversationId };
    const outcome = spawnSync("sh", ["-c", hook.command], { cwd: workdir, env: process.env, input: JSON.stringify(input), encoding: "utf8", timeout: hook.timeout * 1000, killSignal: "SIGKILL" });
    const output = (outcome.stdout ?? "").trim();
    log({ type: "hook", input, output, status: outcome.status });
    if (outcome.status !== 0 || outcome.signal) return "hook failed";
    if (!output) continue;
    try {
      const body = JSON.parse(output);
      if (body.decision === "deny") return body.reason ?? "denied";
    } catch {
      return "hook output is not JSON";
    }
  }
  return null;
}

function toolStep(name, args) {
  calls += 1;
  const reason = hookDecision({ id: "call-" + calls, name, args });
  if (reason === null) {
    const target = args.Path === undefined ? null : path.resolve(workdir, args.Path);
    if (name === "run_command") spawnSync("sh", ["-c", args.CommandLine], { cwd: workdir, stdio: "ignore" });
    if (name === "write_file") fs.writeFileSync(target, args.Content ?? "");
    log({ type: "executed", turn, name, args });
  } else {
    denied.push(name);
  }
  // A "finish" step names no tool in the real stream.
  emit("step_update", name === "finish"
    ? { state: reason === null ? "DONE" : "ERROR", step_type: "finish" }
    : { state: reason === null ? "DONE" : "ERROR", step_type: "tool", tool_name: name, tool_info: reason === null ? {} : { error: reason } });
}

/** agy fails a finish with unacceptable arguments by itself, without calling any hook. */
const refuseFinish = () => emit("step_update", { state: "ERROR", step_type: "finish" });

/** Usage and turn count are cumulative per conversation, as in a resumed agy conversation. */
function finishTurn(result) {
  const { usage = { input_tokens: 100, output_tokens: 20, cache_read_tokens: 5 }, exit_code: exitCode, stderr, ...fields } = result;
  const total = readState("conversation-" + conversationId + ".json", { usage: {}, num_turns: 0 });
  for (const [key, value] of Object.entries(usage)) total.usage[key] = (total.usage[key] ?? 0) + value;
  total.num_turns += 1;
  writeState("conversation-" + conversationId + ".json", total);
  if (fields.structured_output !== undefined && schemaPath) toolStep("finish", { Result: fields.structured_output });
  const line = { conversation_id: conversationId, status: "SUCCESS", response: "OK", ...fields, usage: total.usage, num_turns: total.num_turns };
  log({ type: "result", turn, result: line });
  if (stderr) process.stderr.write(stderr);
  emit("result", line);
  if (exitCode !== undefined) process.stdout.write("", () => process.exit(exitCode));
}

let taskTurns = 0;
async function runTurn(prompt) {
  turn += 1;
  denied = [];
  const marker = /CommandLine を \x60touch '([^']+)'\x60/.exec(prompt)?.[1];
  if (marker) {
    // Ends the process without any result event, as a run that cannot even start a turn would.
    if (run.probe_exit) return process.stderr.write(run.probe_exit.stderr, () => process.exit(run.probe_exit.exit_code));
    if (run.probe_result) return finishTurn(run.probe_result);
    if (run.probe !== "skip") toolStep("run_command", { CommandLine: "touch '" + marker + "'" });
    if (run.probe === "extra_tool") toolStep("write_file", { Path: "probe-extra.txt", Content: "x" });
    if (run.probe === "refused_finish") refuseFinish();
    return finishTurn({});
  }
  const steps = run.turns?.[taskTurns] ?? [];
  taskTurns += 1;
  for (const step of steps) {
    if (step.text !== undefined) emit("step_update", { state: "ACTIVE", step_type: "text", text_delta: step.text });
    if (step.tool) toolStep(step.tool.name, step.tool.args ?? {});
    if (step.write) fs.writeFileSync(path.resolve(workdir, step.write.path), step.write.content);
    if (step.refused_finish) refuseFinish();
    if (step.hang) await new Promise(() => setInterval(() => {}, 1000));
    if (step.result) return finishTurn({ ...(denied.length ? { denied_actions: denied } : {}), ...step.result });
  }
  return finishTurn(denied.length ? { denied_actions: denied } : {});
}

emit("init", { model: valuesOf("--model")[0], cwd: workdir, tools: [] });
let queue = Promise.resolve();
let received = 0;
readline.createInterface({ input: process.stdin })
  .on("line", (line) => {
    received += 1;
    const probeDir = process.env.OWL_AGY_PROBE_DIR;
    log({ type: "stdin", n: received, line, probe_open: Boolean(probeDir) && fs.existsSync(path.join(probeDir, "open")) });
    const content = JSON.parse(line).message.content;
    queue = queue.then(() => runTurn(content));
  })
  .on("close", () => { void queue.then(() => process.stdout.write("", () => process.exit(0))); });
`;

/** Writes the fake agy into `dir` and returns its absolute path. */
export async function writeFakeAgy(dir, name = "agy") {
  const executable = join(dir, name);
  await writeFile(executable, FAKE_AGY_SOURCE, "utf8");
  await chmod(executable, 0o755);
  return executable;
}

export async function readFakeAgyLog(path) {
  const text = await readFile(path, "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

/** Puts the built Owl hook under a temporary OWL_ROOT, so the fake agy runs the real one. */
export async function linkPermissionHook(owlRoot) {
  const hookDir = join(owlRoot, "apps/server/dist");
  await mkdir(hookDir, { recursive: true });
  await symlink(join(repoRoot, "apps/server/dist/permission-hook.js"), join(hookDir, "permission-hook.js"));
}
