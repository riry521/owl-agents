import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { createRequire } from "node:module";

import { registerSerenaProject, unregisterSerenaProject } from "../../packages/core/dist/serena-registry.js";
import { tempDir } from "../helpers/temp.mjs";

// yaml is a dependency of @owl/core only, so resolve it from there.
const { parse } = createRequire(new URL("../../packages/core/package.json", import.meta.url))("yaml");

const CONFIG ="# keep this comment\nlanguage_backend: LSP\nprojects:\n- /other/one\n- /other/two\nline_ending: native\n";

async function setup(t, { config = CONFIG } = {}) {
  const home = await tempDir(t, "owl-serena-");
  const serenaHome = join(home, "custom");
  await mkdir(serenaHome, { recursive: true });
  const configPath = join(serenaHome, "serena_config.yml");
  if (config !== null) await writeFile(configPath, config);
  return { home, serenaHome, configPath };
}

async function worktree(dir, name, { serena = true } = {}) {
  const path = join(dir, name);
  await mkdir(join(path, ".serena"), { recursive: true });
  if (serena) await writeFile(join(path, ".serena", "project.yml"), "project_name: x\n");
  return path;
}

test("concurrent registrations keep the config readable as YAML and register every worktree", async (t) => {
  const { home, configPath } = await setup(t);
  const trees = await Promise.all(Array.from({ length: 8 }, (_, i) => worktree(home, `wt-${i}`)));
  let reading = true;
  let reads = 0;
  const reader = (async () => {
    while (reading) {
      const parsed = parse(await readFile(configPath, "utf8"));
      assert.ok(Array.isArray(parsed.projects));
      reads += 1;
    }
  })();
  await Promise.all(trees.map((tree) => registerSerenaProject(configPath, tree)));
  reading = false;
  await reader;
  assert.ok(reads > 0);
  const parsed = parse(await readFile(configPath, "utf8"));
  for (const tree of trees) assert.ok(parsed.projects.includes(tree));
  assert.equal(parsed.projects.length, 10);
});

test("unregistering removes only that worktree and keeps other entries, keys and their order", async (t) => {
  const { home, configPath } = await setup(t);
  const tree = await worktree(home, "wt");
  await registerSerenaProject(configPath, tree);
  assert.equal(await unregisterSerenaProject(configPath, tree), true);
  assert.equal(await readFile(configPath, "utf8"), CONFIG);
});
