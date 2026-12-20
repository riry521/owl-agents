import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { ExternalCoreAdapter } from "../../apps/server/dist/core.js";
import { createTestCore } from "../helpers/core.mjs";
import { createTestDatabase } from "../helpers/db.mjs";
import { startTestHttpServer } from "../helpers/http.mjs";
import { tempDir } from "../helpers/temp.mjs";

const requiredSkills = ["brainstorming", "test-driven-development", "verification-before-completion"];

const claudeOnlyProviders = () => [
  { harnessId: "claude", available: true },
  { harnessId: "codex", available: false },
];

async function makePack(skillsDir, skills = requiredSkills) {
  for (const skill of skills) {
    const directory = join(skillsDir, skill);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "SKILL.md"), `# ${skill}\n`);
  }
}

/** Writes the Claude plugin install record an installed superpowers pack leaves behind. */
async function installClaudePack(configHome, autoSkillsDir) {
  await makePack(autoSkillsDir);
  const installPath = join(configHome, "plugins", "cache", "official", "superpowers", "1.0.0");
  await mkdir(configHome, { recursive: true });
  await writeFile(
    join(configHome, "plugins", "installed_plugins.json"),
    JSON.stringify({
      version: 2,
      plugins: { "superpowers@official": [{ scope: "user", installPath, version: "1.0.0" }] },
    }),
  );
}

async function startServer(t) {
  const root = await tempDir(t, "owl-api-process-skills-");
  const configHome = join(root, "claude-config");
  const autoSkillsDir = join(configHome, "plugins", "cache", "official", "superpowers", "1.0.0", "skills");
  await installClaudePack(configHome, autoSkillsDir);
  const db = createTestDatabase(root);
  const agentRunner = {
    runManagerPlan: async () => ({ outcome: "failed", message: "unused" }),
    runWorker: async () => ({ outcome: "failed" }),
    runReviewer: async () => ({ outcome: "failed" }),
    runAdvisor: async () => ({ reply: "" }),
  };
  const { core: durableCore } = await createTestCore(
    t,
    {
      db,
      agentRunner,
      owlRoot: root,
      processSkillsDetection: { env: { CLAUDE_CONFIG_DIR: configHome }, homedir: join(root, "home") },
    },
    { start: true },
  );
  t.after(() => db.close());
  const core = new ExternalCoreAdapter(durableCore, db, root, root, undefined, {
    detectProviderAvailability: claudeOnlyProviders,
  });

  const token = "test-process-skills-token";
  const server = await startTestHttpServer(t, { core, db, webOut: root, owlRoot: root }, { token });
  if (!server) {
    t.skip("localhost listen is not permitted in this environment");
    return null;
  }
  const base = `${server.baseUrl}/api/v1`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  return {
    root,
    get: (authorized = true) => fetch(`${base}/settings/process-skills`, { headers: authorized ? headers : {} }),
    put: (payload, key, authorized = true) => fetch(`${base}/settings/process-skills`, {
      method: "PUT",
      headers: authorized ? headers : { "content-type": "application/json" },
      body: JSON.stringify({
        request_id: `process-skills-${key}`,
        idempotency_key: `process-skills:${key}`,
        expected_version: 0,
        payload,
      }),
    }),
  };
}

test("process skills settings reject invalid pack paths and require Owner authorization", async (t) => {
  const api = await startServer(t);
  if (!api) return;
  const incomplete = join(api.root, "incomplete-pack");
  await makePack(incomplete, ["brainstorming"]);

  for (const [key, path] of [
    ["relative", "relative/pack"],
    ["missing", join(api.root, "missing-pack")],
    ["incomplete", incomplete],
  ]) {
    const response = await api.put({ enabled: true, path }, key);
    assert.equal(response.status, 400, key);
  }

  assert.equal((await api.get(false)).status, 401);
  assert.equal((await api.put({ enabled: false, path: null }, "unauthorized", false)).status, 401);
});
