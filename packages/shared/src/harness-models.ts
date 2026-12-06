/** Agent CLIs Owl runs models through. */
export type ModelHarness = "claude" | "codex" | "opencode" | "agy";

/** Harnesses that have a default model; opencode and agy have none and always need an explicit one. */
export type DefaultModelHarness = "claude" | "codex";

export const CLAUDE_SONNET_5_5_MODEL = "claude-sonnet-5-5";
export const CLAUDE_HAIKU_5_5_MODEL = "claude-haiku-5-5";
export const CLAUDE_OPUS_5_5_MODEL = "claude-opus-5-5";
export const CLAUDE_FABLE_5_2_MODEL = "claude-fable-5-2";

/** Model each harness uses when no role or Executor setting names one. */
export const DEFAULT_HARNESS_MODELS: Readonly<Record<DefaultModelHarness, string>> = {
  claude: CLAUDE_SONNET_5_5_MODEL,
  codex: "gpt-5.6-terra",
};

export const CODEX_GPT_6_LUNA_MODEL = "gpt-6-luna";

/**
 * Codex model slugs Owl accepts without reading the Codex CLI's local model
 * catalog. The catalog adds to this list; it never removes from it.
 */
export const CODEX_BUILTIN_MODELS: readonly string[] = [
  "gpt-6-astra",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-reserve",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "gpt-5.5",
  "codex-auto-review",
];

/**
 * Harness of a built-in provider id. Custom providers return null: their
 * endpoints serve models Owl cannot enumerate.
 */
export function builtinProviderHarness(providerId: string): ModelHarness | null {
  const normalized = providerId.trim().toLowerCase();
  if (normalized === "anthropic" || normalized === "claude") return "claude";
  if (normalized === "openai" || normalized === "codex" || normalized === "openai/codex") return "codex";
  if (normalized === "opencode") return "opencode";
  if (normalized === "agy") return "agy";
  return null;
}

/** Harness an adapter id (`claude-cli/v1`, `codex`, `opencode-serve/v1`, ...) runs on; null when unknown. */
export function harnessOfAdapter(adapter: string | undefined): ModelHarness | null {
  const normalized = adapter?.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "claude" || normalized.startsWith("claude-cli/") || normalized.startsWith("claude/")) return "claude";
  if (normalized === "codex" || normalized.startsWith("codex-cli/") || normalized.startsWith("codex/")) return "codex";
  if (normalized === "opencode" || normalized.startsWith("opencode-serve/") || normalized.startsWith("opencode/")) return "opencode";
  if (normalized === "agy" || normalized.startsWith("agy-cli/") || normalized.startsWith("agy/")) return "agy";
  return null;
}

export interface CodexCatalogModel {
  readonly slug: string;
  /** False for models the Codex CLI hides from its own model picker. */
  readonly listed: boolean;
}

/**
 * Parse the Codex CLI's `models_cache.json` (`{ models: [{ slug, visibility }] }`).
 * Returns the models in catalog order; malformed entries are skipped.
 */
export function parseCodexModelsCache(text: string): CodexCatalogModel[] {
  const parsed = JSON.parse(text) as unknown;
  const models = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as { models?: unknown }).models
    : undefined;
  if (!Array.isArray(models)) throw new Error("Codex model catalog has no models list");
  const seen = new Set<string>();
  const result: CodexCatalogModel[] = [];
  for (const entry of models) {
    if (!entry || typeof entry !== "object") continue;
    const { slug, visibility } = entry as { slug?: unknown; visibility?: unknown };
    if (typeof slug !== "string" || slug.trim().length === 0 || seen.has(slug.trim())) continue;
    seen.add(slug.trim());
    result.push({ slug: slug.trim(), listed: visibility === undefined || visibility === "list" });
  }
  return result;
}
