import { execFile, spawn } from "node:child_process";
import { accessSync, constants, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

import {
  AGY_EXECUTABLE_ENV,
  CODEX_BUILTIN_MODELS,
  parseAgyModels,
  parseCodexModelsCache,
  type CodexCatalogModel,
  type ModelHarness,
} from "@owl/shared";

import { opencodeCliStatus, withPrivateOpencodeServe } from "./opencode-status.js";

/** Public model catalogs used by the built-in provider selectors. */
const SOURCES = {
  anthropic: "https://platform.claude.com/docs/en/models/overview.md",
} as const;

const CACHE_MS = 6 * 60 * 60 * 1_000;
const REQUEST_TIMEOUT_MS = 4_000;

type BuiltinProvider = keyof typeof SOURCES;

const cache = new Map<BuiltinProvider, { models: string[]; expiresAt: number }>();
const pending = new Map<BuiltinProvider, Promise<string[]>>();

export function parseAnthropicModels(markdown: string): string[] {
  const row = markdown.split("\n").find((line) => /^\|\s*Claude API ID\s*\|/u.test(line));
  if (!row) return [];
  return [...new Set([...row.matchAll(/`(claude-[a-z0-9-]+)`/gu)].map((match) => match[1]))];
}

export async function getOfficialModels(provider: BuiltinProvider, options: { fresh?: boolean } = {}): Promise<string[]> {
  const cached = cache.get(provider);
  if (!options.fresh && cached && cached.expiresAt > Date.now()) return [...cached.models];
  const inFlight = pending.get(provider);
  if (inFlight) return [...await inFlight];

  const request = (async () => {
    const response = await fetch(SOURCES[provider], { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`Model catalog returned ${response.status}`);
    const markdown = await response.text();
    const models = parseAnthropicModels(markdown);
    if (models.length === 0) throw new Error("Model catalog contained no supported models");
    cache.set(provider, { models, expiresAt: Date.now() + CACHE_MS });
    return models;
  })();
  pending.set(provider, request);
  try {
    return [...await request];
  } catch (error) {
    cache.set(provider, { models: cached?.models ?? [], expiresAt: Date.now() + 10 * 60_000 });
    // A forced refresh must report the failure; later cached reads still serve the kept list.
    if (cached?.models.length && !options.fresh) return [...cached.models];
    throw error;
  } finally {
    pending.delete(provider);
  }
}

/** Location of the model catalog the Codex CLI keeps under its home directory. */
export function codexModelsCachePath(env: NodeJS.ProcessEnv = process.env): string {
  const codexHome = env.CODEX_HOME?.trim() || join(homedir(), ".codex");
  return join(codexHome, "models_cache.json");
}

/** Models the local Codex CLI accepts, or null when its catalog cannot be read. */
export function readCodexModelCatalog(env: NodeJS.ProcessEnv = process.env): CodexCatalogModel[] | null {
  try {
    const models = parseCodexModelsCache(readFileSync(codexModelsCachePath(env), "utf8"));
    return models.length > 0 ? models : null;
  } catch {
    // Why not log: a missing cache file is normal when Codex was never run; null already means "catalog unavailable" to callers.
    return null;
  }
}

let refreshedCodexCatalog: CodexCatalogModel[] | null = null;

/**
 * The Codex models from the last app-server refresh, followed by any others in
 * the local catalog. Other Codex clients rewrite that file with their own
 * version's list, so it alone can lag behind.
 */
function codexModelCatalog(env: NodeJS.ProcessEnv): CodexCatalogModel[] | null {
  const local = readCodexModelCatalog(env);
  if (!refreshedCodexCatalog) return local;
  const seen = new Set(refreshedCodexCatalog.map(({ slug }) => slug));
  return [...refreshedCodexCatalog, ...(local ?? []).filter(({ slug }) => !seen.has(slug))];
}

/** Every Codex model id Owl accepts: the Codex catalog plus the built-in list. */
export function codexKnownModels(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> {
  return new Set([...(codexModelCatalog(env) ?? []).map(({ slug }) => slug), ...CODEX_BUILTIN_MODELS]);
}

export async function mergeOfficialModels(
  stored: Record<string, string[]>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Record<string, string[]>> {
  const result = Object.fromEntries(Object.entries(stored).map(([id, models]) => [id, [...models]]));
  const codex = codexModelCatalog(env);
  if (codex) {
    const listed = codex.filter((model) => model.listed).map(({ slug }) => slug);
    result.openai = [...new Set([...listed, ...(result.openai ?? [])])];
  }
  const opencode = opencodeKnownModels();
  if (opencode) result.opencode = [...new Set([...opencode, ...(result.opencode ?? [])])];
  const agy = agyKnownModels(result.agy);
  if (agy) result.agy = [...agy];
  await Promise.all((Object.keys(SOURCES) as BuiltinProvider[]).map(async (provider) => {
    try {
      const official = await getOfficialModels(provider);
      result[provider] = [...new Set([...official, ...(result[provider] ?? [])])];
    } catch (error) {
      // Keep the saved list available when the documentation site is offline.
      console.warn(`[owl-server] Could not refresh ${provider} model catalog`, error instanceof Error ? error.message : String(error));
    }
  }));
  return result;
}

const CODEX_REFRESH_TIMEOUT_MS = 20_000;

export interface CodexRefreshOptions {
  readonly executable?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

/** The absolute path set in `envName`, else the first `binaryName` on PATH. */
function findExecutable(env: NodeJS.ProcessEnv, envName: string, binaryName: string): string | undefined {
  const configured = env[envName]?.trim();
  if (configured) return isAbsolute(configured) ? configured : undefined;
  for (const directory of (env.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, binaryName);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Keep checking the next PATH component.
    }
  }
  return undefined;
}

function codexModelListResult(result: unknown): CodexCatalogModel[] {
  const data = result && typeof result === "object" ? (result as { data?: unknown }).data : undefined;
  if (!Array.isArray(data)) return [];
  const models: CodexCatalogModel[] = [];
  for (const entry of data) {
    if (!entry || typeof entry !== "object") continue;
    const { model, id, hidden } = entry as { model?: unknown; id?: unknown; hidden?: unknown };
    const slug = typeof model === "string" && model.trim() ? model.trim() : typeof id === "string" ? id.trim() : "";
    if (slug && !models.some((known) => known.slug === slug)) models.push({ slug, listed: hidden !== true });
  }
  return models;
}

function runCodexModelList(executable: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<CodexCatalogModel[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ["app-server"], { env, stdio: ["pipe", "pipe", "ignore"] });
    let settled = false;
    const finish = (error?: Error, models: CodexCatalogModel[] = []): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Let the app-server finish writing its catalog before it is forced down.
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2_000).unref();
      if (error) reject(error);
      else resolve(models);
    };
    const timer = setTimeout(() => finish(new Error("timed out")), timeoutMs);
    const send = (message: object): void => {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    };
    child.stdin.on("error", () => undefined);
    child.on("error", (error) => finish(error));
    child.on("exit", () => finish(new Error("app-server exited")));
    createInterface({ input: child.stdout }).on("line", (line) => {
      let message: { id?: number; result?: unknown; error?: { message?: string } };
      try {
        message = JSON.parse(line);
      } catch {
        // Why not log: the app-server may print non-JSON lines; only JSON-RPC replies matter and the request has its own timeout.
        return;
      }
      if (message.error) finish(new Error(message.error.message ?? "app-server error"));
      else if (message.id === 1) {
        send({ method: "initialized", params: {} });
        send({ id: 2, method: "model/list", params: { includeHidden: true } });
      } else if (message.id === 2) {
        const models = codexModelListResult(message.result);
        if (models.length === 0) finish(new Error("model/list returned no models"));
        else finish(undefined, models);
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "owl", title: "Owl", version: "0" } } });
  });
}

let codexRefresh: Promise<boolean> | null = null;

/** Asks the Codex app-server for its current model list and keeps it for the model selectors. */
export function refreshCodexModelCatalog(options: CodexRefreshOptions = {}): Promise<boolean> {
  if (codexRefresh) return codexRefresh;
  const env = options.env ?? process.env;
  codexRefresh = (async () => {
    try {
      const executable = options.executable ?? findExecutable(env, "OWL_CODEX_EXECUTABLE", "codex");
      if (!executable) throw new Error("codex executable not found");
      refreshedCodexCatalog = await runCodexModelList(executable, env, options.timeoutMs ?? CODEX_REFRESH_TIMEOUT_MS);
      return true;
    } catch (error) {
      console.warn("[owl-server] Could not refresh Codex model catalog", error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      codexRefresh = null;
    }
  })();
  return codexRefresh;
}

export interface OpencodeCatalogModel {
  readonly providerID: string;
  readonly modelID: string;
  readonly name: string;
  readonly variants: readonly string[];
  readonly limit: unknown;
}

/** Keeps only the fields Owl needs; `headers` (organisation ids) and `settings` are dropped on purpose. */
export function parseOpencodeModels(body: unknown): OpencodeCatalogModel[] {
  const data = body && typeof body === "object" ? (body as { data?: unknown }).data : undefined;
  if (!Array.isArray(data)) return [];
  const models: OpencodeCatalogModel[] = [];
  for (const entry of data) {
    if (!entry || typeof entry !== "object") continue;
    const { providerID, modelID, name, variants, limit, enabled, status } = entry as Record<string, unknown>;
    if (typeof providerID !== "string" || typeof modelID !== "string" || !providerID || !modelID) continue;
    if (enabled !== true || (status !== undefined && status !== "active")) continue;
    models.push({
      providerID,
      modelID,
      name: typeof name === "string" ? name : modelID,
      variants: Array.isArray(variants)
        ? variants.flatMap((variant) => typeof (variant as { id?: unknown } | null)?.id === "string" ? [(variant as { id: string }).id] : [])
        : [],
      limit,
    });
  }
  return models;
}

let refreshedOpencodeCatalog: OpencodeCatalogModel[] | null = null;
let opencodeRefresh: Promise<boolean> | null = null;

/** `providerID/modelID` ids from the last refresh; undefined until one succeeds, so setting-time checks are skipped. */
export function opencodeKnownModels(): ReadonlySet<string> | undefined {
  return refreshedOpencodeCatalog
    ? new Set(refreshedOpencodeCatalog.map(({ providerID, modelID }) => `${providerID}/${modelID}`))
    : undefined;
}

/** Reads the model list from a private serve (the same conditions as a run) and keeps it for the model selectors. */
export function refreshOpencodeModelCatalog(options: { executable?: string; env?: NodeJS.ProcessEnv } = {}): Promise<boolean> {
  if (opencodeRefresh) return opencodeRefresh;
  const env = options.env ?? process.env;
  opencodeRefresh = (async () => {
    try {
      const status = options.executable ? { state: "ok" as const, executable: options.executable } : await opencodeCliStatus(env);
      if (status.state !== "ok") throw new Error("a supported opencode executable was not found");
      const body = await withPrivateOpencodeServe(status.executable, env, (server) => server.client.request<unknown>("GET", "/api/model"));
      refreshedOpencodeCatalog = parseOpencodeModels(body);
      return true;
    } catch (error) {
      console.warn("[owl-server] Could not refresh opencode model catalog", error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      opencodeRefresh = null;
    }
  })();
  return opencodeRefresh;
}

const AGY_MODELS_TIMEOUT_MS = 20_000;

let refreshedAgyCatalog: string[] | null = null;
let agyRefresh: Promise<boolean> | null = null;

/** Reads `agy models` and keeps the ids for the model selectors. Concurrent calls share one run. */
export function refreshAgyModelCatalog(options: { executable?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Promise<boolean> {
  if (agyRefresh) return agyRefresh;
  agyRefresh = runAgyModelRefresh(options).finally(() => { agyRefresh = null; });
  return agyRefresh;
}

async function runAgyModelRefresh(options: { executable?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<boolean> {
  const env = options.env ?? process.env;
  try {
    const executable = options.executable ?? findExecutable(env, AGY_EXECUTABLE_ENV, "agy");
    if (!executable) throw new Error("agy executable not found");
    const run = promisify(execFile)(executable, ["models"], { env, timeout: options.timeoutMs ?? AGY_MODELS_TIMEOUT_MS, killSignal: "SIGKILL" });
    run.child.stdin?.end();
    const models = parseAgyModels((await run).stdout);
    // An empty list would reject every model that is not saved as an extra.
    if (models.length === 0) throw new Error("agy models returned no models");
    refreshedAgyCatalog = models;
    return true;
  } catch (error) {
    console.warn("[owl-server] Could not refresh agy model catalog", error instanceof Error ? error.message : String(error));
    return false;
  }
}

/**
 * The agy models followed by the extras saved in Settings; undefined until a refresh succeeds, so
 * setting-time checks are skipped. Pass `catalog` only to state that nothing has been read.
 */
export function agyKnownModels(stored: readonly string[] = [], catalog: readonly string[] | null = refreshedAgyCatalog): ReadonlySet<string> | undefined {
  return catalog ? new Set([...catalog, ...stored]) : undefined;
}

/** Core's model check. `storedModels` is read on every check, so a saved list applies without a restart. */
export function harnessKnownModels(
  storedModels: () => Readonly<Record<string, readonly string[]>>,
): (harness: ModelHarness) => ReadonlySet<string> | undefined {
  return (harness) => {
    if (harness === "codex") return codexKnownModels();
    if (harness === "opencode") return opencodeKnownModels();
    if (harness === "agy") return agyKnownModels(storedModels().agy);
    return undefined;
  };
}

/**
 * Re-reads every provider's model list now (Codex, opencode, agy and the uncached Anthropic list)
 * and returns the ids of providers that failed; their previous lists stay in place.
 */
export async function refreshAllModelCatalogs(): Promise<string[]> {
  const jobs: [string, Promise<boolean>][] = [
    ["openai", refreshCodexModelCatalog()],
    ["opencode", refreshOpencodeModelCatalog()],
    ["agy", refreshAgyModelCatalog()],
    ...(Object.keys(SOURCES) as BuiltinProvider[]).map((provider): [string, Promise<boolean>] => [
      provider,
      getOfficialModels(provider, { fresh: true }).then(() => true, () => false),
    ]),
  ];
  const results = await Promise.all(jobs.map(([, job]) => job));
  return jobs.flatMap(([id], i) => (results[i] ? [] : [id]));
}
