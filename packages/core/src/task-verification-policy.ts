import { lstat, readFile } from "node:fs/promises";
import { parseAllDocuments } from "yaml";
import { isAbsolute, relative, resolve } from "node:path";
import { matchesGlobWithDots } from "./glob.js";
import type { TestRunUnit } from "@owl/shared/test-run-settings";
import {
  DEFAULT_VERIFICATION_POLICY_SETTINGS,
  TEST_RUN_CHECK_PREFIX,
  VERIFICATION_POLICY_SETTINGS_KEY,
  readVerificationPolicySettings,
  type PolicyCommand,
  type VerificationPolicySettings,
} from "@owl/shared/verification-policy-settings";
import type { SettingsReader } from "./owner-language";
import { readSetting, type SettingReadSpec } from "./settings-store";
import { WHOLE_DEFERRED_REASON, WHOLE_RUN_FILE } from "./test-runs.js";

/** What the Manager asked Core to check for one Task (tasks.verification_spec_json). */
export interface TaskVerificationSpec {
  readonly required_sections?: readonly string[];
  readonly required_tests?: readonly string[];
}

export type PolicyErrorKey =
  | "verification_no_output"
  | "verification_claimed_change_missing"
  | "verification_limit_exceeded"
  | "doc_empty"
  | "doc_section_missing"
  | "config_parse_failed"
  | "config_unsupported_format"
  | "test_failed"
  | "test_not_executed"
  | "test_required_not_executed"
  | "code_check_failed"
  | "code_unchecked"
  | "verification_spec_unreadable"
  | "clone_in_worktree"
  | "clone_modified";

export interface PolicyCheck {
  command_id: string;
  passed: boolean;
  file?: string;
  argv?: string[];
  exit_code?: number | null;
  timed_out?: boolean;
  /** CommandOutcome.error: the command did not start (its exit_code is then -1, not null). */
  spawn_error?: string;
  detail: string;
  stdout?: string;
  stderr?: string;
  /** Set on a failed check: what a Worker fix round is told went wrong. */
  error_key?: PolicyErrorKey;
}

export interface TypePolicyResult {
  policy: string;
  passed: boolean;
  core_checks: "executed" | "none_applicable";
  checks: PolicyCheck[];
  error_key: PolicyErrorKey | null;
  error: string | null;
}

export interface CommandOutcome {
  passed: boolean;
  exit_code?: number | null;
  timed_out?: boolean;
  stdout?: string;
  stderr?: string;
  error?: string;
}

export interface TypePolicyInput {
  type: string;
  /** Task worktree (absolute); null when the Task has none. */
  root: string | null;
  /** Files this Task changed, relative to root. */
  files: readonly string[];
  /** Tracked files this Task deleted, relative to root; a deletion is output even though nothing is left to check. */
  deletedFiles?: readonly string[];
  /** Tests Core removed because the Task had no spec_test criterion; their removal remains Task output when no other change remains. */
  removedTests?: readonly string[];
  /** The Worker report's `changes[]` entries. */
  claimedChanges: ReadonlyArray<{ file: string; action: string }>;
  /** Absolute claimed files that Core confirmed lie in a repository the Work created; they are output outside the worktree. */
  externalFiles?: readonly string[];
  spec: TaskVerificationSpec;
  settings: VerificationPolicySettings;
  /** "sole": no Project plan, so these checks are the only ones. "supplement": the Project plan decides; only static checks and test runs are added. */
  mode: "sole" | "supplement";
  runCommand: (argv: string[], cwd: string) => Promise<CommandOutcome>;
  /** Saved executables by name; "{name}" in a policy argv becomes its path (e.g. "{python}"). Nothing is replaced when absent. */
  executables?: Readonly<Record<string, string>>;
  /** Files Core's own test run already judged; those are not started again and carry no output. */
  /** Set only when the Project's own test_run resolved to an explicit off; no test runner is started then. */
  projectTestRun?: { enabled: false; reason: string } | { enabled: true; cwd: string; mode?: "per_file" | "whole" | "off"; unit?: TestRunUnit; file_argv?: readonly string[]; whole_argv?: readonly string[]; test_patterns?: readonly string[] };
  /** The report's verification.checks; a Task that deleted its tests has no test run for Core to find, so a marked passed check stands in. */
  reportedChecks?: readonly unknown[];
  coreTestRun?: { reason?: string | null; run_id: string | null; mode?: "full" | "selected"; passed_files: readonly string[]; failed_files: readonly string[]; test_files?: { passed: readonly string[]; failed: readonly string[] } };
}

/** True when a check named with the test-run mark passed with evidence and no check failed. */
export const reportsTestRun = (checks: readonly unknown[] | undefined): boolean => {
  const list = (checks ?? []).filter((c): c is Record<string, unknown> => c !== null && typeof c === "object");
  return list.every((c) => c.status !== "failed")
    && list.some((c) => c.status === "passed" && typeof c.name === "string" && c.name.startsWith(TEST_RUN_CHECK_PREFIX) && typeof c.evidence === "string" && c.evidence.trim() !== "");
};

const DELETE_ACTIONS = new Set(["delete", "deleted", "remove", "removed"]);

/** Generated by package managers; CI's --frozen-lockfile judges them, so config checks never apply (extra patterns go in config.skip_patterns). */
const LOCKFILE_PATTERNS: readonly string[] = [
  "**/pnpm-lock.yaml", "**/package-lock.json", "**/npm-shrinkwrap.json", "**/yarn.lock", "**/bun.lock", "**/bun.lockb",
  "**/Cargo.lock", "**/poetry.lock", "**/uv.lock", "**/Pipfile.lock", "**/Gemfile.lock", "**/go.sum", "**/composer.lock",
  "**/mix.lock", "**/pubspec.lock", "**/Podfile.lock", "**/flake.lock",
];

const matchesAny = (file: string, patterns: readonly string[]): boolean => patterns.some((pattern) => matchesGlobWithDots(file, pattern));
const firstRunner = (file: string, runners: readonly PolicyCommand[]): PolicyCommand | undefined => runners.find((runner) => matchesGlobWithDots(file, runner.pattern));
const expand = (argv: readonly string[], file: string, executables: Readonly<Record<string, string>> = {}): string[] =>
  argv.map((part) => Object.entries(executables).reduce((text, [name, path]) => text.replaceAll(`{${name}}`, path), part.replaceAll("{file}", file)));

function insideRoot(root: string, file: string): string | null {
  if (file.length === 0 || isAbsolute(file)) return null;
  const absolute = resolve(root, file);
  const rel = relative(root, absolute);
  return rel === "" || rel.startsWith("..") ? null : absolute;
}

async function readText(path: string, maxBytes: number): Promise<string | null> {
  const info = await lstat(path).catch(() => null);
  if (!info?.isFile() || info.size > maxBytes) return null;
  return readFile(path, "utf8").catch(() => null);
}

export const VERIFICATION_POLICY_SETTING: SettingReadSpec<VerificationPolicySettings> = {
  key: VERIFICATION_POLICY_SETTINGS_KEY,
  defaults: DEFAULT_VERIFICATION_POLICY_SETTINGS,
  read: readVerificationPolicySettings,
  readFailure: "Could not read the verification policy; using defaults.",
};

/** The stored policy settings; missing or invalid values fall back to the defaults. A failed read never blocks verification. */
export function verificationPolicySettings(reader: SettingsReader): VerificationPolicySettings {
  return readSetting(reader, VERIFICATION_POLICY_SETTING);
}

/**
 * Judge a Task's output by its type, independently of the Worker's own claim.
 * The rules (patterns, commands, limits) come from `settings`; nothing here names an extension.
 */
export async function evaluateTaskTypePolicy(input: TypePolicyInput): Promise<TypePolicyResult> {
  const { settings, spec, mode, runCommand } = input;
  const { limits } = settings;
  const root = input.root ?? "";
  const checks: PolicyCheck[] = [];
  const result: TypePolicyResult = { policy: input.type, passed: true, core_checks: "none_applicable", checks, error_key: null, error: null };
  const record = (check: PolicyCheck, key?: PolicyErrorKey): boolean => {
    checks.push(key ? { ...check, passed: false, error_key: key } : { ...check, passed: true });
    result.core_checks = "executed";
    if (key) {
      result.passed = false;
      result.error_key ??= key;
      result.error ??= check.detail;
    }
    return key === undefined;
  };
  /** Required checks that could not be run fail the Task: only Core's own checks may pass a Task without a Project. */
  const unchecked = (key: PolicyErrorKey, reason: string): void => {
    if (mode === "sole" && result.passed) record({ command_id: `policy:${key}`, passed: false, detail: reason }, key);
  };
  const limited = (files: readonly string[]): string[] => {
    if (files.length > limits.max_files_per_check) unchecked("verification_limit_exceeded", `${files.length} files changed, more than the ${limits.max_files_per_check} that can be checked.`);
    return files.slice(0, limits.max_files_per_check);
  };
  const run = async (id: string, command: PolicyCommand, file: string, key: PolicyErrorKey, cwd = root, argumentFile = file): Promise<{ ok: boolean; stdout: string }> => {
    const argv = expand(command.argv, argumentFile, input.executables);
    const core = id === "policy:test" ? input.coreTestRun : undefined;
    const corePassed = core?.passed_files.includes(file) === true || core?.test_files?.passed.includes(file) === true;
    if (core && (corePassed || core.failed_files.includes(file) || core.test_files?.failed.includes(file))) {
      const ok = corePassed;
      const detail = `Core test run ${core.run_id ?? ""}`.trimEnd();
      return { ok: record({ command_id: id, passed: ok, file, detail }, ok ? undefined : key), stdout: "" };
    }
    const outcome = await runCommand(argv, cwd);
    const detail = outcome.passed
      ? `${argv.join(" ")} passed.`
      : `${argv.join(" ")} ${outcome.timed_out ? "timed out" : outcome.error ?? `exited with code ${outcome.exit_code ?? "unknown"}`}${outcome.stderr?.trim() ? `: ${outcome.stderr.trim().slice(-500)}` : ""}`;
    const ok = record({ command_id: id, passed: outcome.passed, file, argv, exit_code: outcome.exit_code ?? null, timed_out: outcome.timed_out === true, ...(outcome.error === undefined ? {} : { spawn_error: outcome.error }), detail, stdout: outcome.stdout, stderr: outcome.stderr }, outcome.passed ? undefined : key);
    return { ok, stdout: outcome.stdout ?? "" };
  };

  if (input.type === "design") return result;
  if (input.root === null) {
    // No execution root was recorded for the Task: nothing can be inspected, so a required check cannot pass.
    if (["code", "doc", "config", "test"].includes(input.type)) {
      record({ command_id: "policy:worktree", passed: false, detail: "The Task has no worktree, so its output cannot be verified." }, "verification_no_output");
    }
    return result;
  }

  // Every claimed change must exist: a Worker that says it wrote a file it did not write is caught here.
  const deleted = new Set(input.deletedFiles ?? []);
  const externalFiles = new Set(input.externalFiles ?? []);
  for (const change of input.claimedChanges) {
    if (DELETE_ACTIONS.has(change.action.toLowerCase()) || deleted.has(change.file)) continue;
    const absolute = externalFiles.has(change.file) ? change.file : insideRoot(root, change.file);
    const exists = absolute !== null && (await lstat(absolute).catch(() => null)) !== null;
    if (!exists) record({ command_id: "policy:claimed_changes", passed: false, file: change.file, detail: `The report lists ${change.file} as changed, but it is not in the Task worktree.` }, "verification_claimed_change_missing");
  }
  const types = ["code", "doc", "config", "test"];
  if (!types.includes(input.type)) return result;
  if (input.files.length === 0 && deleted.size > 0) {
    record({ command_id: "policy:output", passed: true, detail: `The Task deleted ${deleted.size} file(s) and changed nothing else, so nothing is left to check.` });
    return result;
  }
  if (input.files.length === 0 && externalFiles.size > 0) {
    record({ command_id: "policy:output", passed: true, detail: `The Task created ${externalFiles.size} file(s) in a new repository outside its worktree, so nothing is left to check here.` });
    return result;
  }
  if (input.files.length === 0 && (input.removedTests?.length ?? 0) > 0) {
    record({ command_id: "policy:output", passed: true, detail: `Core removed ${input.removedTests?.length} unrequested test file(s), so no other output remains to check.` });
    return result;
  }
  if (input.files.length === 0) {
    record({ command_id: "policy:output", passed: false, detail: "The Task changed no files, so there is nothing to verify." }, "verification_no_output");
    return result;
  }

  const read = (file: string): Promise<string | null> => {
    const absolute = insideRoot(root, file);
    return absolute === null ? Promise.resolve(null) : readText(absolute, limits.max_read_bytes);
  };

  if (input.type === "doc") {
    const docs = limited(input.files.filter((file) => matchesAny(file, settings.doc.file_patterns)));
    if (docs.length === 0) {
      record({ command_id: "policy:doc_content", passed: false, detail: "No changed file matches a document pattern." }, "doc_empty");
      return result;
    }
    const heading = new RegExp(settings.doc.heading_pattern);
    const fold = (text: string): string => (settings.doc.section_match === "folded" ? text.normalize("NFKC").trim().toLowerCase() : text.trim());
    const headings = new Set<string>();
    for (const file of docs) {
      const text = await read(file);
      if (text === null || text.trim().length === 0) {
        record({ command_id: "policy:doc_content", passed: false, file, detail: `${file} is missing, unreadable within the size limit, or empty.` }, "doc_empty");
        continue;
      }
      record({ command_id: "policy:doc_content", passed: true, file, detail: `${file} has content.` });
      for (const line of text.split("\n")) {
        const name = heading.exec(line)?.[1];
        if (name !== undefined) headings.add(fold(name));
      }
    }
    for (const section of new Set([...settings.doc.required_sections, ...(spec.required_sections ?? [])])) {
      if (headings.has(fold(section))) record({ command_id: "policy:doc_sections", passed: true, detail: `Section "${section}" is present.` });
      else record({ command_id: "policy:doc_sections", passed: false, detail: `The required section "${section}" is not a heading in the changed documents.` }, "doc_section_missing");
    }
    return result;
  }

  if (input.type === "config") {
    const lockfiles = input.files.filter((file) => matchesAny(file, LOCKFILE_PATTERNS));
    if (lockfiles.length > 0 && lockfiles.length === input.files.length) {
      record({ command_id: "policy:config_lockfile", passed: true, detail: `Only lockfiles changed (${lockfiles.join(", ")}); they are left to the frozen-lockfile check.` });
      return result;
    }
    const candidates = limited(input.files.filter((file) => !matchesAny(file, LOCKFILE_PATTERNS) && !matchesAny(file, settings.config.skip_patterns)));
    if (candidates.length === 0) unchecked("config_unsupported_format", "Every changed file is excluded from config checks, so nothing was verified.");
    const unsupported: string[] = [];
    for (const file of candidates) {
      const checker = firstRunner(file, settings.config.checkers);
      if (checker) {
        await run("policy:config_checker", checker, file, "config_parse_failed");
      } else if (matchesAny(file, settings.config.json_patterns)) {
        const text = await read(file);
        try {
          if (text === null) throw new Error("the file could not be read within the size limit");
          JSON.parse(text);
          record({ command_id: "policy:config_json", passed: true, file, detail: `${file} parses as JSON.` });
        } catch (error) {
          record({ command_id: "policy:config_json", passed: false, file, detail: `${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}` }, "config_parse_failed");
        }
      } else if (matchesAny(file, settings.config.yaml_patterns)) {
        const text = await read(file);
        try {
          if (text === null) throw new Error("the file could not be read within the size limit");
          const errors = parseAllDocuments(text).flatMap((document) => document.errors);
          if (errors.length > 0) throw errors[0];
          record({ command_id: "policy:config_yaml", passed: true, file, detail: `${file} parses as YAML.` });
        } catch (error) {
          record({ command_id: "policy:config_yaml", passed: false, file, detail: `${file} is not valid YAML: ${error instanceof Error ? error.message : String(error)}` }, "config_parse_failed");
        }
      } else unsupported.push(file);
    }
    if (unsupported.length > 0) unchecked("config_unsupported_format", `No parser or checker is configured for: ${unsupported.join(", ")}.`);
    return result;
  }

  // Why not look at the global settings: only the Owner's explicit off for this Project is meant to stop tests;
  // no_test_marker or invalid_settings must keep running them.
  const testsOff = input.projectTestRun?.enabled === false && input.projectTestRun.reason === "explicit_off";
  const wholeDeferred = input.coreTestRun?.reason === WHOLE_DEFERRED_REASON;
  const wholeDeferredDetail = `policy:test deferred to the Work verification (${WHOLE_DEFERRED_REASON}); the whole suite runs there.`;
  const testsOffDetail = "Project test_run is off (explicit_off); test runners were not started.";

  const runTests = async (files: readonly string[]): Promise<{ executed: string[] }> => {
    const executed: string[] = [];
    if (testsOff || wholeDeferred) return { executed };
    for (const file of limited(files)) {
      const runner = firstRunner(file, settings.test.runners);
      if (!runner) continue;
      const project = input.projectTestRun;
      let command = runner;
      let cwd = root;
      let argumentFile = file;
      if (project?.enabled) {
        const projectCwd = resolve(root, project.cwd);
        const cwdRelative = relative(root, projectCwd);
        const fileRelative = relative(projectCwd, resolve(root, file));
        // Why not build a one-file command for a folder or package unit: that Project cannot run a single file.
        const byUnit = project.unit === "folder" || project.unit === "package";
        const argv = byUnit ? undefined : project.file_argv ?? (project.whole_argv?.length ? [...project.whole_argv, "{file}"] : undefined);
        const patternPath = project.mode === "per_file" ? file : fileRelative;
        if (!isAbsolute(cwdRelative) && !cwdRelative.split(/[\\/]/u).includes("..")
          && fileRelative !== "" && !isAbsolute(fileRelative) && !fileRelative.split(/[\\/]/u).includes("..")
          && (!project.test_patterns || matchesAny(patternPath, project.test_patterns)) && argv?.length) {
          command = { ...runner, argv: [...argv] };
          cwd = projectCwd;
          argumentFile = fileRelative;
        }
      }
      const outcome = await run("policy:test", command, file, "test_failed", cwd, argumentFile);
      if (outcome.ok) executed.push(file);
    }
    return { executed };
  };

  if (input.type === "test") {
    const named: string[] = [];
    for (const name of spec.required_tests ?? []) {
      const absolute = insideRoot(root, name);
      if (absolute !== null && firstRunner(name, settings.test.runners) && (await lstat(absolute).catch(() => null))?.isFile()) named.push(name);
    }
    if (testsOff) {
      record({ command_id: "policy:test", passed: true, detail: testsOffDetail });
      return result;
    }
    const { executed } = await runTests([...new Set([...input.files, ...named])]);
    for (const required of spec.required_tests ?? []) {
      if (executed.includes(required)) record({ command_id: "policy:required_tests", passed: true, detail: `Required test "${required}" ran and passed.` });
      else if (wholeDeferred) record({ command_id: "policy:required_tests", passed: true, detail: wholeDeferredDetail });
      else if (result.passed) record({ command_id: "policy:required_tests", passed: false, detail: `The required test "${required}" was not run by a passing test runner.` }, "test_required_not_executed");
    }
    if (wholeDeferred && checks.every((check) => check.command_id !== "policy:test")) record({ command_id: "policy:test", passed: true, detail: wholeDeferredDetail });
    else if (checks.every((check) => check.command_id !== "policy:test")) unchecked("test_not_executed", "No changed file matches a configured test runner.");
    return result;
  }

  // code
  if (mode === "supplement") return result;
  let executed = 0;
  for (const file of limited(input.files)) {
    const checker = firstRunner(file, settings.code.checkers);
    if (!checker) continue;
    executed += 1;
    await run("policy:code_check", checker, file, "code_check_failed");
  }
  if (testsOff && settings.code.run_test_runners) {
    record({ command_id: "policy:test", passed: true, detail: testsOffDetail });
    executed += 1;
  } else if (settings.code.run_test_runners) {
    const tests = await runTests(input.files.filter((file) => firstRunner(file, settings.test.runners)));
    executed += tests.executed.length;
  }
  // Why not add .ts to the global code.checkers/test.runners defaults: `node --check` cannot check it and the
  // defaults cannot vary per project. The Project's resolved test settings decide instead: a whole-command run
  // covers every changed file, so its result counts as the verification of this code Task. A per-file Project has
  // no whole command; there Core's selected run of the tests related to the changed files is the verification, and
  // it counts only when at least one test ran and none failed (failed files are judged by Core's own test gate).
  const core = input.coreTestRun;
  if (wholeDeferred) {
    record({ command_id: "policy:test", passed: true, detail: wholeDeferredDetail });
    executed += 1;
  } else if (core && (core.passed_files.includes(WHOLE_RUN_FILE) || core.failed_files.includes(WHOLE_RUN_FILE))) {
    const ok = core.passed_files.includes(WHOLE_RUN_FILE);
    record({ command_id: "policy:test", passed: ok, file: WHOLE_RUN_FILE, detail: `Core whole test run ${core.run_id ?? ""}`.trimEnd() }, ok ? undefined : "test_failed");
    executed += 1;
  } else if (core?.mode === "selected" && core.passed_files.length > 0 && core.failed_files.length === 0) {
    record({ command_id: "policy:test", passed: true, detail: `Core selected test run${core.run_id ? ` ${core.run_id}` : ""} passed ${core.passed_files.length} related test file(s).` });
    executed += 1;
  }
  if (executed === 0 && result.passed && reportsTestRun(input.reportedChecks)) record({ command_id: "policy:test", passed: true, detail: "The report records a passing test run." });
  else if (executed === 0 && result.passed) unchecked("code_unchecked", `No changed file matches a configured code checker or test runner. If you deleted your tests, record the run made before deleting as a verification.checks entry named "${TEST_RUN_CHECK_PREFIX}<command>" with status passed and an evidence.`);
  return result;
}
