import assert from "node:assert/strict";
import { copyFile, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { createUlid, openDatabase } from "../../packages/db/dist/index.js";
import { command, createTestCore } from "../helpers/core.mjs";
import { migrationsDir as migrations } from "../helpers/paths.mjs";
import { tempDir } from "../helpers/temp.mjs";

async function migrationsBefore016(t) {
  const directory = await tempDir(t, "owl-work-display-migrations-");
  for (const filename of (await readdir(migrations)).filter((file) => file.endsWith(".sql") && file < "016_work_display_number.sql")) {
    await copyFile(join(migrations, filename), join(directory, filename));
  }
  return directory;
}

test("the display number migration backfills created-order numbers per project, including the NULL project group", async (t) => {
  const root = await tempDir(t, "owl-work-display-legacy-");
  const oldMigrations = await migrationsBefore016(t);
  const db = openDatabase(join(root, "owl.db")); // helpers-exempt: migrates in two steps, old migrations first
  t.after(() => db.close());

  assert.equal(db.migrate(oldMigrations).applied.at(-1), "015");
  const ownerId = "owner:display-number-test";
  const projectA = createUlid();
  const projectB = createUlid();
  const works = [
    { projectId: projectA, createdAt: "2024-01-02T00:00:00.000Z" },
    { projectId: projectA, createdAt: "2024-01-01T00:00:00.000Z" },
    { projectId: projectA, createdAt: "2024-01-02T00:00:00.000Z" },
    { projectId: projectB, createdAt: "2024-01-03T00:00:00.000Z" },
    { projectId: null, createdAt: "2024-01-04T00:00:00.000Z" },
    { projectId: null, createdAt: "2024-01-01T00:00:00.000Z" },
  ];
  await db.createWriteLane().transact((tx) => {
    const now = "2024-01-01T00:00:00.000Z";
    tx.run("INSERT INTO owners (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)", ownerId, "Test", now, now);
    for (const [id, name] of [[projectA, "A"], [projectB, "B"]]) {
      tx.run(
        `INSERT INTO projects
           (id, owner_id, name, canonical_path, base_branch, allowed_roots_json,
            verification_plan_json, worktree_prepare_argv_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'main', '[]', '[]', '[]', ?, ?)`,
        id, ownerId, name, join(root, name), now, now,
      );
    }
    for (const work of works) {
      const id = createUlid();
      tx.run(
        `INSERT INTO works
           (id, owner_id, project_id, title, summary, size, state, state_version,
            plan_revision, rules_json, related_work_ids_json, created_at, updated_at,
            completed_at, cancelled_at, archived_at)
         VALUES (?, ?, ?, 'Legacy', '', 'small', 'memo', 0, 0, ?, '[]', ?, ?, NULL, NULL, NULL)`,
        id, ownerId, work.projectId, JSON.stringify({ schema_version: "1.0.0", rules: [] }), work.createdAt, work.createdAt,
      );
      work.id = id;
    }
    return null;
  });

  assert.equal(db.migrate(migrations).applied[0], "016", "the display number migration is applied");
  const rows = db.all("SELECT id, project_id, created_at, display_number FROM works ORDER BY created_at, id");
  for (const projectId of [projectA, projectB, null]) {
    const group = rows.filter((row) => row.project_id === projectId);
    group.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
    assert.deepEqual(group.map((row) => row.display_number), group.map((_, index) => index + 1));
  }
  const nextNumbers = new Map(db.all("SELECT id, next_work_number FROM projects").map((row) => [row.id, row.next_work_number]));
  assert.equal(nextNumbers.get(projectA), 4);
  assert.equal(nextNumbers.get(projectB), 2);
  assert.equal(JSON.parse(db.get("SELECT value_json FROM settings WHERE key = 'work_next_display_number'").value_json), 3);
});

async function openCore(t, prefix) {
  const { root, db, core } = await createTestCore(t, { version: "work-display-number-test", dispatcher: { tick_interval_ms: 25 } }, { prefix });
  const dataDir = join(root, "data");
  await mkdir(dataDir, { recursive: true });
  const createProject = async (name) => {
    const canonicalPath = join(root, name);
    await mkdir(canonicalPath, { recursive: true });
    return (await core.createProject(command({
      name,
      canonical_path: canonicalPath,
      base_branch: "main",
      allowed_roots: [canonicalPath],
      verification_plan: [],
    }, `project-${name}`))).data;
  };
  const createWork = async (title, projectId) => (await core.createWork(command({
    title,
    summary: "",
    size: "small",
    project_id: projectId,
  }, title))).data.work_id;
  const number = (workId) => db.get("SELECT display_number FROM works WHERE id = ?", workId)?.display_number;
  const removeWork = async (workId) => {
    await db.createWriteLane().transact((tx) => {
      tx.run("UPDATE works SET state = 'completed', state_version = 1, completed_at = ? WHERE id = ?", new Date().toISOString(), workId);
      return null;
    });
    await core.archiveWork(workId, command({}, `archive-${workId}`, 1));
    await core.deleteWork(workId, command({}, `delete-${workId}`, 1));
  };
  return { root, dataDir, db, core, createProject, createWork, number, removeWork };
}

test("concurrent Work creation assigns distinct, contiguous numbers", async (t) => {
  const { createProject, createWork, number, removeWork } = await openCore(t, "owl-work-display-concurrent-");
  const project = await createProject("Concurrent");
  const seeded = await Promise.all(Array.from({ length: 4 }, (_, index) => createWork(`Seed ${index}`, project.id)));
  await removeWork(seeded[0]);
  await removeWork(seeded[2]);
  const ids = await Promise.all(Array.from({ length: 6 }, (_, index) => createWork(`Concurrent ${index}`, project.id)));
  assert.deepEqual(ids.map(number).sort((a, b) => a - b), [5, 6, 7, 8, 9, 10]);
});

