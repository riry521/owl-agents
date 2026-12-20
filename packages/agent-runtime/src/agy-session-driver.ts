import { spawn, type ChildProcess } from "node:child_process";
import { AGY_EXECUTABLE_ENV, AGY_TOOL_NAMES, appendCapped, createRunSandbox, externalJsonBlock, reapProcessGroup, signalProcessGroup } from "@owl/shared";
import { isRecord } from "@owl/shared/small-helpers";
import { AgyLaunch, type AgyProcessOutcome } from "./agy-execute";
import { agyFailureDetail, agyTokenUsage, unwrapAgyResult, type AgyConversationTotals } from "./agy-result";
import { AgentRuntimeError, providerFailed } from "./errors";
import { classifyProviderFailure, formatRuntimeError, providerFailureCause, sessionFailureMessage, turnFailureProviderError } from "./provider-error";
import { SessionActivityTracker } from "./session-activity";
import type { ProviderSession, ProviderSessionRequest, SessionEvent } from "./types";

const ADAPTER = "agy-cli/v1";
const DEFAULT_GRACE_MS = 5_000;
const STDERR_TAIL_BYTES = 64 * 1024;
const ACTIVITY_TOOL_ID = "agy";

export interface AgySessionDeps {
  readonly reapGraceMs?: number;
  /** Conversation usage totals, shared with the provider's other agy runs. */
  readonly totals: AgyConversationTotals;
  /** How much of one turn's output may be held in memory. */
  readonly maxCaptureBytes: number;
}

interface RunningTurn {
  readonly id: string;
  readonly launch: AgyLaunch;
  readonly child: ChildProcess;
  interrupted: boolean;
  done: Promise<void>;
}

function parseRecord(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function turnFailed(turnId: string, error: unknown): SessionEvent {
  const cause = providerFailureCause(error);
  if (cause !== null) {
    const classification = classifyProviderFailure(ADAPTER, cause);
    return { type: "turn.failed", turn_id: turnId, error: sessionFailureMessage(classification), ...(classification.rate_limit !== undefined ? { rate_limit: classification.rate_limit } : {}), provider_error: classification.provider_error };
  }
  // A refusal by Owl itself (guard, configuration, unreadable result): its reason code is the record.
  const reason = error instanceof AgentRuntimeError ? error.reason : error instanceof Error ? error.message : String(error);
  return { type: "turn.failed", turn_id: turnId, error: formatRuntimeError(error), provider_error: turnFailureProviderError(ADAPTER, { error: reason }) };
}

/**
 * ProviderSession on agy, which keeps no process between turns: each turn is one guarded agy launch
 * that continues the same conversation. Construct via AgySessionDriver.create().
 */
export class AgySessionDriver implements ProviderSession {
  private readonly queue: SessionEvent[] = [];
  private readonly waiters: Array<(value: IteratorResult<SessionEvent>) => void> = [];
  private readonly activity: SessionActivityTracker;
  private conversationId: string;
  /** False until a finished turn shows that the conversation holds the system prompt. */
  private promptDelivered: boolean;
  private turn: RunningTurn | null = null;
  private stopping: Promise<void> | null = null;
  private exitedFlag = false;

  private constructor(
    private readonly request: ProviderSessionRequest,
    private readonly executable: string,
    private readonly deps: AgySessionDeps,
  ) {
    this.activity = new SessionActivityTracker(request.on_activity);
    this.conversationId = request.resume_provider_session_id ?? "";
    this.promptDelivered = this.conversationId !== "";
    if (this.conversationId) this.push({ type: "session.ready", provider_session_id: this.conversationId, pid: 0 });
  }

  public static async create(request: ProviderSessionRequest, executable: string, deps: AgySessionDeps): Promise<AgySessionDriver> {
    return new AgySessionDriver(request, executable, deps);
  }

  /** Empty until agy has named the conversation. */
  public get provider_session_id(): string {
    return this.conversationId;
  }

  /** The running turn's agy; 0 between turns. */
  public get pid(): number {
    return this.turn?.child.pid ?? 0;
  }

  public get exited(): boolean {
    return this.exitedFlag;
  }

  public async send(turn: { turn_id: string; text: string; attachment_paths?: readonly string[] }): Promise<void> {
    if (this.exitedFlag || this.stopping) throw new Error("The agy session is no longer running.");
    if (this.turn) throw new Error("The agy session already has a turn in flight.");
    const text = turn.attachment_paths && turn.attachment_paths.length > 0 ? `${turn.text}\n\n${externalJsonBlock("owl-attachments", turn.attachment_paths)}` : turn.text;
    const prompt = this.promptDelivered ? text : `${this.request.system_prompt}\n\n${text}`;
    let launch: AgyLaunch | undefined;
    try {
      const env = { ...this.request.env, [AGY_EXECUTABLE_ENV]: this.executable };
      launch = new AgyLaunch({
        adapter: ADAPTER,
        role: this.request.role,
        model: this.request.model,
        effort: this.request.effort,
        invocation_id: turn.turn_id,
        prompt,
        cwd: this.request.cwd,
        env,
        ...(this.conversationId ? { provider_session_id: this.conversationId } : {}),
      }, env);
      this.turn = this.startTurn(turn.turn_id, launch);
    } catch (error) {
      launch?.dispose();
      this.push(turnFailed(turn.turn_id, error));
    }
  }

  private startTurn(turnId: string, launch: AgyLaunch): RunningTurn {
    const sandbox = createRunSandbox(launch.env);
    let child: ChildProcess;
    try {
      child = spawn(launch.argv[0]!, launch.argv.slice(1), { cwd: launch.cwd, env: sandbox.env, shell: false, stdio: ["pipe", "pipe", "pipe"], detached: true }) as ChildProcess;
    } catch (cause) {
      void sandbox.reap(undefined);
      throw providerFailed("spawn_call_failed", cause);
    }
    const running: RunningTurn = { id: turnId, launch, child, interrupted: false, done: Promise.resolve() };
    /** Streamed steps are left empty: only their line count matters to the final result. */
    const lines: string[] = [];
    let retainedBytes = 0;
    let pending = "";
    let stderr = "";
    let partial = "";
    let failure: unknown = null;

    const onLine = (line: string): void => {
      const inProbe = launch.inProbeTurn;
      launch.onStdoutLine(line);
      const event = parseRecord(line);
      const step = event?.event === "step_update" && isRecord(event.step_update) ? event.step_update : null;
      lines.push(step ? "" : line);
      if (!step) retainedBytes += Buffer.byteLength(line);
      const id = event?.event === "result" && isRecord(event.result) ? event.result.conversation_id : null;
      if (!this.conversationId && typeof id === "string" && id) {
        this.conversationId = id;
        this.push({ type: "session.ready", provider_session_id: id, pid: child.pid ?? 0 });
      }
      // The probe turn is Owl's own exchange with agy, not part of the conversation.
      if (inProbe) return;
      try { this.request.on_stdout_line?.(line); } catch { /* telemetry must not break provider I/O */ }
      if (typeof step?.text_delta === "string") {
        partial += step.text_delta;
        this.activity.toolEnded(ACTIVITY_TOOL_ID);
        this.push({ type: "turn.delta", turn_id: turnId, text: step.text_delta });
      }
      if (typeof step?.tool_name === "string") {
        const name = Object.hasOwn(AGY_TOOL_NAMES, step.tool_name) ? AGY_TOOL_NAMES[step.tool_name]!.name : step.tool_name;
        this.activity.toolStarted(ACTIVITY_TOOL_ID, "tool", name);
      }
    };

    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      if (failure) return;
      const parts = `${pending}${chunk}`.split(/\r?\n/u);
      pending = parts.pop() ?? "";
      for (const line of parts) onLine(line);
      if (retainedBytes + Buffer.byteLength(pending) > this.deps.maxCaptureBytes) {
        failure = providerFailed("provider_output_too_large", { stderr });
        signalProcessGroup(child, "SIGKILL", { skipFallbackWhenGone: true });
      }
    });
    child.stderr!.on("data", (chunk: Buffer) => { stderr = appendCapped(stderr, chunk, STDERR_TAIL_BYTES); });
    child.on("error", (cause) => { failure ??= providerFailed("child_process_error", cause); });
    // A process agy left behind would keep the pipes, and so the turn, open.
    child.once("exit", () => { void sandbox.reap(child.pid, { graceMs: this.deps.reapGraceMs }); });
    running.done = new Promise<void>((resolve) => {
      child.once("close", (code, signal) => {
        if (pending.trim() && !failure) onLine(pending);
        const outcome = { stdout: lines.join("\n"), stderr, code, signal };
        const event = this.turnResult(running, outcome, partial, failure);
        launch.dispose();
        this.turn = null;
        if (event.type === "turn.completed") this.promptDelivered = true;
        this.activity.turnEnded();
        this.push(event);
        resolve();
      });
    });
    this.activity.turnStarted();
    // Why not SIGTERM: an agy that failed the guard check gets no grace period to run tools.
    launch.start(child.stdin!, () => signalProcessGroup(child, "SIGKILL", { skipFallbackWhenGone: true }));
    return running;
  }

  private turnResult(turn: RunningTurn, outcome: AgyProcessOutcome, partial: string, failure: unknown): SessionEvent {
    let stdout = "";
    try {
      // A guard that did not hold outranks an interrupt or an oversized output.
      turn.launch.assertGuardHeld();
      if (failure) throw failure;
      stdout = turn.launch.finalStdout(outcome, this.deps.totals);
      if (outcome.code !== 0 || outcome.signal !== null) {
        throw providerFailed(`provider_exit:${outcome.code ?? "signal"}`, { exit_code: outcome.code, signal: outcome.signal, ...agyFailureDetail(stdout), stderr: outcome.stderr });
      }
      return { type: "turn.completed", turn_id: turn.id, reply: unwrapAgyResult(stdout), usage: agyTokenUsage(stdout) };
    } catch (error) {
      const guardFailed = error instanceof AgentRuntimeError && error.reason.startsWith("agy_guard_unverified:");
      if (turn.interrupted && !guardFailed) return { type: "turn.interrupted", turn_id: turn.id, partial_text: partial, usage: agyTokenUsage(stdout) };
      return turnFailed(turn.id, error);
    }
  }

  public events(): AsyncIterable<SessionEvent> {
    return {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          const event = this.queue.shift();
          if (event) return Promise.resolve({ value: event, done: false });
          if (this.exitedFlag) return Promise.resolve({ value: undefined, done: true });
          return new Promise<IteratorResult<SessionEvent>>((resolve) => this.waiters.push(resolve));
        },
      }),
    };
  }

  public async interrupt(turnId: string): Promise<boolean> {
    const turn = this.turn;
    if (!turn || turn.id !== turnId) return false;
    if (!turn.interrupted) {
      turn.interrupted = true;
      signalProcessGroup(turn.child, "SIGINT", { skipFallbackWhenGone: true });
      const graceMs = this.deps.reapGraceMs ?? DEFAULT_GRACE_MS;
      const escalate = setTimeout(() => { void reapProcessGroup(turn.child.pid, { graceMs }); }, graceMs);
      void turn.done.then(() => clearTimeout(escalate));
    }
    return true;
  }

  public stop(_reason: string, graceMs?: number): Promise<void> {
    this.stopping ??= (async () => {
      const turn = this.turn;
      if (turn) {
        await reapProcessGroup(turn.child.pid, { graceMs: graceMs ?? this.deps.reapGraceMs ?? DEFAULT_GRACE_MS });
        await turn.done;
      }
      this.end();
    })();
    return this.stopping;
  }

  public terminateImmediately(): void {
    const turn = this.turn;
    if (turn) {
      signalProcessGroup(turn.child, "SIGKILL", { skipFallbackWhenGone: true });
      // Core may exit before the process closes, so the guard directory goes now.
      turn.launch.dispose();
    }
    this.end();
  }

  private end(): void {
    if (this.exitedFlag) return;
    this.activity.processEnded();
    this.push({ type: "session.exited", exit_code: null, signal: null, stderr_tail: "" });
    this.exitedFlag = true;
    for (const resolve of this.waiters.splice(0)) resolve({ value: undefined, done: true });
  }

  private push(event: SessionEvent): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: event, done: false });
    else this.queue.push(event);
  }
}
