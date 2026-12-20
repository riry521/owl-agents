import assert from "node:assert/strict";
import { existsSync, readFileSync, symlinkSync } from "node:fs";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { command, createTestCore } from "../helpers/core.mjs";
import { git } from "../helpers/git.mjs";

// The agent and the test commands are stubs; the executables are sh scripts. Core's confirmation, the digests and the records are real.

const REPO_FILES = {
  "README.md": "# sample\n",
  ".gitignore": ".venv/\nnode_modules/\n",
  "requirements.txt": "pytest\n",
  "docs/testing.md": "Run pytest.\n",
  "src/app.py": "import os\n\ndef add(a, b):\n    return a + b\n",
  "tests/test_app.py": "from src.app import add\n\ndef test_add():\n    assert add(1, 2) == 3\n",
};

const SH = "#!/bin/sh\necho 'Python 3.12.0 (stub)'\n";

async function writeFiles(dir, files) {
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), content);
  }
}

async function makeRepo(dir, files = REPO_FILES) {
  await mkdir(dir, { recursive: true });
  git(dir, "init", "--initial-branch=main");
  await writeFiles(dir, files);
  git(dir, "add", "-A");
  git(dir, "commit", "-m", "initial");
  return dir;
}

async function writeExecutable(path, body = SH) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, body);
  await chmod(path, 0o755);
}

const READY = (over = {}) => ({
  verdict: "ready",
  setup_argvs: [],
  setup_inputs: [],
  setup_outputs: [],
  test_run: { mode: "whole", whole_argv: ["{python}", "-m", "pytest", "-q"], file_argv: [], prepare_argv: [], test_patterns: ["**/test_*.py"], cwd: ".", unit: "file", unit_argv: [], unit_markers: [] },
  executables: [{ name: "python", path: ".venv/bin/python", probe_argv: ["{python}", "--version"] }],
  confirm_files: [],
  probe_argvs: [],
  sources: ["requirements.txt", "docs/testing.md", "tests/test_app.py"],
  attempts: [{ argv: ["python3", "-m", "venv", ".venv"], cwd: ".", exit_code: 0, summary: "made the venv", unit: "" }],
  installed: [],
  outside_installs: [],
  missing: [],
  notes: "one test file cannot run alone in this fixture",
  ...over,
});

/**
 * An agent that does what `plan(request, n)` says: `act(checkout)` changes the folder, `output` is the report (default: ready with .venv/bin/python).
 * `calls` holds every request.
 */
function stubAgent(plan = () => ({})) {
  const calls = [];
  return {
    calls,
    async runTestSetupInvestigation(request) {
      calls.push(request);
      const { act, output, failure } = await plan(request, calls.length);
      if (failure) return { ok: false, error: failure, invocation_id: request.invocation_id };
      if (act) await act(request.checkout);
      else await writeExecutable(join(request.checkout, ".venv/bin/python"));
      return { ok: true, invocation_id: request.invocation_id, investigation: output ?? READY() };
    },
  };
}

/** A TestCommandRunner that starts nothing; `exitOf(argv, cwd)` gives the exit code. */
function stubRunner(exitOf = () => 0) {
  const calls = [];
  const run = async (argv, cwd) => {
    calls.push({ argv: [...argv], cwd });
    const exit = exitOf(argv, cwd);
    return { exit_code: exit, timed_out: false, stdout: exit === 0 ? "Python 3.12.0 (stub)\n1 passed\n" : "FAILED tests/test_app.py::test_add\n", stderr: "", duration_ms: 1 };
  };
  return { run, calls };
}

async function open(t, { agent, runner = stubRunner() }) {
  const ctx = await createTestCore(t, { agentRunner: agent, testCommandRunner: runner.run, version: "test-setup-investigation" }, { prefix: "owl-test-setup-" });
  const register = async (name, files = REPO_FILES, extra = {}) => {
    const repo = await makeRepo(join(ctx.root, name), files);
    const created = await ctx.core.createProject(command({ name, canonical_path: repo, base_branch: "main", allowed_roots: [ctx.root], verification_plan: [], ...extra }, `project-${name}`));
    await ctx.core.whenTestSetupIdle();
    return { repo, projectId: created.data.id };
  };
  const record = (table, id) => {
    const text = ctx.db.get(`SELECT test_setup_json FROM ${table} WHERE id = ?`, id)?.test_setup_json;
    return text == null ? null : JSON.parse(text);
  };
  return { ...ctx, agent, runner, register, record };
}

test("Core confirms four environments and saves a ready command with its executables, sources, attempts and times", async (t) => {
  const pyenv = (root) => join(root, "pyenv-home", "shims", "python");
  const agent = stubAgent((request) => {
    const root = dirname(request.checkout);
    switch (request.project.name) {
      case "venv":
        return { output: READY({ setup_argvs: [["python3", "-m", "venv", ".venv"]] }) };
      case "pyenv":
        return { act: () => writeExecutable(pyenv(root)), output: READY({ executables: [{ name: "python", path: pyenv(root), probe_argv: ["{python}", "--version"] }] }) };
      case "uv":
        return { output: READY({ sources: ["requirements.txt", "docs/testing.md"], attempts: [{ argv: ["uv", "sync", "--frozen"], cwd: ".", exit_code: 0, summary: "synced" }], installed: [{ argv: ["uv", "sync", "--frozen"] }] }) };
      default:
        return {
          act: async (checkout) => { await writeExecutable(join(checkout, ".venv/bin/python")); await mkdir(join(checkout, "node_modules/.bin"), { recursive: true }); },
          output: READY({ executables: [
            { name: "python", path: ".venv/bin/python", probe_argv: ["{python}", "--version"] },
            { name: "node", path: process.execPath, probe_argv: ["{node}", "--version"] },
          ] }),
        };
    }
  });
  const runner = stubRunner();
  const ctx = await open(t, { agent, runner });

  for (const name of ["venv", "pyenv", "uv", "node"]) {
    const files = name === "node" ? { ...REPO_FILES, "package.json": '{"name":"sample"}\n' } : name === "uv" ? { ...REPO_FILES, "uv.lock": "version = 1\n" } : REPO_FILES;
    const { projectId, repo } = await ctx.register(name, files);
    const saved = ctx.record("projects", projectId);
    assert.equal(saved.status, "ready", `${name}: ${JSON.stringify(saved.missing)}`);
    assert.equal(saved.test_run.whole_argv[0], "{python}");
    const python = saved.executables.python;
    assert.equal(python.relative_to, name === "pyenv" ? null : "checkout");
    assert.equal(python.path, name === "pyenv" ? pyenv(ctx.root) : ".venv/bin/python");
    assert.match(python.version, /Python 3\.12/u);
    assert.deepEqual(saved.sources, name === "uv" ? ["requirements.txt", "docs/testing.md"] : ["requirements.txt", "docs/testing.md", "tests/test_app.py"]);
    assert.ok(saved.attempts.some((entry) => entry.by === "agent"), `${name}: the agent's attempts are kept`);
    assert.ok(saved.attempts.some((entry) => entry.by === "core"), `${name}: Core's own runs are kept`);
    assert.equal(typeof saved.confirmed_at, "string");
    assert.equal(typeof saved.investigated_at, "string");
    assert.equal(saved.confirmed.by, "core");
    assert.deepEqual(saved.setup_argvs, name === "venv" ? [["python3", "-m", "venv", ".venv"]] : []);
    assert.deepEqual(saved.test_run.setup_argvs ?? [], saved.setup_argvs);
    const resolved = python.relative_to === null ? python.path : join(repo, python.path);
    assert.ok(runner.calls.some((call) => call.argv[0] === resolved && call.argv.includes("pytest")), `${name}: the tests ran with ${resolved}`);
    if (name === "node") assert.equal(saved.executables.node.path, process.execPath);
  }
});

// ---- units: the agent picks folder or package, Core confirms the unit and saves it

// ---- AC3: Core's confirmation

// ---- AC4: investigation on change

test("a tracked file changed by Core's confirmation run is unresolved and not restored; a '..result' file is removed", async (t) => {
  const agent = stubAgent(() => ({ act: async (checkout) => { await writeExecutable(join(checkout, ".venv/bin/python")); } }));
  const base = stubRunner();
  const runner = { calls: base.calls, run: async (argv, cwd, ...rest) => {
    const outcome = await base.run(argv, cwd, ...rest);
    if (argv.includes("pytest")) {
      await writeFile(join(cwd, "README.md"), "changed by the run\n");
      await writeFile(join(cwd, "..result"), "x\n");
    }
    return outcome;
  } };
  const ctx = await open(t, { agent, runner });
  const repo = await makeRepo(join(ctx.root, "lateTracked"));
  const created = await ctx.core.createProject(command({ name: "lateTracked", canonical_path: repo, base_branch: "main", allowed_roots: [ctx.root], verification_plan: [] }, "project-late"));
  await ctx.core.whenTestSetupIdle();
  const saved = ctx.record("projects", created.data.id);
  assert.equal(saved.status, "unresolved");
  assert.ok(saved.missing.some((line) => line.includes("README.md")));
  assert.equal(readFileSync(join(repo, "README.md"), "utf8"), "changed by the run\n");
  assert.deepEqual(saved.removed_files, ["..result"]);
  assert.equal(existsSync(join(repo, "..result")), false);
});

test("a new file under a folder that became a symlink is not removed through the link", async (t) => {
  let outside = "";
  const agent = stubAgent(() => ({ act: async (checkout) => { await writeExecutable(join(checkout, ".venv/bin/python")); } }));
  const base = stubRunner();
  const runner = { calls: base.calls, run: async (argv, cwd, ...rest) => {
    const outcome = await base.run(argv, cwd, ...rest);
    if (argv.includes("pytest")) {
      await mkdir(join(cwd, "made"), { recursive: true });
      await writeFile(join(cwd, "made/new.txt"), "x\n");
      await rm(join(cwd, "made"), { recursive: true });
      symlinkSync(outside, join(cwd, "made"));
    }
    return outcome;
  } };
  const ctx = await open(t, { agent, runner });
  outside = join(ctx.root, "outside");
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, "new.txt"), "keep\n");
  const repo = await makeRepo(join(ctx.root, "linkRepo"));
  const created = await ctx.core.createProject(command({ name: "linkRepo", canonical_path: repo, base_branch: "main", allowed_roots: [ctx.root], verification_plan: [] }, "project-link"));
  await ctx.core.whenTestSetupIdle();
  assert.equal(readFileSync(join(outside, "new.txt"), "utf8"), "keep\n");
  assert.equal(ctx.record("projects", created.data.id).status, "ready");
});
