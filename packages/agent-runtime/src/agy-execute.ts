/**
 * What one agy launch adds around the shared CLI process handling: the per-launch guard directory,
 * the probe turn that must pass before the task is written, and the checks on what came back.
 */
import { realpathSync } from "node:fs";
import {
  AGY_EXECUTABLE_ENV,
  AGY_PROBE_DIR_ENV,
  agyFailurePatterns,
  buildAgyArgv,
  createAgyGuardRoot,
  holdTempConfigFile,
  permissionHookCommand,
  readAgyHookRecords,
  removeAgyGuardRoot,
  type AgyFailurePatterns,
  type AgyGuardRoot,
} from "@owl/shared";
import { AgyGuardGate, agyStreamSignal, auditAgyHookRecords } from "./agy-guard-gate";
import { agyFinalLine, agyRunFailure, type AgyConversationTotals } from "./agy-result";
import { providerConfigInvalid, providerFailed } from "./errors";
import type { ProviderExecutionRequest } from "./types";

export interface AgyProcessOutcome {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number | null;
  readonly signal: string | null;
}

export class AgyLaunch {
  readonly argv: string[];
  readonly cwd: string;
  readonly env: Record<string, string>;
  private readonly guard: AgyGuardRoot;
  private readonly failurePatterns: AgyFailurePatterns;
  private gate: AgyGuardGate | null = null;
  private stop: () => void = () => {};
  /** Tool calls, and apart from them successful `finish` calls, that finished after the probe turn. */
  private taskCalls = 0;
  private taskReports = 0;

  /** `request.cwd` must exist; `env` is the whole environment of the launch. */
  constructor(private readonly request: ProviderExecutionRequest, env: Record<string, string>) {
    const owlRoot = env.OWL_ROOT ?? process.env.OWL_ROOT ?? process.cwd();
    const executable = env[AGY_EXECUTABLE_ENV] ?? "";
    const hookCommand = permissionHookCommand(owlRoot, { format: "agy" }).command;
    try {
      this.failurePatterns = agyFailurePatterns(env);
    } catch (error) {
      throw providerConfigInvalid(`agy_failure_patterns_invalid:${(error as Error).message}`);
    }
    try {
      this.guard = createAgyGuardRoot({ cwd: request.cwd, hookCommand });
    } catch (error) {
      throw providerConfigInvalid((error as Error).message);
    }
    try {
      // agy refuses writes when its cwd is an alias of the real directory (macOS /tmp).
      this.cwd = realpathSync(request.cwd);
      this.env = { ...env, OWL_ROOT: owlRoot, OWL_AGENT_CWD: this.cwd, [AGY_PROBE_DIR_ENV]: this.guard.probeDir };
      this.argv = [executable, ...buildAgyArgv({
        role: request.role,
        owlRoot,
        agyGuardDir: this.guard.guardDir,
        model: request.model,
        ...(request.structured_output_schema
          ? { jsonSchemaPath: holdTempConfigFile("agy-schema", ".json", JSON.stringify(request.structured_output_schema)) }
          : {}),
        ...(request.provider_session_id ? { conversationId: request.provider_session_id } : {}),
      })];
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  /** Writes the probe turn; the task follows only if the guard proves itself. */
  start(stdin: { write(chunk: string): unknown; end(): unknown; on(event: "error", listener: () => void): unknown }, stop: () => void): void {
    // An agy that died early is reported by its exit; an unhandled EPIPE would take Owl down.
    stdin.on("error", () => {});
    this.stop = stop;
    this.gate = new AgyGuardGate({ stdin, guardDir: this.guard.guardDir, probeDir: this.guard.probeDir, worktree: this.cwd, prompt: this.request.prompt, stop });
    this.gate.start();
  }

  /** True until the probe turn's result has arrived. */
  get inProbeTurn(): boolean {
    return (this.gate?.boundary ?? null) === null;
  }

  /** False for a line that must not be reported as agy's activity. */
  onStdoutLine(line: string): boolean {
    const gate = this.gate;
    if (!gate) return true;
    const inProbe = gate.boundary === null;
    const signal = agyStreamSignal(line);
    if (!inProbe && signal.kind === "tool_finished") {
      if (signal.finish) this.taskReports += 1;
      else this.taskCalls += 1;
    }
    try {
      gate.onStdoutLine(line);
    } catch {
      // The checks could not run (probe records unreadable); the missing verdict fails the run.
      this.stop();
    }
    // The probe's refused call ran nothing; counted as the task's, a shell call would block every retry.
    return !(inProbe && signal.kind === "tool_finished" && signal.state === "ERROR");
  }

  /** Throws when the guard did not hold, whatever else happened to the run. */
  assertGuardHeld(): void {
    const verdict = this.gate?.verdict;
    if (verdict === "not_loaded" || verdict === "cwd_mismatch" || verdict === "env_missing" || verdict === "guard_changed") {
      throw providerConfigInvalid(`agy_guard_unverified:${verdict}`);
    }
    if (verdict === "passed" && auditAgyHookRecords({ finishedCalls: this.taskCalls, finishedReports: this.taskReports, records: readAgyHookRecords(this.guard.probeDir) }) === "hook_gap") {
      throw providerConfigInvalid("agy_guard_unverified:hook_gap");
    }
  }

  /** agy's stdout followed by the Owl result line of the turn that answers this run. */
  finalStdout(outcome: AgyProcessOutcome, totals: AgyConversationTotals): string {
    const { stdout, stderr, code, signal } = outcome;
    const gate = this.gate;
    const lines = stdout.split(/\r?\n/u);
    const judgement = { outcome, patterns: this.failurePatterns };
    if (!gate?.verdict) {
      // No result event ended the probe turn, so the process output is all there is to judge.
      const configured = agyRunFailure(lines, {}, judgement);
      throw providerFailed("agy_guard_gate_incomplete", { exit_code: code, signal, stdout, stderr, ...(configured ? { configured_failure: configured } : {}) });
    }
    if (gate.verdict === "probe_missing") throw providerFailed("agy_guard_probe_missing", { stdout, stderr });
    const boundary = gate.boundary ?? lines.length;
    // The probe's "OK" is never the answer; its result counts only when agy failed that turn.
    const turn = gate.verdict === "passed" ? lines.slice(boundary) : lines.slice(0, boundary);
    return `${stdout}${stdout.endsWith("\n") ? "" : "\n"}${agyFinalLine(turn, totals, judgement)}\n`;
  }

  dispose(): void {
    removeAgyGuardRoot(this.guard.root);
  }
}
