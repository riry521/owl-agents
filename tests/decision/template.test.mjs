import assert from "node:assert/strict";
import { copyFile, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { DecisionService } from "../../packages/core/dist/index.js";
import { openDatabase } from "../../packages/db/dist/index.js";
import { openTestDatabase } from "../helpers/db.mjs";
import { migrationsDir } from "../helpers/paths.mjs";
import { tempDir } from "../helpers/temp.mjs";

const now = "2026-09-24T09:27:21.477Z";

async function seedWork(db) {
  await db.createWriteLane().transact((transaction) => {
    transaction.run("INSERT INTO owners (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)", "owner:default", "Owner", now, now);
    transaction.run(
      `INSERT INTO works
         (id, owner_id, title, summary, size, state, state_version, plan_revision,
          rules_json, related_work_ids_json, created_at, updated_at)
       VALUES ('W', 'owner:default', 'Archive', 'x', 'small', 'running', 0, 0, '{"schema_version":"1.0.0","rules":[]}', '[]', ?, ?)`,
      now,
      now,
    );
  });
}

const complete = {
  work_id: "W",
  scope: "work",
  blocked_task_ids: [],
  reason: "The Work stopped.",
  question: "Continue?",
  tried: "Nothing yet.",
  current_state: "Stopped.",
  options: [{ key: "go", label: "Continue", description: "The Work resumes." }],
  recommended: "go",
  allow_free_text: false,
  issuer_role: "manager",
};

test("a Decision that leaves a template field empty is rejected", async (t) => {
  const { db } = await openTestDatabase(t, { prefix: "owl-decision-template-" });
  await seedWork(db);
  const service = new DecisionService(db);
  const open = (payload, key) => service.open({ request_id: key, idempotency_key: key, expected_version: 0, payload });

  await assert.rejects(open({ ...complete, question: " " }, "no-question"), /requires question/);
  await assert.rejects(open({ ...complete, options: [{ key: "go", label: "Continue" }] }, "no-effect"), /requires description/);
  await assert.rejects(open({ ...complete, recommended: "other" }, "bad-recommended"), /recommended option/);
  const opened = await open(complete, "complete");
  const listed = service.list("open").find((decision) => decision.id === opened.data.decision_id);
  assert.equal(listed.question, "Continue?");
  assert.equal(listed.current_state, "Stopped.");
  assert.equal(listed.tried, "Nothing yet.");
  assert.deepEqual(listed.options, complete.options);
});

test("the migration rewrites Decisions opened before the template", async (t) => {
  // Apply every migration before 009, store Decisions the old way, then migrate.
  let db;
  // Registered before the temp dir hook so the DB closes before its directory is removed.
  t.after(() => db?.close());
  const root = await tempDir(t, "owl-decision-template-");
  const before = join(root, "migrations-before");
  await mkdir(before, { recursive: true });
  for (const file of await readdir(migrationsDir)) {
    if (file < "009") await copyFile(join(migrationsDir, file), join(before, file));
  }
  db = openDatabase(join(root, "owl.db")); // helpers-exempt: migrates only part of the migrations first, then the rest
  db.migrate(before);
  await seedWork(db);
  const legacyOptions = '[{"key":"retry","label":"再試行"},{"key":"cancel","label":"キャンセル"}]';
  await db.createWriteLane().transact((transaction) => {
    transaction.run(
      `INSERT INTO events (id, sequence, idempotency_key, type, work_id, payload_json, status, created_at)
       VALUES ('E1', 1, 'alert', 'system.alert', 'W', ?, 'handled', ?)`,
      JSON.stringify({ kind: "final_manager_incomplete", missing: ["Renumber the migration.", "Test reopening."] }),
      now,
    );
    const insert = (id, scope, reason, tried, options) => transaction.run(
      `INSERT INTO decisions
         (id, work_id, scope, status, blocked_task_ids_json, reason, tried, current_state,
          options_json, recommended, allow_free_text, issuer_role, state_version, created_at)
       VALUES (?, 'W', ?, 'open', '[]', ?, ?, 'judgement_waiting', ?, NULL, 1, 'core', 0, ?)`,
      id, scope, reason, tried, options, now,
    );
    insert("D1", "work", "Final Managerがincompleteと判定しました: Migration numbers clash.", "Core reconciliation/failure handling", legacyOptions);
    insert("D2", "task", "Claudeの実行設定が不正です。", "Core reconciliation/failure handling", "[]");
  });
  db.migrate(migrationsDir);

  const rows = Object.fromEntries(db.all("SELECT id, reason, question, current_state, tried, options_json, recommended FROM decisions").map((row) => [row.id, row]));
  assert.equal(rows.D1.reason, "最終チェックで「まだ完了していない」と判定され、Workが止まりました。\n判定の内容: Migration numbers clash.");
  assert.match(rows.D1.question, /追加のタスクで直しますか/);
  assert.equal(rows.D1.tried, "足りないと判定された点:\n- Renumber the migration.\n- Test reopening.");
  assert.equal(rows.D1.recommended, "retry");
  assert.equal(rows.D2.reason, "Claudeの実行設定が不正です。");
  assert.equal(rows.D2.question, "このタスクをもう一度実行しますか？");
  assert.equal(rows.D2.tried, "自動での復旧はできませんでした。");
  for (const row of Object.values(rows)) {
    assert.doesNotMatch(row.current_state, /judgement_waiting/);
    const options = JSON.parse(row.options_json);
    assert.deepEqual(options.map((option) => option.key), ["retry", "cancel"]);
    for (const option of options) assert.ok(option.description.length > 0, JSON.stringify(option));
  }
});

