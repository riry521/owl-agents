/**
 * The per-launch temp directory that hands Owl's PreToolUse hook to agy (`--add-dir <guard>`) and
 * keeps the hook's call records. agy gets `guard` only; the records live in `probe`.
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";

import { PRE_TOOL_USE_HOOK_TIMEOUT_MS } from "./permission-args.js";
import { errorCode, isRecord } from "./small-helpers.js";

/** `~` sorts after letters, digits, `.`, `-` and `_`, so the worktree stays first if agy orders workspaces by path. */
export const AGY_GUARD_ROOT_PREFIX = "~owl-agy-";
/** Where the hook writes its records; Owl sets it for every agy launch. */
export const AGY_PROBE_DIR_ENV = "OWL_AGY_PROBE_DIR";
/** Variables the hook needs from Owl; a probe record says whether each one reached it. */
export const AGY_PROBE_ENV_NAMES = ["OWL_ROOT", "OWL_AGENT_ROLE", "OWL_AGENT_CWD", "OWL_GUARD_TOKEN_FILE"] as const;

/** One hook call. Tool arguments are never recorded: they can hold secrets. */
export interface AgyHookRecord {
  readonly phase: "probe" | "task";
  readonly tool: string;
  readonly probe_target?: boolean;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, boolean>>;
}

export interface AgyGuardRoot {
  readonly root: string;
  readonly guardDir: string;
  readonly probeDir: string;
}

export function agyProbePaths(probeDir: string): { readonly records: string; readonly open: string; readonly marker: string } {
  return { records: join(probeDir, "hook-calls.jsonl"), open: join(probeDir, "open"), marker: join(probeDir, "marker") };
}

export function agyHooksPath(guardDir: string): string {
  return join(guardDir, ".agents", "hooks.json");
}

export function agyHooksJson(hookCommand: string, groupName: string, timeoutSeconds: number): string {
  return JSON.stringify({
    [groupName]: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: hookCommand, timeout: timeoutSeconds }] }] },
  });
}

const liveRoots = new Set<string>();
let removesOnExit = false;

/** Throws `agy_guard_dir_unavailable` or `agy_guard_dir_nested`; nothing is left behind then. */
export function createAgyGuardRoot(input: { readonly cwd: string; readonly hookCommand: string }): AgyGuardRoot {
  if (!removesOnExit) {
    removesOnExit = true;
    process.once("exit", () => { for (const root of liveRoots) removeAgyGuardRoot(root); });
  }
  let root: string | undefined;
  let cwd: string;
  try {
    cwd = realpathSync(input.cwd);
    root = mkdtempSync(join(realpathSync(tmpdir()), AGY_GUARD_ROOT_PREFIX));
    liveRoots.add(root);
    const guardDir = join(root, "guard");
    const agentsDir = join(guardDir, ".agents");
    const probeDir = join(root, "probe");
    mkdirSync(agentsDir, { recursive: true });
    mkdirSync(probeDir);
    chmodSync(probeDir, 0o700);
    const hooksFile = agyHooksPath(guardDir);
    // A random group name keeps a project's own hooks.json from replacing Owl's group.
    writeFileSync(hooksFile, agyHooksJson(input.hookCommand, `owl-guard-${randomUUID()}`, Math.ceil(PRE_TOOL_USE_HOOK_TIMEOUT_MS / 1000)));
    // Read-only against accidental edits by the model; not a security boundary.
    chmodSync(hooksFile, 0o444);
    chmodSync(agentsDir, 0o555);
    chmodSync(guardDir, 0o555);
    if (!contains(root, cwd) && !contains(cwd, root)) return { root, guardDir, probeDir };
  } catch (cause) {
    if (root) removeAgyGuardRoot(root);
    throw new Error("agy_guard_dir_unavailable", { cause });
  }
  removeAgyGuardRoot(root);
  throw new Error("agy_guard_dir_nested");
}

export function removeAgyGuardRoot(root: string): void {
  // The entries of a 0555 directory cannot be deleted, so write access comes back first.
  for (const directory of [join(root, "guard"), join(root, "guard", ".agents")]) {
    try {
      chmodSync(directory, 0o700);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
  }
  rmSync(root, { recursive: true, force: true });
  liveRoots.delete(root);
}

function contains(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

export function appendAgyHookRecord(probeDir: string, record: AgyHookRecord): void {
  appendFileSync(agyProbePaths(probeDir).records, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

/** A line that is not a record is not counted, so it can only make a check stricter. */
export function readAgyHookRecords(probeDir: string): AgyHookRecord[] {
  let text: string;
  try {
    text = readFileSync(agyProbePaths(probeDir).records, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  }
  return text.split("\n").flatMap((line) => {
    try {
      const record: unknown = JSON.parse(line);
      return isRecord(record) && (record.phase === "probe" || record.phase === "task") ? [record as unknown as AgyHookRecord] : [];
    } catch {
      return [];
    }
  });
}
