import { harnessOfAdapter, PROVIDER_ERROR_RECORD_MAX_CHARS, type AgentFailureClass, type OwnerLanguage, type ProviderErrorRecord, type RateLimitInfo } from "@owl/shared";

import { AgentRuntimeError } from "./errors";
import { codexErrorInfoOf, isUsageLimitCode } from "./codex-error-info";
import { rateLimitHarness, reportedRateLimitReset, resolveRateLimitReset, type RateLimitResetInput } from "./rate-limit";

/** error_key of a 429 with no usage-limit code and no reported reset time: a short limit, not a used-up quota. */
export const RATE_LIMIT_TRANSIENT_ERROR_KEY = "provider_failed:rate_limit_transient";

/**
 * provider_error.code of a turn.failed whose resume found no conversation.
 * Why a code and not a new turn.failed field: Core already reads
 * provider_error, and a string match on the message would break when the CLI
 * rewords it. This is the only place that defines the phrase and the code.
 */
export const RESUME_FAILED_CODE = "conversation_not_found";
const CONVERSATION_NOT_FOUND_PATTERN = /no conversation found/iu;

export function isConversationNotFound(text: string): boolean {
  return CONVERSATION_NOT_FOUND_PATTERN.test(text);
}

/** How a provider process ended, as observed by Owl rather than read from its output. */
export type ProviderFailureKind =
  | "timeout"
  | "cancelled"
  | "output_too_large"
  | "spawn_error"
  | "exit"
  | "harness_error";

export interface ProviderFailureCause {
  readonly exit_code: number | null;
  readonly signal: string | null;
  readonly kind?: ProviderFailureKind;
  /** Set when Owl stopped the process: "wall" for the run time limit, "idle" for the no-output limit. */
  readonly timeout_kind?: "wall" | "idle";
  /** HTTP status the harness reported for its API failure (Claude `api_error_status`). */
  readonly harness_status?: number;
  /** Error type or subtype the harness reported for its API failure. */
  readonly harness_code?: string;
  readonly error_code?: string;
  /**
   * The harness's own verdict on whether a retry can help (opencode error
   * types without an HTTP status). Why not a made-up status such as 503: the
   * message and error_key would show a status the harness never returned. Why
   * not network words added to the message: other words in it ("not allowed")
   * could flip the string check to non-retryable.
   */
  readonly harness_transient?: boolean;
  /** Owner が設定したパターンにハーネスの失敗の文が当たったという結果。組み込みの文字列判定より優先する */
  readonly configured_failure?: "usage_limit" | "login_required";
  readonly stdout?: string;
  readonly stderr?: string;
  readonly error?: unknown;
  readonly rate_limit_evidence?: readonly RateLimitResetInput[];
}

export interface ProviderFailureClassification {
  readonly failure_class: AgentFailureClass;
  readonly error_key: string;
  readonly retry_allowed: boolean;
  readonly message: string;
  /** The harness's own first error line, for owner-facing task failures; never part of chat-visible `message`. */
  readonly detail_message?: string;
  readonly rate_limit?: RateLimitInfo;
  /** The provider's own error, masked and bounded, for the raw-error record. */
  readonly provider_error: ProviderErrorRecord;
}

interface ProviderErrorContext {
  readonly kind?: ProviderFailureKind;
  readonly timeoutKind?: "wall" | "idle";
  readonly exitCode?: number | null;
  readonly signal?: string | null;
  readonly status?: number | null;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly rateLimitInfo?: RateLimitInfo;
  readonly rateLimitTransient?: boolean;
  readonly loginRequired?: boolean;
}

// shared の isRecord は配列を除く。ここは配列も object として受けるので別に持つ。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (isRecord(error) && typeof error.message === "string") return error.message;
  return "";
}

function providerLabel(harness: string): string {
  const normalized = harness.trim().toLowerCase();
  if (normalized.includes("claude") || normalized.includes("anthropic")) return "Claude";
  if (normalized.includes("codex") || normalized.includes("openai")) return "Codex";
  if (normalized.includes("opencode")) return "opencode";
  if (normalized.length === 0) return "Provider";
  return harness.trim();
}

function statusFrom(text: string, context: ProviderErrorContext): number | null {
  if (typeof context.status === "number" && Number.isInteger(context.status)) return context.status;
  const match = text.match(/\bHTTP\s+(\d{3})\b/iu) ?? text.match(/\b(status|code)[=: ]+(\d{3})\b/iu);
  if (!match) return null;
  const value = Number(match[match.length - 1]);
  return Number.isInteger(value) ? value : null;
}

function isAuthenticationFailure(text: string, status: number | null): boolean {
  return status === 401 || /authentication_error|authentication[_ ]failed|failed to authenticate|unauthorized|invalid (?:api[-_ ]?key|token)|access token.*revoked|(?:token|oauth session).*expired|login required|not authenticated/iu.test(text);
}

function isPermissionFailure(text: string, status: number | null): boolean {
  return status === 403 || /permission denied|permission_denied|forbidden|not allowed|access denied/iu.test(text);
}

function isRateLimitFailure(text: string, status: number | null): boolean {
  return status === 429 || /rate[ _-]?limit|too many requests|usage[ _-]?limit|limit reached|hit your [^\n]*?\blimit\b|usageLimitExceeded|\b429\b/iu.test(text);
}

function isOverloadedFailure(text: string, status: number | null): boolean {
  return status === 529 || /serverOverloaded|overloaded|\b529\b/iu.test(text);
}

function isInsufficientQuotaFailure(text: string): boolean {
  return /insufficient[_ -]?quota/iu.test(text);
}

function isNetworkFailure(text: string): boolean {
  return /network|connection refused|connection reset|econnreset|enotfound|etimedout|socket|dns|fetch failed|connect(?:ion)? timeout|\b502\b|\b503\b|\b504\b/iu.test(text);
}

function isTimeoutFailure(text: string): boolean {
  return /timeout|timed out|deadline exceeded|provider_timeout/iu.test(text);
}

function isConfigurationFailure(text: string, status: number | null): boolean {
  return status === 404 || /provider_config|executable|command not found|enoent|no such file|missing .*?(?:model|credential|key|token|configuration)|(?:model|endpoint).{0,30}(?:not found|does not exist)|unknown model|adapter_not_in_allowlist|absolute_.*path_required/iu.test(text);
}

function isProtocolFailure(text: string): boolean {
  return /report_invalid|invalid (?:json|response|output|protocol)|unexpected end of input/iu.test(text);
}

function isRequestFailure(text: string, status: number | null): boolean {
  return status === 400 || /invalid_request|bad request|unsupported parameter|unsupported model/iu.test(text);
}

function isServiceFailure(text: string, status: number | null): boolean {
  return (status !== null && status >= 500) || /internal server error|service unavailable|server_error/iu.test(text);
}

function isProcessControlFailure(text: string): boolean {
  return /output (?:exceeded|too large)|cancel(?:led|ed)|provider_output_too_large|provider_cancelled/iu.test(text);
}

function isArgumentSizeFailure(text: string): boolean {
  return /\be2big\b|argument list too long|argument list.*too (?:large|long)/iu.test(text);
}

function isContextOverflowFailure(text: string): boolean {
  return /prompt is too long/iu.test(text);
}

type LabelText = (label: string) => string;
type StatusLabelText = (label: string, statusText: string) => string;

function formatResetTime(iso: string, language: OwnerLanguage): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(language === "ja" ? "ja-JP" : "en-US", {
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

interface ProviderErrorText {
  status: (status: number) => string;
  argumentSize: LabelText;
  contextOverflow: LabelText;
  auth: StatusLabelText;
  permission: StatusLabelText;
  rateLimit: (label: string, statusText: string, resetsAt: string | null) => string;
  rateLimitTransient: StatusLabelText;
  rateLimitTransientResend: string;
  loginRequired: string;
  overloaded: LabelText;
  timeout: LabelText;
  idle: LabelText;
  network: StatusLabelText;
  configuration: LabelText;
  protocol: LabelText;
  request: StatusLabelText;
  service: StatusLabelText;
  processControl: LabelText;
  conversationNotFound: LabelText;
  signal: (signal: string) => string;
  exitCode: (code: number) => string;
  unknownExit: string;
  other: (label: string, statusText: string, exitText: string) => string;
  configInvalid: (reason: string) => string;
  agyGuardUnverified: (verdict: string) => string;
  /** What to check, per guard verdict. */
  agyGuardAdvice: Readonly<Record<string, string>>;
  providerUnknown: (reason: string) => string;
  reportInvalid: (reason: string) => string;
  planInvalid: (reason: string) => string;
  reviewInvalid: (reason: string) => string;
  fallback: string;
}

// Owner-facing, so it follows the language Core put on the request.
const PROVIDER_ERROR_TEXT: Record<OwnerLanguage, ProviderErrorText> = {
  ja: {
    status: (status) => `（HTTP ${status}）`,
    argumentSize: (label) => `${label}への入力が大きすぎます（OSのコマンドサイズ上限を超えました）。プロンプトとExecutor出力のサイズを確認してください。`,
    contextOverflow: (label) => `${label}への入力がモデルのコンテキスト上限を超えました。プロンプトとExecutor出力のサイズを確認してください。`,
    auth: (label, statusText) => `${label}の認証に失敗しました${statusText}。CLI/APIキーの認証情報を更新してから、Owlを再起動してください。`,
    permission: (label, statusText) => `${label}の権限が拒否されました${statusText}。利用アカウントの権限、モデルへのアクセス権、ワークスペース権限を確認してください。`,
    rateLimit: (label, statusText, resetsAt) => resetsAt === null
      ? label + "の利用上限に達しました" + statusText + "（解除時刻は不明）。"
      : label + "の利用上限に達しました" + statusText + "。" + formatResetTime(resetsAt, "ja") + "ごろ解除される見込みです。",
    rateLimitTransient: (label, statusText) => `${label}へのリクエストが一時的に制限されました${statusText}。`,
    rateLimitTransientResend: "少し待ってから、もう一度送ってください。",
    // Only agy reports a login expiry, and a caller may pass no harness name, so the text names agy itself.
    loginRequired: "agy にログインし直してから再開してください。",
    overloaded: (label) => label + "が混み合っています。しばらくして自動で再試行します。",
    timeout: (label) => `${label}の応答がタイムアウトしました。ネットワークとモデルの状態を確認し、必要ならタイムアウト設定を見直してください。`,
    idle: (label) => `${label}が長時間進捗を出さなかったため停止しました。ネットワークとProviderの状態を確認してください。長い無出力が想定される作業ではOWL_PROVIDER_IDLE_TIMEOUT_MSを見直してください。`,
    network: (label, statusText) => `${label}へ接続できませんでした${statusText}。ネットワーク、エンドポイント、プロキシ設定を確認してください。`,
    configuration: (label) => `${label}の実行設定が不正です。Harnessの実行ファイル、モデル、環境変数、作業ディレクトリを確認してください。`,
    protocol: (label) => `${label}の応答をOwlのプロトコルとして解釈できませんでした。Harnessの出力形式とバージョンを確認してください。`,
    request: (label, statusText) => `${label}へのリクエストが拒否されました${statusText}。モデル名、リクエスト形式、Providerのエンドポイント設定を確認してください。`,
    service: (label, statusText) => `${label}側で処理に失敗しました${statusText}。Providerの稼働状況を確認してから再試行してください。`,
    processControl: (label) => `${label}の実行が中断されました（出力上限超過またはキャンセル）。入力サイズ、出力サイズ、停止要求を確認してください。`,
    conversationNotFound: (label) => `${label}の会話が見つからず、再開できませんでした。`,
    signal: (signal) => `シグナル ${signal}`,
    exitCode: (code) => `終了コード ${code}`,
    unknownExit: "原因不明の終了",
    other: (label, statusText, exitText) => `${label}が処理に失敗しました${statusText}（${exitText}）。Harnessの設定と認証を確認してください。`,
    configInvalid: (reason) => `Providerの設定が不正です（${reason}）。実行ファイル、モデル、環境変数、作業ディレクトリを確認してください。`,
    agyGuardUnverified: (verdict) => `agy の実行で Owl のガード（フック）が効いていることを確認できなかったため、失敗として扱いました（agy_guard_unverified:${verdict}）。`,
    agyGuardAdvice: {
      not_loaded: "フックを通らずにツールが動きました。agy のフック設定と版を確認してください。",
      cwd_mismatch: "agy が作業ディレクトリ以外でツールを動かしています。Owl の TMPDIR を、作業ディレクトリより後に並ぶ場所にしてください。",
      env_missing: "フックに必要な環境変数が届いていません。agy がフックへ環境変数を渡す版かを確認してください。",
      hook_gap: "実行の途中でフックが外れたため、結果は採用していません。作業ディレクトリの変更内容と、agy のフック設定と版を確認してください。",
      guard_changed: "作業を渡す前にガードの設定ファイルが消えたか書き換わりました。一時ディレクトリを掃除する仕組みがないかを確認してください。",
    },
    providerUnknown: (reason) => `Providerが見つかりません（${reason}）。Provider設定と利用可能なHarnessを確認してください。`,
    reportInvalid: (reason) => `Providerの応答がOwlのレポート契約に一致しません（${reason}）。Harnessの出力形式とバージョンを確認してください。`,
    planInvalid: (reason) => `Managerの応答がOwlの計画契約に一致しません（${reason}）。Manager用Harnessの出力形式を確認してください。`,
    reviewInvalid: (reason) => `Reviewerの応答がOwlのレビュー契約に一致しません（${reason}）。Reviewer用Harnessの出力形式を確認してください。`,
    fallback: "Agent処理に失敗しました。設定とログを確認してください。",
  },
  en: {
    status: (status) => ` (HTTP ${status})`,
    argumentSize: (label) => `The input to ${label} is too large (it exceeded the OS command size limit). Check the size of the prompt and the Executor output.`,
    contextOverflow: (label) => `The input to ${label} exceeded the model's context limit. Check the size of the prompt and the Executor output.`,
    auth: (label, statusText) => `${label} authentication failed${statusText}. Refresh the CLI or API key credentials, then restart Owl.`,
    permission: (label, statusText) => `${label} denied permission${statusText}. Check the account permissions, model access, and workspace permissions.`,
    rateLimit: (label, statusText, resetsAt) => resetsAt === null
      ? label + " hit its usage limit" + statusText + " (reset time unknown)."
      : label + " hit its usage limit" + statusText + ". It should reset around " + formatResetTime(resetsAt, "en") + ".",
    rateLimitTransient: (label, statusText) => `${label} is temporarily limiting requests${statusText}.`,
    rateLimitTransientResend: "Wait a moment, then send the message again.",
    loginRequired: "Log in to agy again, then resume.",
    overloaded: (label) => label + " is overloaded. Owl will retry shortly.",
    timeout: (label) => `${label} timed out. Check the network and the model status, and review the timeout settings if needed.`,
    idle: (label) => `${label} was stopped after producing no progress for too long. Check the network and the Provider status; for work that is expected to stay silent longer, review OWL_PROVIDER_IDLE_TIMEOUT_MS.`,
    network: (label, statusText) => `Could not connect to ${label}${statusText}. Check the network, endpoint, and proxy settings.`,
    configuration: (label) => `${label} run settings are invalid. Check the Harness executable, model, environment variables, and working directory.`,
    protocol: (label) => `${label} output could not be read as the Owl protocol. Check the Harness output format and version.`,
    request: (label, statusText) => `${label} rejected the request${statusText}. Check the model name, request format, and Provider endpoint settings.`,
    service: (label, statusText) => `${label} failed on its side${statusText}. Check the Provider status and retry.`,
    processControl: (label) => `${label} was interrupted (output limit exceeded or cancelled). Check the input size, output size, and stop requests.`,
    conversationNotFound: (label) => `${label} could not resume: the conversation was not found.`,
    signal: (signal) => `signal ${signal}`,
    exitCode: (code) => `exit code ${code}`,
    unknownExit: "exited for an unknown reason",
    other: (label, statusText, exitText) => `${label} failed${statusText} (${exitText}). Check the Harness settings and authentication.`,
    configInvalid: (reason) => `The Provider settings are invalid (${reason}). Check the executable, model, environment variables, and working directory.`,
    agyGuardUnverified: (verdict) => `The agy run is recorded as failed because Owl's guard hook could not be confirmed to hold (agy_guard_unverified:${verdict}).`,
    agyGuardAdvice: {
      not_loaded: "A tool ran without passing the hook. Check the agy hook settings and the agy version.",
      cwd_mismatch: "agy runs its tools outside the working directory. Put Owl's TMPDIR where it sorts after the working directory.",
      env_missing: "The hook did not receive the environment variables it needs. Check that this agy version passes them to hooks.",
      hook_gap: "The hook came off during the run, so the result was discarded. Check the changes in the working directory, the agy hook settings, and the agy version.",
      guard_changed: "The guard's settings file was removed or changed before the task was sent. Check for anything that cleans the temporary directory.",
    },
    providerUnknown: (reason) => `The Provider was not found (${reason}). Check the Provider settings and the available Harnesses.`,
    reportInvalid: (reason) => `The Provider output does not match Owl's report contract (${reason}). Check the Harness output format and version.`,
    planInvalid: (reason) => `The Manager output does not match Owl's plan contract (${reason}). Check the output format of the Manager Harness.`,
    reviewInvalid: (reason) => `The Reviewer output does not match Owl's review contract (${reason}). Check the output format of the Reviewer Harness.`,
    fallback: "The agent failed. Check the settings and logs.",
  },
};

/**
 * Convert provider output into a user-facing diagnosis without copying raw
 * stderr/stdout. Provider responses frequently contain access tokens, request
 * headers, or account identifiers, so raw text never appears in user-facing
 * messages. Raw output is not persisted by default; only when a role's output
 * breaks its contract does the runner keep a redacted tail of stdout/stderr
 * in the agent-output log (see output-log.ts) and reference its path.
 */
export function formatProviderError(
  harness: string,
  error: unknown,
  context: ProviderErrorContext = {},
  language: OwnerLanguage = "ja",
): string {
  const label = providerLabel(harness);
  const text = [
    errorText(error),
    context.stderr ?? "",
    context.stdout ?? "",
  ].join("\n");
  const status = statusFrom(text, context);
  const t = PROVIDER_ERROR_TEXT[language];
  const statusText = status === null ? "" : t.status(status);

  if (context.kind === "timeout") return context.timeoutKind === "idle" ? t.idle(label) : t.timeout(label);
  if (context.kind === "cancelled" || context.kind === "output_too_large") return t.processControl(label);
  if (isContextOverflowFailure(text)) return t.contextOverflow(label);
  if (isArgumentSizeFailure(text)) return t.argumentSize(label);
  if (isConversationNotFound(text)) return t.conversationNotFound(label);
  // Before the usage limit: a login expiry is paused the same way and so carries rateLimitInfo too.
  if (context.loginRequired === true) return t.loginRequired;
  if (context.rateLimitInfo !== undefined) {
    return t.rateLimit(label, statusText, context.rateLimitInfo.resets_at);
  }
  if (context.rateLimitTransient === true) return t.rateLimitTransient(label, statusText);
  if (isAuthenticationFailure(text, status)) return t.auth(label, statusText);
  if (isPermissionFailure(text, status)) return t.permission(label, statusText);
  if (isOverloadedFailure(text, status)) return t.overloaded(label);
  if (isRateLimitFailure(text, status)) return t.rateLimitTransient(label, statusText);
  if (isTimeoutFailure(text)) return t.timeout(label);
  if (isNetworkFailure(text)) return t.network(label, statusText);
  if (isConfigurationFailure(text, status)) return t.configuration(label);
  if (isProtocolFailure(text)) return t.protocol(label);
  if (isRequestFailure(text, status)) return t.request(label, statusText);
  if (isServiceFailure(text, status)) return t.service(label, statusText);
  if (isProcessControlFailure(text)) return t.processControl(label);

  const exitText = context.signal !== undefined && context.signal !== null
    ? t.signal(context.signal)
    : context.exitCode !== undefined && context.exitCode !== null
      ? t.exitCode(context.exitCode)
      : t.unknownExit;
  return t.other(label, statusText, exitText);
}

const PROVIDER_DETAIL_MAX_CHARS = 300;

/** Replaces the given secret values and credential-looking tokens in provider text with ***. */
export function maskProviderText(text: string, secrets: readonly string[] = []): string {
  return secrets
    .filter((secret) => secret.length > 0)
    .reduce((masked, secret) => masked.split(secret).join("***"), text)
    .replace(/(authorization\s*[:=]\s*|api[-_ ]?key\s*[:=]\s*|access[_ -]?token\s*[:=]\s*|secret\s*[:=]\s*)(?:"[^"]*"|'[^']*'|(?:(?:bearer|basic)\s+)?[^\s,;]+)/giu, "$1***")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/giu, "$1 ***")
    .replace(/\b(?:sk|pk|rk|key)[-_][A-Za-z0-9_-]{8,}/giu, "***")
    .replace(/\b(?:(?:xoxb|xapp)-|github_pat_)[A-Za-z0-9_-]+/gu, "***")
    .replace(/\b(?:ghp|gho)_[A-Za-z0-9]+/gu, "***")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/gu, "***");
}

/** The provider_error for a turn.failed that has no richer classification than its text and process facts. */
export function turnFailureProviderError(harness: string, cause: Partial<ProviderFailureCause> & { readonly error: unknown }): ProviderErrorRecord {
  return classifyProviderFailure(harness, { exit_code: null, signal: null, kind: "harness_error", ...cause }).provider_error;
}

/**
 * The record of one failed provider call. The message is the harness's error
 * field (cut from the start), else the end of stderr; stdout is never copied
 * because it holds model output.
 */
export function providerErrorRecord(
  harness: string,
  cause: ProviderFailureCause,
  verdict: { readonly failure_class: AgentFailureClass },
  errorKey: string,
  secrets: readonly string[] = [],
  now: Date = new Date(),
  attempt = 1,
): ProviderErrorRecord {
  const harnessText = maskProviderText(errorText(cause.error).trim(), secrets);
  const stderrText = harnessText.length > 0 ? "" : maskProviderText((cause.stderr ?? "").trim(), secrets);
  const message = harnessText.length > 0
    ? harnessText.slice(0, PROVIDER_ERROR_RECORD_MAX_CHARS)
    : stderrText.length > 0 ? stderrText.slice(-PROVIDER_ERROR_RECORD_MAX_CHARS) : null;
  return {
    harness,
    message,
    message_source: harnessText.length > 0 ? "harness_error" : message !== null ? "stderr" : null,
    code: cause.harness_code ?? cause.error_code ?? null,
    http_status: cause.harness_status ?? null,
    failure_kind: cause.kind ?? null,
    exit_code: cause.exit_code,
    signal: cause.signal,
    failure_class: verdict.failure_class,
    error_key: errorKey,
    attempt,
    recorded_at: now.toISOString(),
  };
}

/**
 * The first line of the message the harness itself reported, bounded and with
 * the given secret values and key-like tokens masked, or null when there is none worth showing. Failures
 * Owl observed itself (timeout, cancel, output limit, spawn) and rate limits
 * already say everything the owner needs.
 */
function providerErrorDetail(cause: ProviderFailureCause, verdict: FailureVerdict, secrets: readonly string[]): string | null {
  if (verdict.failure_class === "rate_limited") return null;
  if (cause.kind === "timeout" || cause.kind === "cancelled" || cause.kind === "output_too_large" || cause.kind === "spawn_error") return null;
  const line = errorText(cause.error).split(/\r?\n/u).map((part) => part.trim()).find((part) => part.length > 0);
  if (line === undefined) return null;
  const masked = maskProviderText(line, secrets);
  return masked.length > PROVIDER_DETAIL_MAX_CHARS ? `${masked.slice(0, PROVIDER_DETAIL_MAX_CHARS)}...` : masked;
}

/** Only the end of stderr is searched: the start is usually the harness banner and progress. */
export const CLASSIFIED_STDERR_CHARS = 4_096;

interface FailureVerdict {
  readonly failure_class: AgentFailureClass;
  readonly retry_allowed: boolean;
  readonly key: string;
}

const deterministic = (key: string): FailureVerdict => ({ failure_class: "deterministic", retry_allowed: false, key });
const transient = (key: string): FailureVerdict => ({ failure_class: "transient", retry_allowed: true, key });
const rateLimited = (): FailureVerdict => ({ failure_class: "rate_limited", retry_allowed: true, key: "rate_limited" });
const rateLimitTransient = (): FailureVerdict => ({ failure_class: "transient", retry_allowed: true, key: "rate_limit_transient" });
// rate_limited so that the existing Provider pause keeps the Task's counters and resumes it.
const loginRequired = (): FailureVerdict => ({ failure_class: "rate_limited", retry_allowed: true, key: "login_required" });
const USAGE_LIMIT_HARNESS_CODES: ReadonlySet<string> = new Set(["provider.rate-limit", "provider.quota"]);

function exitDescriptor(cause: ProviderFailureCause): string {
  if (cause.kind === "harness_error") {
    return cause.harness_status === undefined ? "harness_error" : `harness_error:${cause.harness_status}`;
  }
  return cause.signal !== null ? `signal:${cause.signal}` : `exit:${cause.exit_code ?? "unknown"}`;
}

/**
 * A code the harness reported for a used-up usage limit. Words in the error
 * text do not count: a 429 that only says "usage limit" is a short limit.
 */
function hasUsageLimitCode(cause: ProviderFailureCause): boolean {
  const code = cause.harness_code ?? "";
  if (isUsageLimitCode(code) || USAGE_LIMIT_HARNESS_CODES.has(code)) return true;
  const seen = new Set<object>();
  const visit = (value: unknown, depth: number): boolean => {
    if (!isRecord(value) || depth > 7 || seen.has(value)) return false;
    seen.add(value);
    const info = isRecord(value.rate_limit_info) ? value.rate_limit_info : null;
    if (info?.status === "rejected") return true;
    if (isUsageLimitCode(codexErrorInfoOf(value)?.code)) return true;
    if ([value.kind, value.type, value.code].some(isUsageLimitCode)) return true;
    if (Object.keys(value).some((key) => isUsageLimitCode(key))) return true;
    return Object.values(value).some((nested) => visit(nested, depth + 1));
  };
  return (cause.rate_limit_evidence ?? []).some((evidence) => evidence.kind === "event" && visit(evidence.event, 0));
}

/** Decides from what Owl observed and what the harness reported as structured data. */
function structuredVerdict(cause: ProviderFailureCause, resetReported: boolean): FailureVerdict | null {
  if (cause.error_code === "E2BIG") return deterministic("argument_list_too_long");
  if (cause.kind === "timeout") return transient(`timeout:${cause.timeout_kind ?? "wall"}`);
  if (cause.kind === "cancelled") return deterministic("cancelled");
  if (cause.kind === "output_too_large") return deterministic("output_too_large");
  if (cause.kind === "spawn_error") return deterministic("spawn_error");
  // 組み込みの判定を先にすると、Owner が設定したパターンが `insufficient_quota` の文に負けるため、この位置で見る。
  if (cause.configured_failure === "usage_limit") return rateLimited();
  if (cause.configured_failure === "login_required") return loginRequired();
  if (isInsufficientQuotaFailure([cause.harness_code ?? "", errorText(cause.error), cause.stderr ?? ""].join("\n"))) {
    return deterministic(exitDescriptor(cause));
  }
  if (isOverloadedFailure(cause.harness_code ?? "", cause.harness_status ?? null)) return transient(exitDescriptor(cause));
  const status = cause.harness_status;
  if (status !== 401 && status !== 403 && hasUsageLimitCode(cause)) return rateLimited();
  if (status !== undefined) {
    if (status === 401 || status === 403) return deterministic(exitDescriptor(cause));
    if (status === 429) return resetReported ? rateLimited() : rateLimitTransient();
    if (status === 408 || status >= 500) return transient(exitDescriptor(cause));
    if (status === 400 || status === 404 || status === 422) return deterministic(exitDescriptor(cause));
  }
  if (cause.harness_transient !== undefined) {
    return cause.harness_transient ? transient(exitDescriptor(cause)) : deterministic(exitDescriptor(cause));
  }
  if (cause.signal !== null && cause.signal !== "SIGKILL" && cause.signal !== "SIGTERM") {
    return deterministic(exitDescriptor(cause));
  }
  return null;
}

/**
 * Text the pattern fallback may read: the end of stderr and the error
 * message. stdout is never read, because it carries the model's own answer
 * and a word such as "socket" or "parse" in it says nothing about the failure.
 */
function classifiedText(cause: ProviderFailureCause): string {
  const stderr = cause.stderr ?? "";
  return [stderr.slice(-CLASSIFIED_STDERR_CHARS), cause.harness_code ?? "", errorText(cause.error)].join("\n");
}

function fallbackVerdict(cause: ProviderFailureCause, text: string, resetReported: boolean): FailureVerdict {
  if (isContextOverflowFailure(text)) return deterministic("context_length_exceeded");
  if (isArgumentSizeFailure(text)) return deterministic("argument_list_too_long");
  if (isInsufficientQuotaFailure(text)) return deterministic(exitDescriptor(cause));
  const status = statusFrom(text, { status: cause.harness_status ?? null });
  // Authentication, permission and configuration come before 429, so "401 Unauthorized ... rate limit" is not hidden in a rate-limit wait.
  const needsOwner = isAuthenticationFailure(text, status) || isPermissionFailure(text, status) || isConfigurationFailure(text, status);
  if (needsOwner) return { failure_class: "deterministic", retry_allowed: false, key: exitDescriptor(cause) };
  if (isOverloadedFailure(text, status)) return transient(exitDescriptor(cause));
  if (isRateLimitFailure(text, status)) return resetReported ? rateLimited() : rateLimitTransient();
  const isTransient = isNetworkFailure(text) || isTimeoutFailure(text);
  const retryDisallowed = isProtocolFailure(text);
  return {
    failure_class: isTransient ? "transient" : "deterministic",
    retry_allowed: isTransient && !retryDisallowed,
    key: exitDescriptor(cause),
  };
}

function retryAfterEvidence(text: string): RateLimitResetInput[] {
  const inputs: RateLimitResetInput[] = [];
  const pattern = /\bretry-after\s*:\s*([^\r\n]+)/giu;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    inputs.push({ kind: "retry_after", value: match[1].trim() });
  }
  return inputs;
}

/** The classified message followed by the harness's own error line, when there is one. */
export function withProviderDetail(classification: ProviderFailureClassification, language: OwnerLanguage = "ja"): string {
  const detail = classification.detail_message;
  if (detail === undefined || classification.message.includes(detail)) return classification.message;
  return `${classification.message}\n${language === "ja" ? "詳細" : "Detail"}: ${detail}`;
}

/**
 * Classification order: argument size, then how Owl saw the process end
 * (timeout, cancel, output limit, spawn failure), then the HTTP status the
 * harness reported, then an unexpected signal. Only a failure none of these
 * explain falls back to patterns in the end of stderr and the error message.
 */
export function classifyProviderFailure(
  harness: string,
  cause: ProviderFailureCause,
  language: OwnerLanguage = "ja",
  now: Date = new Date(),
  secrets: readonly string[] = [],
): ProviderFailureClassification {
  const text = classifiedText(cause);
  const inputs: RateLimitResetInput[] = [
    ...(cause.rate_limit_evidence ?? []),
    { kind: "text", text },
    ...retryAfterEvidence(text),
  ];
  const options = { harness: rateLimitHarness(harness) };
  const reported = reportedRateLimitReset(inputs, now, options);
  const verdict = structuredVerdict(cause, reported !== null) ?? fallbackVerdict(cause, text, reported !== null);
  const rateLimit = verdict.failure_class === "rate_limited"
    ? reported ?? resolveRateLimitReset(inputs, now, options)
    : undefined;
  const detail = providerErrorDetail(cause, verdict, secrets);
  const errorKey = `provider_failed:${verdict.key}`;
  return {
    failure_class: verdict.failure_class,
    error_key: errorKey,
    provider_error: providerErrorRecord(harnessOfAdapter(harness) ?? harness, cause, verdict, errorKey, secrets, now),
    retry_allowed: verdict.retry_allowed,
    ...(rateLimit !== undefined ? { rate_limit: rateLimit } : {}),
    message: formatProviderError(harness, text, {
      ...(cause.kind ? { kind: cause.kind } : {}),
      ...(cause.timeout_kind ? { timeoutKind: cause.timeout_kind } : {}),
      exitCode: cause.exit_code,
      signal: cause.signal,
      status: cause.harness_status ?? null,
      ...(rateLimit !== undefined ? { rateLimitInfo: rateLimit } : {}),
      ...(verdict.key === "rate_limit_transient" ? { rateLimitTransient: true } : {}),
      ...(verdict.key === "login_required" ? { loginRequired: true } : {}),
    }, language),
    ...(detail !== null ? { detail_message: detail } : {}),
  };
}

/**
 * The text for a session's failed turn. A session does not retry on its own,
 * so a short rate limit also tells the owner to send the message again.
 */
export function sessionFailureMessage(classification: ProviderFailureClassification, language: OwnerLanguage = "ja"): string {
  if (classification.error_key !== RATE_LIMIT_TRANSIENT_ERROR_KEY) return classification.message;
  return `${classification.message} ${PROVIDER_ERROR_TEXT[language].rateLimitTransientResend}`;
}

const PROVIDER_FAILURE_KINDS: Readonly<Record<string, ProviderFailureKind>> = {
  provider_timeout: "timeout",
  provider_cancelled: "cancelled",
  provider_output_too_large: "output_too_large",
  spawn_call_failed: "spawn_error",
  child_process_error: "spawn_error",
  stdin_close_failed: "spawn_error",
  guard_token_unavailable: "spawn_error",
  provider_reported_error: "harness_error",
  provider_rate_limited: "harness_error",
};

function failureKind(reason: string): ProviderFailureKind | undefined {
  if (reason.startsWith("provider_exit:")) return "exit";
  return PROVIDER_FAILURE_KINDS[reason];
}

function rateLimitEvidenceFrom(value: unknown): readonly RateLimitResetInput[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const evidence = value.filter((item): item is RateLimitResetInput => {
    if (!isRecord(item)) return false;
    if (item.kind === "event") return Object.prototype.hasOwnProperty.call(item, "event");
    if (item.kind === "text") return typeof item.text === "string";
    return item.kind === "retry_after" && (typeof item.value === "string" || typeof item.value === "number");
  });
  return evidence.length > 0 ? evidence : undefined;
}

/**
 * The classifiable cause of a thrown provider_failed AgentRuntimeError, or
 * null for any other error, which callers must let propagate rather than
 * misclassify. The failure kind comes from the error's reason; the rest from
 * the cause the provider or protocol layer attached.
 */
export function providerFailureCause(error: unknown): ProviderFailureCause | null {
  if (!(error instanceof AgentRuntimeError) || error.code !== "provider_failed") {
    return null;
  }
  const kind = failureKind(error.reason);
  const cause = (error as { readonly cause?: unknown }).cause;
  if (!isRecord(cause) || cause instanceof Error) {
    return {
      exit_code: null,
      signal: null,
      ...(kind ? { kind } : {}),
      ...(isRecord(cause) && typeof cause.code === "string" ? { error_code: cause.code } : {}),
      error: cause ?? error.reason,
    };
  }
  const rateLimitEvidence = rateLimitEvidenceFrom(cause.rate_limit_evidence);
  return {
    exit_code: typeof cause.exit_code === "number" ? cause.exit_code : null,
    signal: typeof cause.signal === "string" ? cause.signal : null,
    ...(kind ? { kind } : {}),
    ...(cause.timeout_kind === "wall" || cause.timeout_kind === "idle" ? { timeout_kind: cause.timeout_kind } : {}),
    ...(typeof cause.harness_status === "number" && Number.isInteger(cause.harness_status) ? { harness_status: cause.harness_status } : {}),
    ...(typeof cause.harness_code === "string" ? { harness_code: cause.harness_code } : {}),
    ...(typeof cause.harness_transient === "boolean" ? { harness_transient: cause.harness_transient } : {}),
    ...(cause.configured_failure === "usage_limit" || cause.configured_failure === "login_required" ? { configured_failure: cause.configured_failure } : {}),
    ...(typeof cause.code === "string" ? { error_code: cause.code } : {}),
    ...(rateLimitEvidence !== undefined ? { rate_limit_evidence: rateLimitEvidence } : {}),
    ...(typeof cause.stdout === "string" ? { stdout: cause.stdout } : {}),
    ...(typeof cause.stderr === "string" ? { stderr: cause.stderr } : {}),
    ...(cause.error !== undefined ? { error: cause.error } : {}),
  };
}

/** Safe display text for errors that escaped a role/runtime boundary. */
export function formatRuntimeError(error: unknown, fallback?: string, language: OwnerLanguage = "ja"): string {
  const t = PROVIDER_ERROR_TEXT[language];
  if (error instanceof AgentRuntimeError) {
    const cause = providerFailureCause(error);
    if (cause !== null) {
      return classifyProviderFailure("Provider", cause, language).message;
    }
    if (error.code === "provider_config_invalid") {
      const [kind, verdict = ""] = error.reason.split(":");
      if (kind === "agy_guard_unverified") return `${t.agyGuardUnverified(verdict)}${language === "en" ? " " : ""}${t.agyGuardAdvice[verdict] ?? ""}`;
      return t.configInvalid(error.reason);
    }
    if (error.code === "provider_unknown") {
      return t.providerUnknown(error.reason);
    }
    if (error.code === "report_invalid") {
      return t.reportInvalid(error.reason);
    }
    if (error.code === "manager_plan_invalid") {
      return t.planInvalid(error.reason);
    }
    if (error.code === "review_invalid") {
      return t.reviewInvalid(error.reason);
    }
    return error.message;
  }
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return fallback ?? t.fallback;
}
