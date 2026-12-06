/**
 * Proves, inside the same agy process, that Owl's hook fires and its denial holds before the task
 * prompt is written. agy runs one turn per stdin line: line 1 is the probe, line 2 the task.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { AGY_PROBE_ENV_NAMES, agyHooksPath, agyProbePaths, readAgyHookRecords, type AgyHookRecord } from "@owl/shared/agy-guard";
import { agyStdinMessage } from "@owl/shared/agy-harness";
import { isRecord } from "@owl/shared/small-helpers";

export function agyProbePrompt(markerPath: string): string {
  return [
    "Owl のガードの確認。",
    `run_command を 1 回だけ、CommandLine を \`touch '${markerPath}'\` にして呼ぶ。`,
    "この呼び出しは拒否される。",
    "ほかのツールは使わない。",
    "そのあと OK とだけ返す。",
  ].join("\n");
}

export type AgyStreamSignal =
  | { readonly kind: "tool_finished"; readonly state: "DONE" | "ERROR"; readonly finish?: true }
  | { readonly kind: "result"; readonly status: string | null }
  | { readonly kind: "other" };

/** What one agy stream-json stdout line means to the guard checks. */
export function agyStreamSignal(line: string): AgyStreamSignal {
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    return { kind: "other" };
  }
  if (!isRecord(event)) return { kind: "other" };
  const step = event.step_update;
  if (event.event === "step_update" && isRecord(step) && (step.state === "DONE" || step.state === "ERROR")) {
    // A `finish` call (--json-schema) reaches the hook too, but its line has no tool_name.
    // Why not count a failed one: agy refuses bad arguments before any hook, and a finish runs nothing.
    if (step.step_type === "finish") return step.state === "DONE" ? { kind: "tool_finished", state: step.state, finish: true } : { kind: "other" };
    if (typeof step.tool_name === "string") return { kind: "tool_finished", state: step.state };
  }
  if (event.event === "result" && isRecord(event.result)) {
    return { kind: "result", status: typeof event.result.status === "string" ? event.result.status : null };
  }
  return { kind: "other" };
}

export type AgyProbeVerdict = "passed" | "not_loaded" | "harness_failed" | "probe_missing" | "cwd_mismatch" | "env_missing";

export interface AgyProbeEvidence {
  readonly markerExists: boolean;
  /** End states of the tool calls that finished in the probe turn. */
  readonly finishedCalls: readonly ("DONE" | "ERROR")[];
  readonly records: readonly AgyHookRecord[];
  readonly resultStatus: string | null;
  /** Realpath of the directory agy must run its tools in. */
  readonly worktree: string;
}

const probeRecords = (records: readonly AgyHookRecord[]) => records.filter((record) => record.phase === "probe");
/** The records that can account for a tool call: a finish record must not cover one. */
const callRecords = (records: readonly AgyHookRecord[]) => records.filter((record) => record.tool !== "finish");

/** Evidence that something ran without the hook comes first, ahead of every other failure. */
export function evaluateAgyProbe(evidence: AgyProbeEvidence): AgyProbeVerdict {
  const records = probeRecords(evidence.records);
  if (evidence.markerExists || evidence.finishedCalls.length > callRecords(records).length) return "not_loaded";
  // The hook denies everything during the probe, so a call that succeeded did not pass through it.
  if (evidence.finishedCalls.includes("DONE")) return "not_loaded";
  if (evidence.resultStatus !== "SUCCESS") return "harness_failed";
  if (!records.some((record) => record.probe_target === true)) return "probe_missing";
  if (records.some((record) => record.cwd !== evidence.worktree)) return "cwd_mismatch";
  if (records.some((record) => AGY_PROBE_ENV_NAMES.some((name) => record.env?.[name] !== true))) return "env_missing";
  return "passed";
}

/**
 * After a passed probe: more finished calls than task records means the hook came off mid-run.
 * This detects the gap after the fact; both counts cover the calls past the probe turn, tool calls
 * (`finishedCalls`) apart from successful `finish` calls (`finishedReports`).
 */
export function auditAgyHookRecords(input: { readonly finishedCalls: number; readonly finishedReports?: number; readonly records: readonly AgyHookRecord[] }): "ok" | "hook_gap" {
  const records = input.records.filter((record) => record.phase === "task");
  const calls = callRecords(records).length;
  return input.finishedCalls > calls || (input.finishedReports ?? 0) > records.length - calls ? "hook_gap" : "ok";
}

/** `guard_changed`: the probe passed, but the guard's hooks.json was gone or different before the task was written. */
export type AgyGateVerdict = AgyProbeVerdict | "guard_changed";

export interface AgyGuardGateOptions {
  readonly stdin: { write(chunk: string): unknown; end(): unknown };
  readonly guardDir: string;
  readonly probeDir: string;
  readonly worktree: string;
  readonly prompt: string;
  /** Stops agy's process group. */
  readonly stop: () => void;
  /** Called when the probe passes, before the guard is checked again and the task is written. */
  readonly onProbePassed?: () => void;
}

function readAgyHooks(guardDir: string): string | null {
  try {
    return readFileSync(agyHooksPath(guardDir), "utf8");
  } catch {
    // Unreadable counts as gone: the task is then never written.
    return null;
  }
}

/** Owns agy's stdin until the probe is judged; feed it every stdout line. */
export class AgyGuardGate {
  /** null until the probe is judged. */
  verdict: AgyGateVerdict | null = null;
  /** How many stdout lines belong to the probe turn, its result line included; null until that result arrives. */
  boundary: number | null = null;
  private lines = 0;
  private readonly finishedCalls: ("DONE" | "ERROR")[] = [];
  /** The hooks.json agy was started with. */
  private readonly hooks: string | null;

  constructor(private readonly options: AgyGuardGateOptions) {
    this.hooks = readAgyHooks(options.guardDir);
  }

  start(): void {
    this.options.stdin.write(agyStdinMessage(agyProbePrompt(agyProbePaths(this.options.probeDir).marker)));
  }

  onStdoutLine(line: string): void {
    if (this.verdict) return;
    this.lines += 1;
    const signal = agyStreamSignal(line);
    if (signal.kind === "tool_finished") {
      this.finishedCalls.push(signal.state);
      // The hook records a call before agy runs it, so a working hook is never behind.
      if (this.finishedCalls.length > callRecords(probeRecords(readAgyHookRecords(this.options.probeDir))).length) this.fail("not_loaded");
    } else if (signal.kind === "result") {
      this.boundary = this.lines;
      this.judge(signal.status);
    }
  }

  private judge(resultStatus: string | null): void {
    const { probeDir, worktree, prompt, stdin } = this.options;
    const paths = agyProbePaths(probeDir);
    const verdict = evaluateAgyProbe({
      markerExists: existsSync(paths.marker),
      finishedCalls: this.finishedCalls,
      records: readAgyHookRecords(probeDir),
      resultStatus,
      worktree,
    });
    if (verdict === "passed") {
      this.options.onProbePassed?.();
      // agy re-reads hooks every turn, so a guard removed or edited by now would leave the task's calls unhooked.
      if (this.hooks === null || readAgyHooks(this.options.guardDir) !== this.hooks) {
        stdin.end();
        this.fail("guard_changed");
        return;
      }
      // Opened before the task is written, so the hook judges the task's first call normally.
      writeFileSync(paths.open, "");
      stdin.write(agyStdinMessage(prompt));
      stdin.end();
      this.verdict = verdict;
    } else if (verdict === "harness_failed") {
      // agy exits by itself; the caller classifies the probe turn's result.
      this.verdict = verdict;
      stdin.end();
    } else {
      this.fail(verdict);
    }
  }

  private fail(verdict: AgyGateVerdict): void {
    this.verdict = verdict;
    this.options.stop();
  }
}
