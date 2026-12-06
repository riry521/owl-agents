import { buildAgentPermissionArgs, type AgentPermissionRole } from "./permission-args.js";

export const AGY_ADAPTER = "agy-cli/v1";
export const AGY_EXECUTABLE_ENV = "OWL_AGY_EXECUTABLE";
export const AGY_QUOTA_PATTERNS_ENV = "OWL_AGY_QUOTA_PATTERNS";
export const AGY_LOGIN_PATTERNS_ENV = "OWL_AGY_LOGIN_PATTERNS";
/** Defaults only: agy's real messages are unobserved, so the Owner can replace them. */
export const DEFAULT_AGY_QUOTA_PATTERNS: readonly string[] = ["quota", "rate limit", "resource_exhausted", "exhausted", "429", "usage limit"];
export const DEFAULT_AGY_LOGIN_PATTERNS: readonly string[] = ["login", "log in", "sign in", "unauthenticated", "not authenticated", "credentials"];

export interface AgyFailurePatterns {
  readonly quota: readonly string[];
  readonly login: readonly string[];
}

export type AgyConfiguredFailure = "usage_limit" | "login_required";

/** Throws, naming the key, for a setting that is not a JSON array of strings. An empty array matches nothing. */
export function agyFailurePatterns(env: Readonly<Record<string, string | undefined>>): AgyFailurePatterns {
  return {
    quota: patternSetting(env, AGY_QUOTA_PATTERNS_ENV, DEFAULT_AGY_QUOTA_PATTERNS),
    login: patternSetting(env, AGY_LOGIN_PATTERNS_ENV, DEFAULT_AGY_LOGIN_PATTERNS),
  };
}

function patternSetting(env: Readonly<Record<string, string | undefined>>, key: string, fallback: readonly string[]): readonly string[] {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    value = undefined;
  }
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) throw new Error(`${key} must be a JSON array of strings.`);
  // An empty pattern would be part of every text.
  return value.filter((item) => item.length > 0);
}

/** Case-insensitive substring match against a failed run's text; the usage limit is judged first. */
export function agyConfiguredFailure(text: string, patterns: AgyFailurePatterns): AgyConfiguredFailure | null {
  const haystack = text.toLowerCase();
  const matches = (list: readonly string[]) => list.some((pattern) => haystack.includes(pattern.toLowerCase()));
  if (matches(patterns.quota)) return "usage_limit";
  return matches(patterns.login) ? "login_required" : null;
}

/** Model ids from `agy models`, one `id<TAB>name` line each; its progress line has no tab. */
export function parseAgyModels(stdout: string): string[] {
  const ids = stdout.split("\n").flatMap((line) => {
    const tab = line.indexOf("\t");
    const id = tab < 0 ? "" : line.slice(0, tab).trim();
    return id ? [id] : [];
  });
  return [...new Set(ids)];
}

/**
 * Tool and argument names as agy's PreToolUse hook receives them, observed with two models
 * (T9 report 01M8R40EG3WDRN2EZ4XHHHK20Y). `init.tools` lists other names and is not used.
 * `keys` maps agy's argument names to the ones Owl's guard reads.
 */
export const AGY_TOOL_NAMES: Readonly<Record<string, { readonly name: string; readonly keys: Readonly<Record<string, string>> }>> = {
  read_file: { name: "Read", keys: { Path: "file_path" } },
  write_file: { name: "Write", keys: { Path: "file_path", Content: "content" } },
  edit_file: { name: "Edit", keys: { Path: "file_path", Target: "old_string", Replacement: "new_string" } },
  run_command: { name: "Bash", keys: { CommandLine: "command" } },
  search_web: { name: "WebSearch", keys: {} },
  manage_task: { name: "manage_task", keys: {} },
  schedule: { name: "schedule", keys: {} },
  ask_question: { name: "ask_question", keys: {} },
};

/** Denied: whether the hook fires inside a subagent is unconfirmed. */
const AGY_DENIED_TOOLS: ReadonlySet<string> = new Set(["define_subagent", "invoke_subagent", "manage_subagents", "send_message"]);

export type AgyToolCall =
  | { readonly kind: "call"; readonly tool_name: string; readonly tool_input: Record<string, unknown>; readonly cwd: string }
  | { readonly kind: "denied" }
  /** A name Owl cannot judge: the guard lets unfamiliar names and argument keys through unchecked. */
  | { readonly kind: "unknown" };

/** The name and input Owl's guard reads for an agy tool call; the original keys stay. */
export function normalizeAgyToolCall(name: string, args: Readonly<Record<string, unknown>>, cwd: string): AgyToolCall {
  if (AGY_DENIED_TOOLS.has(name)) return { kind: "denied" };
  if (!Object.hasOwn(AGY_TOOL_NAMES, name)) return { kind: "unknown" };
  const mapped = AGY_TOOL_NAMES[name];
  const tool_input: Record<string, unknown> = { ...args };
  for (const [from, to] of Object.entries(mapped.keys)) if (Object.hasOwn(args, from)) tool_input[to] = args[from];
  return { kind: "call", tool_name: mapped.name, tool_input, cwd };
}

/** One stdin line of `--input-format stream-json`; agy runs one turn per line. */
export function agyStdinMessage(text: string): string {
  return `${JSON.stringify({ event: "user", message: { content: text } })}\n`;
}

export interface AgyArgvOptions {
  readonly role: AgentPermissionRole;
  readonly owlRoot: string;
  readonly agyGuardDir: string;
  readonly model: string;
  readonly jsonSchemaPath?: string;
  readonly conversationId?: string;
}

export function buildAgyArgv(options: AgyArgvOptions): string[] {
  return [
    // `-p` alone exits with code 2 next to --input-format; the prompt comes from stdin.
    "-p=",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--model", options.model,
    "--mode", "accept-edits",
    ...buildAgentPermissionArgs(options.role, "agy", { owlRoot: options.owlRoot, agyGuardDir: options.agyGuardDir }),
    "--disable-slash-commands",
    ...(options.jsonSchemaPath ? ["--json-schema", options.jsonSchemaPath] : []),
    ...(options.conversationId ? ["--conversation", options.conversationId] : []),
  ];
}
