import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import {
  birthtimeIsAvailable, createAutoRegistrationCore, eventTypes, gitIn, makeRepository, plannedTask, startProjectlessWork, tempFolder,
} from "../helpers/auto-registration.mjs";
import { waitFor } from "../helpers/wait.mjs";

const waitForWork = async (db, workId, state) => {
  try {
    await waitFor(
      () => (db.get("SELECT state FROM works WHERE id = ?", workId)?.state === state ? true : null),
      { timeoutMs: 20_000, intervalMs: 25, message: `Work ${workId} ${state}` },
    );
  } catch (error) {
    const snapshot = {
      work: db.get("SELECT state, project_id FROM works WHERE id = ?", workId),
      tasks: db.all("SELECT title, status FROM tasks WHERE work_id = ?", workId),
      events: db.all("SELECT type, payload_json FROM events WHERE work_id = ? ORDER BY sequence", workId)
        .map((row) => (["task.attempt_decided", "agent.crashed", "verification.completed"].includes(row.type) ? `${row.type} ${row.payload_json.slice(0, 700)}` : row.type)),
    };
    assert.fail(`${error.message}; ${JSON.stringify(snapshot)}`);
  }
};

const eventRows = (db, workId, type) =>
  db.all("SELECT sequence, payload_json FROM events WHERE work_id = ? AND type = ? ORDER BY sequence", workId, type)
    .map((row) => ({ sequence: row.sequence, ...JSON.parse(row.payload_json) }));

const AUTO_EVENTS = [
  "work.new_repositories_detected",
  "work.project_auto_registered",
  "work.project_auto_attach_requested",
  "work.project_attached",
];

test("a repository the Worker created is registered as a Project and the Work moves into it", async (t) => {
  const outside = await tempFolder(t, "owl-auto-registration-outside-");
  const repository = join(outside, "created-by-work");
  if (!await birthtimeIsAvailable(outside)) return t.skip("this file system does not report a creation time");
  let secondTaskWorktree = null;
  const { core, db, state } = await createAutoRegistrationCore(t, {
    tasks: [plannedTask("T-create", "create repository"), plannedTask("T-later", "later task", ["T-create"])],
    workers: {
      "create repository": async (request) => {
        assert.ok(request.git_template_dir, "a Project-less Work gives its Worker a template directory");
        return [await makeRepository(repository, { templateDir: request.git_template_dir })];
      },
      "later task": async (request) => {
        // Read while the worktree exists: it is removed when the Work completes.
        secondTaskWorktree = { path: request.context.worktree, gitDir: gitIn(request.context.worktree, ["rev-parse", "--git-dir"]), commonDir: gitIn(request.context.worktree, ["rev-parse", "--git-common-dir"]) };
        return [];
      },
    },
  });
  const workId = await startProjectlessWork(core, "auto-register");
  await waitForWork(db, workId, "completed");

  const project = db.get("SELECT * FROM projects");
  assert.equal(project.canonical_path, repository);
  assert.equal(project.base_branch, gitIn(repository, ["rev-parse", "--abbrev-ref", "HEAD"]));
  assert.deepEqual(JSON.parse(project.allowed_roots_json), [repository]);
  assert.equal(db.get("SELECT COUNT(*) AS count FROM projects").count, 1);
  assert.equal(db.get("SELECT project_id FROM works WHERE id = ?", workId).project_id, project.id);

  assert.deepEqual(eventTypes(db, workId).filter((type) => AUTO_EVENTS.includes(type)), AUTO_EVENTS);
  const [detected] = eventRows(db, workId, "work.new_repositories_detected");
  assert.deepEqual(detected.candidates.map((candidate) => candidate.canonical_path), [repository]);
  const [registered] = eventRows(db, workId, "work.project_auto_registered");
  assert.equal(registered.project_id, project.id);
  assert.equal(registered.detection_event_id, db.get("SELECT id FROM events WHERE work_id = ? AND type = 'work.new_repositories_detected'", workId).id);
  const [attached] = eventRows(db, workId, "work.project_attached");
  assert.equal(attached.project_id ?? attached.to_project_id, project.id);

  // The Task after the move works in a Git worktree of the new Project, not an isolated folder.
  assert.ok(secondTaskWorktree, "the later Task ran");
  assert.notEqual(secondTaskWorktree.path, repository);
  assert.notEqual(secondTaskWorktree.gitDir, secondTaskWorktree.commonDir, "a linked Git worktree has its own git dir");
  assert.equal(realpathSync(secondTaskWorktree.commonDir), join(repository, ".git"));
  assert.equal(state.requests.find((request) => request.title === "later task").project_id, project.id);
});

test("pre-existing folders, unmarked repositories and another Work's repositories are not registered", async (t) => {
  const outside = await tempFolder(t, "owl-auto-registration-skip-");
  if (!await birthtimeIsAvailable(outside)) return t.skip("this file system does not report a creation time");
  const plain = join(outside, "plain-before");
  const existingRepository = join(outside, "repository-before");
  await mkdir(plain);
  await makeRepository(existingRepository);
  // Wait until both folders are strictly older than the Work's start.
  await waitFor(() => (Date.now() > Math.max(...[plain, existingRepository].map(() => Date.now() - 1)) ? true : null), { timeoutMs: 1_000, intervalMs: 5, message: "clock advance" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const unmarked = join(outside, "unmarked");
  const foreign = join(outside, "foreign");
  const { core, db } = await createAutoRegistrationCore(t, {
    tasks: [plannedTask("T-one", "make repositories")],
    workers: {
      "make repositories": async (request) => {
        // Files outside every qualifying repository fail Core's claimed-change check unless reported as removed, so these are.
        const notOutput = (file) => ({ file, action: "removed" });
        const files = [];
        files.push(notOutput(await makeRepository(unmarked)));
        // A mark that names a different Work.
        const foreignTemplate = join(outside, "foreign-template");
        await mkdir(foreignTemplate, { recursive: true });
        gitIn(outside, ["config", "--file", join(foreignTemplate, "config"), "owl.createdByWork", "another-work"]);
        files.push(notOutput(await makeRepository(foreign, { templateDir: foreignTemplate })));
        // Marked init in an older plain folder and in an older repository.
        gitIn(plain, ["init", "--initial-branch=main"], { GIT_TEMPLATE_DIR: request.git_template_dir });
        gitIn(plain, ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "--allow-empty", "-m", "x"]);
        gitIn(existingRepository, ["init"], { GIT_TEMPLATE_DIR: request.git_template_dir });
        for (const file of [join(plain, "a.txt"), join(existingRepository, "created.txt")]) {
          await writeFile(file, "x");
          files.push(notOutput(file));
        }
        return files;
      },
    },
  });
  const workId = await startProjectlessWork(core, "auto-register-skip");
  await waitForWork(db, workId, "completed");
  assert.equal(db.get("SELECT COUNT(*) AS count FROM projects").count, 0);
  assert.equal(db.get("SELECT project_id FROM works WHERE id = ?", workId).project_id, null);
  assert.deepEqual(eventTypes(db, workId).filter((type) => AUTO_EVENTS.includes(type)), []);
});

