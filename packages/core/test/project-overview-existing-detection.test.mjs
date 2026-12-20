import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const ID = "01M3W8TMGHXETCSVDSM390EEDV";
const SCRIPT = new URL("../../../scripts/create-project-overviews.mjs", import.meta.url).pathname;
const note = (ids) => `---\nid: 01M3W8TMGHXETCSVDSM390EEDW\ntitle: t\ntags: []\nsources: []\nlinks: []\n${ids === null ? "" : `project_ids: ${ids}\n`}created: 2026-01-01T00:00:00.000Z\nupdated: 2026-01-01T00:00:00.000Z\n---\n\nbody\n`;

test("--purpose-file never overwrites or duplicates a same-named note the Project does not own", async (t) => {
  for (const content of [note(null), note("['OTHER']"), "---\n: [broken\n---\n"]) {
    const root = await mkdtemp(join(tmpdir(), "owl-overview-exist-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const notes = join(root, "notes");
    await mkdir(notes);
    const file = `project-overview-${ID}.md`;
    await writeFile(join(notes, file), content);
    const server = createServer((_req, res) => { res.end(JSON.stringify({ data: [{ id: ID, name: "demo", canonical_path: root, base_branch: "main" }] })); });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    t.after(() => server.close());
    const purposeFile = join(root, "purposes.json");
    await writeFile(purposeFile, JSON.stringify({ [ID]: "指定された日本語の目的です。" }));

    await run("node", [SCRIPT, root, `--api=http://127.0.0.1:${server.address().port}`, "--purpose-file", purposeFile]);

    assert.deepEqual(await readdir(notes), [file]);
    assert.equal(await readFile(join(notes, file), "utf8"), content);
  }
});
