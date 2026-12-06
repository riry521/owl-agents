/**
 * Reads an agy run. The provider appends one `owl.agy.result` line to agy's stdout, built from the
 * task turn's `result` event, so the readers below need no state of their own.
 */
import { agyConfiguredFailure, tokenUsageOf, type AgyConfiguredFailure, type AgyFailurePatterns } from "@owl/shared";
import { isRecord } from "@owl/shared/small-helpers";
import { providerFailed, reportInvalid } from "./errors";
import type { HarnessFailureDetail } from "./protocol";
import { CLASSIFIED_STDERR_CHARS } from "./provider-error";
import type { TokenUsage } from "./types";

const RESULT_LINE_TYPE = "owl.agy.result";
/** The record lives in this process only; dropping an old conversation just over-counts its next run. */
const MAX_TRACKED_CONVERSATIONS = 1000;
const MAX_DENIED_ACTIONS_CHARS = 500;
const USAGE_KEYS = ["input_tokens", "output_tokens", "cache_read_tokens"] as const;

/** What agy last reported per conversation. */
export type AgyConversationTotals = Map<string, { readonly usage: Record<string, unknown>; readonly num_turns: number }>;

function parseLine(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);
// A smaller value than before means agy started counting afresh.
const added = (now: unknown, before: unknown): number => (count(now) >= count(before) ? count(now) - count(before) : count(now));

const asText = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value));

/** How the process of a run ended, and the Owner's patterns for what its failure text means. */
export interface AgyFailureJudgement {
  readonly outcome: { readonly stderr: string; readonly code: number | null; readonly signal: string | null };
  readonly patterns: AgyFailurePatterns;
}

/** The configured failure a failed run matches. The response is not read: it is the model's own text. */
export function agyRunFailure(
  lines: readonly string[],
  result: Record<string, unknown>,
  { outcome, patterns }: AgyFailureJudgement,
): AgyConfiguredFailure | null {
  if (result.status === "SUCCESS" && outcome.code === 0 && outcome.signal === null) return null;
  return agyConfiguredFailure([
    asText(result.error ?? ""),
    outcome.stderr.slice(-CLASSIFIED_STDERR_CHARS),
    ...lines.filter((line) => parseLine(line) === null),
  ].join("\n"), patterns);
}

/**
 * The Owl result line for the last `result` event among `lines`; status is null when there is none.
 * agy's usage and num_turns are cumulative per conversation, also between the turns of one process
 * (observed: 10897 + 10704 = 21601), so this run's share is the difference to `totals`.
 */
export function agyFinalLine(lines: readonly string[], totals: AgyConversationTotals, judgement: AgyFailureJudgement): string {
  let result: Record<string, unknown> = {};
  for (const line of lines) {
    const event = parseLine(line);
    if (event?.event === "result" && isRecord(event.result)) result = event.result;
  }
  const id = typeof result.conversation_id === "string" ? result.conversation_id : null;
  const usage = isRecord(result.usage) ? result.usage : null;
  const before = id === null ? undefined : totals.get(id);
  if (id !== null && usage !== null) {
    totals.delete(id);
    totals.set(id, { usage, num_turns: count(result.num_turns) });
    if (totals.size > MAX_TRACKED_CONVERSATIONS) totals.delete(totals.keys().next().value as string);
  }
  return JSON.stringify({
    type: RESULT_LINE_TYPE,
    status: typeof result.status === "string" ? result.status : null,
    conversation_id: id,
    response: typeof result.response === "string" ? result.response : "",
    structured_output: result.structured_output ?? null,
    error: result.error ?? null,
    finished_reason: result.finished_reason ?? null,
    usage: usage === null ? null : Object.fromEntries(USAGE_KEYS.map((key) => [key, added(usage[key], before?.usage[key])])),
    num_turns: added(result.num_turns, before?.num_turns),
    denied_actions: result.denied_actions ?? null,
    configured_failure: agyRunFailure(lines, result, judgement),
  });
}

/** The last Owl result line of the stdout; null when there is none. */
export function parseAgyResult(stdout: string): Record<string, unknown> | null {
  let found: Record<string, unknown> | null = null;
  for (const line of stdout.split(/\r?\n/u)) {
    const parsed = parseLine(line);
    if (parsed?.type === RESULT_LINE_TYPE) found = parsed;
  }
  return found;
}

function deniedActions(result: Record<string, unknown>): string | null {
  const denied = result.denied_actions;
  if (denied === null || denied === undefined || (Array.isArray(denied) && denied.length === 0)) return null;
  return JSON.stringify(denied).slice(0, MAX_DENIED_ACTIONS_CHARS);
}

/** No harness_code: agy names none, and the classifier must not treat its text as one. */
export function agyFailureDetail(stdout: string): HarnessFailureDetail | null {
  const result = parseAgyResult(stdout);
  if (result === null) return null;
  const reported = result.error ?? result.finished_reason;
  const denied = deniedActions(result);
  const message = [
    ...(reported === null || reported === undefined ? [] : [asText(reported)]),
    ...(denied === null ? [] : [`(denied_actions: ${denied})`]),
  ].join(" ");
  const configured = result.configured_failure;
  const detail: HarnessFailureDetail = {
    ...(message ? { error: message } : {}),
    ...(configured === "usage_limit" || configured === "login_required" ? { configured_failure: configured } : {}),
  };
  return Object.keys(detail).length > 0 ? detail : null;
}

/** The structured answer when agy gave one, else its response text. */
export function unwrapAgyResult(stdout: string): string {
  const result = parseAgyResult(stdout);
  if (result === null) throw reportInvalid("agy_result_missing");
  if (result.status !== "SUCCESS") {
    throw providerFailed("provider_reported_error", { exit_code: 0, signal: null, ...agyFailureDetail(stdout), stdout });
  }
  if (isRecord(result.structured_output)) return JSON.stringify(result.structured_output);
  const response = typeof result.response === "string" ? result.response : "";
  const denied = deniedActions(result);
  // agy reports a refused permission as success with an empty answer.
  if (!response.trim() && denied !== null) throw reportInvalid(`agy_structured_output_missing:denied_actions=${denied}`);
  return response;
}

/** output_tokens already includes the thinking tokens. */
export function agyTokenUsage(stdout: string): TokenUsage | null {
  return tokenUsageOf(parseAgyResult(stdout)?.usage);
}

/** Estimated like the other CLIs: twice the average per turn, under linear growth. */
export function agyContextTokens(stdout: string): number | null {
  const turns = count(parseAgyResult(stdout)?.num_turns);
  const usage = agyTokenUsage(stdout);
  if (usage === null || turns < 1) return null;
  return Math.round((2 * ((usage.input_tokens ?? 0) + (usage.cache_read_tokens ?? 0))) / turns);
}
