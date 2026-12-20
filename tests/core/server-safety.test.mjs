import assert from "node:assert/strict";
import { cp, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { parseDotEnv } from "../../packages/shared/dist/env.js";
import { AppSettingsStore, scrubLegacySettings } from "../../apps/server/dist/app-settings-store.js";
import { createConfiguredCore } from "../../apps/server/dist/core.js";
import { isOwnerRequestAuthorized } from "../../apps/server/dist/http.js";
import { readProcessIdentity } from "../../packages/core/dist/process-identity.js";
import { command } from "../helpers/core.mjs";
import { createTestDatabase } from "../helpers/db.mjs";
import { startTestHttpServer } from "../helpers/http.mjs";
import { repoRoot } from "../helpers/paths.mjs";
import { tempDir } from "../helpers/temp.mjs";
import { waitFor } from "../helpers/wait.mjs";

const cliPath = join(repoRoot, "apps/server/dist/cli.js");

/** Runs body with the named process variables unset, restoring them afterwards. */
async function withoutEnv(names, body) {
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  try {
    return await body();
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** Every JSON file below dir, with its text. */
async function jsonFilesBelow(dir) {
  const found = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.json(\.migrated)?$/u.test(entry.name)) continue;
    const path = join(entry.parentPath ?? entry.path, entry.name);
    found.push({ path, text: await readFile(path, "utf8") });
  }
  return found;
}

// Smoke servers started with the real HOME must not use the real workspaces directory.
const SMOKE_WORKSPACES_DIR = join(tmpdir(), `owl-smoke-workspaces-${process.pid}`);

function envWith(overrides) {
  return { ...process.env, OWL_LANG: "en", OWL_WORKSPACES_DIR: SMOKE_WORKSPACES_DIR, ...overrides };
}

function request(remoteAddress, headers = {}) {
  return { headers, socket: { remoteAddress } };
}

async function freePort() {
  const server = createServer();
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
  } catch (error) {
    if (error?.code === "EPERM" || error?.code === "EACCES") return null;
    throw error;
  }
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  assert.ok(port > 0);
  return port;
}

test("external requests require bearer token even with a UI cookie", () => {
  const remote = request("10.0.0.8", { cookie: "owl_ui_session=valid-looking", "x-csrf-token": "token" });
  assert.equal(isOwnerRequestAuthorized(remote, "token", true), false);
  assert.equal(isOwnerRequestAuthorized(remote, "token", false), false);
  assert.equal(isOwnerRequestAuthorized(request("10.0.0.8", { authorization: "Bearer token" }), "token", true), true);
  assert.equal(isOwnerRequestAuthorized(request("127.0.0.1", { cookie: "owl_ui_session=valid-looking" }), "token", true), true);
  assert.equal(isOwnerRequestAuthorized(request("10.0.0.8"), undefined, false), false);
});

test("Tailscale Serve requests count as local, but Funnel requests never do", () => {
  const serve = request("127.0.0.1", { "tailscale-user-login": "owner@example.com", "x-forwarded-for": "100.64.0.2" });
  assert.equal(isOwnerRequestAuthorized(serve, undefined, false), true);
  const funnel = request("127.0.0.1", { "tailscale-funnel-request": "?1", "x-forwarded-for": "203.0.113.9" });
  assert.equal(isOwnerRequestAuthorized(funnel, undefined, false), false);
  assert.equal(isOwnerRequestAuthorized(funnel, "token", true), false);
  assert.equal(isOwnerRequestAuthorized({ ...funnel, headers: { ...funnel.headers, authorization: "Bearer token" } }, "token", false), true);
});

const LEGACY_SECRET_ENV = ["OWL_PROVIDER_ORCA_API_KEY", "OWL_TYPESAFE_API_KEY"];

test("the legacy settings file is retired with its keys moved to .env and every other setting kept, and a key that .env already defines is kept", async (t) => {
  const root = await tempDir(t, "owl-legacy-scrub-");
  const dataDir = join(root, "data");
  const legacyDir = join(root, ".owl-data");
  await mkdir(legacyDir, { recursive: true });
  const providerSecret = "sk-legacy-orca-provider-secret";
  const typesafeSecret = "legacy-typesafe-secret-value";
  const legacy = {
    hybrid_mode: true,
    executor_config: { provider: "claude", model: "legacy-model", timeout_ms: 0 },
    custom_providers: {
      orca: { displayName: "Orca", harnessId: "claude", backendUrl: "https://orca.test", apiKeySource: providerSecret },
    },
    provider_models: { orca: ["orca-large"] },
    typesafe_api_key: typesafeSecret,
    advisor_persona: "Keep answers short.",
  };
  await writeFile(join(legacyDir, "app-settings.json"), JSON.stringify(legacy), { mode: 0o600 });

  await withoutEnv(LEGACY_SECRET_ENV, async () => {
    const cleanup = scrubLegacySettings(root, dataDir);
    const retired = join(legacyDir, "app-settings.json.migrated");
    assert.deepEqual(cleanup, { file: retired, env_names: LEGACY_SECRET_ENV });
    assert.equal(existsSync(join(legacyDir, "app-settings.json")), false);
    assert.equal((await stat(retired)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(await readFile(retired, "utf8")), {
      ...legacy,
      custom_providers: { orca: { ...legacy.custom_providers.orca, apiKeySource: "env:OWL_PROVIDER_ORCA_API_KEY" } },
      typesafe_api_key: "env:OWL_TYPESAFE_API_KEY",
    });
    const envFile = await readFile(join(root, ".env"), "utf8");
    assert.deepEqual(parseDotEnv(envFile), { OWL_PROVIDER_ORCA_API_KEY: providerSecret, OWL_TYPESAFE_API_KEY: typesafeSecret });

    // The data directory's copy was taken before the rewrite; loading it moves
    // its inline keys to references too.
    const settings = new AppSettingsStore(root, dataDir);
    assert.equal(settings.getTypesafeApiKey(), typesafeSecret);
    assert.equal(settings.getCustomProviders().orca.apiKeySource, "env:OWL_PROVIDER_ORCA_API_KEY");
    assert.equal(settings.getAdvisorPersona(), "Keep answers short.");
    assert.equal(settings.getHybridMode(), true);
    const files = await jsonFilesBelow(root);
    assert.ok(files.length >= 2);
    for (const { path, text } of files) {
      assert.doesNotMatch(text, new RegExp(`${providerSecret}|${typesafeSecret}`, "u"), path);
    }

    assert.equal(scrubLegacySettings(root, dataDir), null, "a second run finds nothing to do");
    assert.equal(await readFile(join(root, ".env"), "utf8"), envFile);
  });
  {
    const root = await tempDir(t, "owl-legacy-scrub-env-");
    const dataDir = join(root, "data");
    const legacyDir = join(root, ".owl-data");
    await mkdir(legacyDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, "app-settings.json"), JSON.stringify({ typesafe_api_key: "env:OWL_TYPESAFE_API_KEY" }));
    await writeFile(join(legacyDir, "app-settings.json"), JSON.stringify({ typesafe_api_key: "stale-legacy-value" }));
    await writeFile(join(root, ".env"), 'OWL_TYPESAFE_API_KEY="current-value"\n');
    await withoutEnv(LEGACY_SECRET_ENV, async () => {
      const cleanup = scrubLegacySettings(root, dataDir);
      assert.deepEqual(cleanup.env_names, []);
      assert.equal(await readFile(join(root, ".env"), "utf8"), 'OWL_TYPESAFE_API_KEY="current-value"\n');
      const retired = await readFile(cleanup.file, "utf8");
      assert.doesNotMatch(retired, /stale-legacy-value/u);
      assert.match(await readFile(join(dataDir, "app-settings.json"), "utf8"), /env:OWL_TYPESAFE_API_KEY/u);
    });
  }
});

test("a legacy settings file that is not JSON is reported without its content", async (t) => {
  const root = await tempDir(t, "owl-legacy-scrub-corrupt-");
  const legacyDir = join(root, ".owl-data");
  await mkdir(legacyDir, { recursive: true });
  await writeFile(join(legacyDir, "app-settings.json"), '{"typesafe_api_key": sk-unquoted-secret');
  await mkdir(join(root, "data"), { recursive: true });
  await writeFile(join(root, "data", "app-settings.json"), "{}");
  assert.throws(
    () => scrubLegacySettings(root, join(root, "data")),
    (error) => /not valid JSON/u.test(error.message) && !/sk-unquoted-secret/u.test(error.message),
  );
});

async function settingsApi(t, root) {
  const previous = { mode: process.env.OWL_CORE_MODE };
  process.env.OWL_CORE_MODE = "external";
  const db = createTestDatabase(root);
  const core = await createConfiguredCore({ db, agentRunner: {}, version: "settings-test", owlRoot: root, dataDir: join(root, "data") });
  const restore = async () => {
    await core.shutdown({ force: true, timeoutMs: 1000 }).catch(() => undefined);
    if (previous.mode === undefined) delete process.env.OWL_CORE_MODE;
    else process.env.OWL_CORE_MODE = previous.mode;
  };
  const api = await startTestHttpServer(t, { core, db, webOut: root, owlRoot: root }, { token: "settings-api-test-token" });
  if (api === null) {
    await restore();
    return null;
  }
  t.after(restore);
  let sequence = 0;
  return async (method, path, payload) => {
    sequence += 1;
    const response = await api.request(method, `/api/v1${path}`, payload === undefined ? undefined : command(payload, `settings-${sequence}`));
    return { status: response.status, body: await response.json() };
  };
}

test("the Typesafe API key is saved to .env and only a reference and a masked value leave the server, and an inline key in the settings file is not accepted after load", async (t) => {
  const root = await tempDir(t, "owl-typesafe-key-");
  await withoutEnv(["OWL_TYPESAFE_API_KEY"], async () => {
    const call = await settingsApi(t, root);
    if (call === null) return t.skip("localhost listen is unavailable");
    const key = "typesafe-secret-1234";
    const saved = await call("PUT", "/settings/typesafe", { typesafe_api_key: key });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.data.typesafe_api_key, `${"*".repeat(key.length - 4)}1234`);
    const shown = await call("GET", "/settings/typesafe");
    assert.equal(shown.body.data.typesafe_api_key, `${"*".repeat(key.length - 4)}1234`);
    assert.equal(parseDotEnv(await readFile(join(root, ".env"), "utf8")).OWL_TYPESAFE_API_KEY, key);
    const stored = await readFile(join(root, "data", "app-settings.json"), "utf8");
    assert.match(stored, /"typesafe_api_key": "env:OWL_TYPESAFE_API_KEY"/u);
    assert.doesNotMatch(stored, new RegExp(key, "u"));
    assert.equal(new AppSettingsStore(root, join(root, "data")).getTypesafeApiKey(), key);

    await call("PUT", "/settings/typesafe", { typesafe_api_key: "" });
    assert.equal((await call("GET", "/settings/typesafe")).body.data.typesafe_api_key, "");
    assert.equal(parseDotEnv(await readFile(join(root, ".env"), "utf8")).OWL_TYPESAFE_API_KEY, "");
    assert.match(await readFile(join(root, "data", "app-settings.json"), "utf8"), /"typesafe_api_key": ""/u);
  });
  {
    const root = await tempDir(t, "owl-typesafe-inline-");
    const dataDir = join(root, "data");
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, "app-settings.json"), JSON.stringify({ typesafe_api_key: "env:not a name" }));
    assert.throws(() => new AppSettingsStore(root, dataDir), /typesafe_api_key must be empty or use env:VARIABLE_NAME format/u);
  }
});

test("start rejects an external bind before listening when token is absent", async (t) => {
  const root = await tempDir(t, "owl-bind-");
  let error;
  try {
    execFileSync(process.execPath, [cliPath, "start", "--foreground", "--bind", "0.0.0.0", "--port", "41999"], {
      cwd: repoRoot,
      env: envWith({
        OWL_ROOT: root,
        OWL_DATA_DIR: join(root, "data"),
        OWL_PROVIDER: "stub",
        OWL_API_TOKEN: "",
        OWL_TAILSCALE_SERVE: "",
      }),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (cause) {
    error = cause;
  }
  assert.ok(error);
  assert.match(String(error.stderr), /OWL_API_TOKEN/);
});

// --- single-instance lock and unresponsive-server recovery ---

const IGNORE_SIGNALS = `
process.on("SIGTERM", () => {});
process.on("SIGINT", () => {});
console.log("ready");
setInterval(() => {}, 1000);
`;

/** A live process that ignores SIGTERM and SIGINT and listens on nothing. */
async function startStubbornProcess(t) {
  const child = spawn(process.execPath, ["-e", IGNORE_SIGNALS], { stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  });
  await once(child.stdout, "data");
  return child;
}

async function serverRoot(t, prefix) {
  const root = await tempDir(t, prefix);
  await cp(join(repoRoot, "contracts"), join(root, "contracts"), { recursive: true });
  await cp(join(repoRoot, "packages", "db", "migrations"), join(root, "packages", "db", "migrations"), { recursive: true });
  await mkdir(join(root, "apps", "web"), { recursive: true });
  await cp(join(repoRoot, "apps", "web", "out"), join(root, "apps", "web", "out"), { recursive: true });
  return { root, dataDir: join(root, "runtime") };
}

function serverEnv(root, dataDir, port) {
  return envWith({
    OWL_ROOT: root,
    OWL_DATA_DIR: dataDir,
    OWL_PROVIDER: "stub",
    OWL_BIND: "127.0.0.1",
    OWL_PORT: String(port),
    OWL_TAILSCALE_SERVE: "",
    OWL_SHUTDOWN_TIMEOUT_MS: "1",
  });
}

function runCli(args, env) {
  return spawnSync(process.execPath, [cliPath, ...args], { cwd: repoRoot, env, encoding: "utf8", timeout: 60_000 });
}

async function writeServerState(dataDir, pid, port, identity) {
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, "owl-server.pid"), String(pid));
  await writeFile(join(dataDir, "owl-server.json"), JSON.stringify({ pid, bind: "127.0.0.1", port, started_at: new Date().toISOString(), ...identity }));
}

function spawnTestServer(t, root, dataDir, port) {
  const child = spawn(process.execPath, [join(repoRoot, "apps", "server", "dist", "server.js"), "--bind", "127.0.0.1", "--port", String(port)], {
    cwd: repoRoot,
    env: serverEnv(root, dataDir, port),
    stdio: ["ignore", "ignore", "ignore"],
  });
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  });
  return child;
}

function waitForPath(path) {
  return waitFor(() => existsSync(path), { timeoutMs: 5_000, intervalMs: 50, message: path });
}

test("owl start brings up the real server, which answers health, and owl stop ends it and removes its state files", async (t) => {
  const port = await freePort();
  if (port === null) return t.skip("localhost listen is not permitted in this environment");
  const { root, dataDir } = await serverRoot(t, "owl-smoke-");
  const env = { ...serverEnv(root, dataDir, port), OWL_SECRET_PASSPHRASE: "" };
  const start = runCli(["start"], env);
  assert.equal(start.status, 0, start.stderr);
  const state = JSON.parse(await readFile(join(dataDir, "owl-server.json"), "utf8"));
  t.after(() => {
    try { process.kill(state.pid, "SIGKILL"); } catch { /* already stopped */ }
  });
  assert.equal(state.port, port);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/v1/health`)).status, 200);
  const stop = runCli(["stop"], env);
  assert.equal(stop.status, 0, stop.stderr);
  assert.throws(() => process.kill(state.pid, 0), { code: "ESRCH" });
  assert.equal(existsSync(join(dataDir, "owl-server.json")), false);
  assert.equal(existsSync(join(dataDir, "owl-server.pid")), false);
});

test("a second server on the same data directory is refused while the first keeps running", async (t) => {
  const first = await freePort();
  const second = await freePort();
  if (first === null || second === null) return t.skip("localhost listen is not permitted in this environment");
  const { root, dataDir } = await serverRoot(t, "owl-lock-");
  const one = spawnTestServer(t, root, dataDir, first);
  await waitForPath(join(dataDir, "owl-server.pid"));

  const two = spawnTestServer(t, root, dataDir, second);
  const [exitCode] = await once(two, "exit");
  assert.notEqual(exitCode, 0);
  await waitForPath(join(dataDir, "owl-server.json"));
  assert.equal(one.exitCode, null);
  assert.equal((await fetch(`http://127.0.0.1:${first}/api/v1/health`)).status, 200);
});

test("a server starts again after the previous one was killed with SIGKILL and left its files", async (t) => {
  const first = await freePort();
  const second = await freePort();
  if (first === null || second === null) return t.skip("localhost listen is not permitted in this environment");
  const { root, dataDir } = await serverRoot(t, "owl-sigkill-");
  const one = spawnTestServer(t, root, dataDir, first);
  await waitForPath(join(dataDir, "owl-server.json"));
  const killed = once(one, "exit");
  one.kill("SIGKILL");
  await killed;
  assert.equal(existsSync(join(dataDir, "owl-server.pid")), true);
  assert.equal(existsSync(join(dataDir, "owl-server.json")), true);
  assert.equal(existsSync(join(dataDir, "owl-server.lock")), true);

  const two = spawnTestServer(t, root, dataDir, second);
  await waitFor(() => {
    try { return JSON.parse(readFileSync(join(dataDir, "owl-server.json"), "utf8")).pid === two.pid; } catch { return false; }
  }, { timeoutMs: 10_000, intervalMs: 50, message: "second server state" });
  assert.equal((await fetch(`http://127.0.0.1:${second}/api/v1/health`)).status, 200);
});

test("stop --force and restart refuse to signal a PID whose recorded identity does not match", async (t) => {
  const port = await freePort();
  if (port === null) return t.skip("localhost listen is not permitted in this environment");
  const { root, dataDir } = await serverRoot(t, "owl-foreign-pid-");
  const env = serverEnv(root, dataDir, port);
  const child = await startStubbornProcess(t);
  const identity = readProcessIdentity(child.pid);
  await writeServerState(dataDir, child.pid, port, { ...identity, process_cmdline_sha256: "0".repeat(64) });

  for (const args of [["stop", "--force", "--timeout", "1"], ["restart"]]) {
    const result = runCli(args, env);
    assert.notEqual(result.status, 0, args.join(" "));
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
  }
  process.kill(child.pid, 0);
});
