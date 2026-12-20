import assert from "node:assert/strict";
import { link, lstat, mkdir, readFile, readdir, rename, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { createUlid } from "../../db/dist/index.js";
import { designMockDirectory } from "../../shared/dist/index.js";
import { createTestCore } from "../../../tests/helpers/core.mjs";

const NOW = "2026-01-01T00:00:00.000Z";

async function seed(t) {
  const { core, db, root } = await createTestCore(t, {}, { prefix: "owl-design-mocks-" });
  const workId = createUlid();
  const taskId = createUlid();
  const runId = createUlid();
  const workerRunId = createUlid();
  await db.createWriteLane().transact((tx) => {
    tx.run("INSERT INTO owners (id, display_name, created_at, updated_at) VALUES ('owner:default', 'Owner', ?, ?)", NOW, NOW);
    tx.run(
      `INSERT INTO works (id, owner_id, project_id, title, summary, size, state, rules_json, related_work_ids_json, created_at, updated_at)
       VALUES (?, 'owner:default', NULL, 'Design Work', '', 'normal', 'running', '[]', '[]', ?, ?)`,
      workId, NOW, NOW,
    );
    tx.run(
      `INSERT INTO tasks (id, work_id, title, type, status, priority, context, acceptance, assigned_designer, created_at, updated_at)
       VALUES (?, ?, 'Screen design', 'design', 'running', 'normal', '', '', 'lead_designer', ?, ?)`,
      taskId, workId, NOW, NOW,
    );
    for (const [id, role] of [[runId, "designer"], [workerRunId, "worker"]]) {
      tx.run(
        `INSERT INTO agent_runs (id, work_id, task_id, role, provider, model, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'claude', 'test-model', 'running', ?, ?)`,
        id, workId, taskId, role, NOW, NOW,
      );
    }
  });
  const dir = designMockDirectory(join(root, "data"), workId, taskId);
  const outside = join(root, "outside.txt");
  await writeFile(outside, "secret");
  const rows = () => db.all("SELECT name FROM design_mocks WHERE task_id = ?", taskId);
  return { core, root, runId, workerRunId, dir, outside, rows };
}

test("saving and deleting a mock never writes or removes through a link to a file outside its directory", async (t) => {
  for (const makeLink of [symlink, link]) {
    const { core, runId, dir, outside } = await seed(t);
    await mkdir(dir, { recursive: true });
    await makeLink(outside, join(dir, "top.html"));
    await core.saveDesignMock(runId, "top.html", "<p>safe</p>");
    assert.equal(await readFile(outside, "utf8"), "secret");
    assert.ok((await lstat(join(dir, "top.html"))).isFile());
    assert.equal(await readFile(join(dir, "top.html"), "utf8"), "<p>safe</p>");
    assert.equal((await stat(join(dir, "top.html"))).nlink, 1);

    await rename(join(dir, "top.html"), join(dir, "..", "moved.html"));
    await symlink(outside, join(dir, "top.html"));
    await core.deleteDesignMock(runId, "top.html");
    assert.equal(await readFile(outside, "utf8"), "secret");
    await assert.rejects(lstat(join(dir, "top.html")), { code: "ENOENT" });
  }
});

test("a replaced mock directory or a non-designer run cannot save a mock", async (t) => {
  const { core, root, runId, workerRunId, dir, rows } = await seed(t);
  await assert.rejects(core.saveDesignMock(workerRunId, "top.html", "<p>x</p>"), (error) => error.code === "design_mock_scope_denied");
  const elsewhere = join(root, "outside-dir");
  await mkdir(elsewhere);
  await mkdir(join(dir, ".."), { recursive: true });
  await symlink(elsewhere, dir);
  await assert.rejects(core.saveDesignMock(runId, "top.html", "<p>x</p>"), (error) => error.code === "design_mock_write_failed");
  assert.deepEqual(await readdir(elsewhere), []);
  assert.deepEqual(rows(), []);
});
