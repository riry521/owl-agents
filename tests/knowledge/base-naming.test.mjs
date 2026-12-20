import assert from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { KnowledgeBase } from "../../packages/core/dist/knowledge-base.js";
import { tempDir } from "../helpers/temp.mjs";

async function newKnowledgeBase(t) {
  const root = await tempDir(t, "owl-knowledge-base-naming-");
  const knowledge = new KnowledgeBase(root);
  await knowledge.ensureDirectories();
  return knowledge;
}

async function seedNote(knowledge, filename = "sample.md") {
  await mkdir(join(knowledge.knowledgeDir, "notes"), { recursive: true });
  await writeFile(
    join(knowledge.knowledgeDir, "notes", filename),
    "---\ntags: []\ncreated: 2026-09-26\n---\n# Note\n\nBody\n",
  );
  return `notes/${filename}`;
}

test("update, remove and upsert reject notes managed files", async (t) => {
  const knowledge = await newKnowledgeBase(t);
  const path = await seedNote(knowledge);

  await assert.rejects(knowledge.update(path, { body: "Changed" }), /^Error: notes_managed: notes\/sample\.md$/u);
  await assert.rejects(knowledge.remove(path), /^Error: notes_managed: notes\/sample\.md$/u);
  await assert.rejects(knowledge.upsert({
    folder: "notes",
    filename: "other.md",
    tags: [],
    body: "Body",
  }), /^Error: notes_managed: notes$/u);
  assert.deepEqual(await readdir(join(knowledge.knowledgeDir, "notes")), ["sample.md"]);
});

test("update refuses frontmatter it cannot keep instead of overwriting it", async (t) => {
  const knowledge = await newKnowledgeBase(t);
  const files = {
    "comment.md": "---\n# owner note\ntags: [a]\ncreated: 2026-09-26\n---\nbody\n",
    "crlf.md": "---\r\ntags: [a]\r\ncreated: 2026-09-26\r\nsource: x\r\n---\r\nbody\r\n",
    "tags-anchor.md": "---\ntags: &shared [alpha]\ncreated: 2026-09-26\naliases: *shared\n---\nbody\n",
    "tag-item-alias.md": "---\nbase: &b beta\ntags: [alpha, *b]\ncreated: 2026-09-26\n---\nbody\n",
    "tag-block-item.md": "---\ntags:\n  - !!str alpha\ncreated: 2026-09-26\n---\nbody\n",
    "tags-comment-anchor.md": "---\ntags: [&shared alpha] # note\ncreated: 2026-09-26\naliases: *shared\n---\nbody\n",
    "tags-mapping-item.md": "---\ntags:\n  - name: alpha\ncreated: 2026-09-26\n---\nbody\n",
    "tags-nested.md": "---\ntags: [[alpha, beta]]\ncreated: 2026-09-26\n---\nbody\n",
    "tags-quoted-mapping.md": "---\ntags: ['name': 'alpha']\ncreated: 2026-09-26\n---\nbody\n",
    "tags-nested-block.md": "---\ntags:\n  - - alpha\ncreated: 2026-09-26\n---\nbody\n",
    "tags-explicit-key.md": "---\ntags:\n  - ? alpha\ncreated: 2026-09-26\n---\nbody\n",
    "tags-comment-in-array.md": "---\ntags: ['alpha' # note ]\ncreated: 2026-09-26\n---\nbody\n",
    "created-anchor.md": "---\ntags: [a]\ncreated: &day 2026-09-26\nupdated: *day\n---\nbody\n",
  };
  for (const [name, content] of Object.entries(files)) {
    const path = join(knowledge.knowledgeDir, "global", name);
    await writeFile(path, content);
    await assert.rejects(knowledge.update(`global/${name}`, { body: "new" }), /unsupported_frontmatter/u);
    assert.equal(await readFile(path, "utf8"), content);
  }
});

const bodyOnlyTagsLines = [
  "tags:\n  - alpha\n    - beta",
  "tags: [alpha]\n  - beta",
  "tags: [a, b] # note ]",
  "tags:\n  - name: alpha",
  "tags: [[alpha, beta]]",
];
for (const lines of bodyOnlyTagsLines) {
  test(`a body-only update leaves the tags lines as written or refuses the file: ${JSON.stringify(lines)}`, async (t) => {
    const knowledge = await newKnowledgeBase(t);
    const path = join(knowledge.knowledgeDir, "global", "raw.md");
    const original = `---\n${lines}\ncreated: 2026-09-26\n---\nold\n`;
    await writeFile(path, original);
    try {
      await knowledge.update("global/raw.md", { body: "new" });
    } catch (error) {
      assert.match(error.message, /unsupported_frontmatter/u);
      assert.equal(await readFile(path, "utf8"), original);
      return;
    }
    assert.equal(await readFile(path, "utf8"), `---\n${lines}\ncreated: 2026-09-26\n---\n\nnew`);
  });
}
