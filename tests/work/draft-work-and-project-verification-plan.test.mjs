import assert from "node:assert/strict";
import { test } from "node:test";

import { createCore } from "../../packages/core/dist/index.js";
import { ADVISOR_TEXT } from "../../packages/core/dist/advisor-text.js";
import { createUlid } from "../../packages/db/dist/index.js";
import { openTestDatabase } from "../helpers/db.mjs";

function action(title, draft) {
  const payload = { title, summary: `Do ${title}.`, size: "small", project_id: null };
  if (draft !== undefined) payload.draft = draft;
  return { type: "create_work", description: title, payload };
}

async function setup(t) {
  const { root, db } = await openTestDatabase(t, { prefix: "owl-draft-work-" });
  const agentRunner = {
    runManagerPlan: async () => { throw new Error("unexpected"); },
    runWorker: async () => ({ outcome: "failed", failure_class: "deterministic", error_key: "draft_test", retry_allowed: false, message: "stop" }),
    runReviewer: async () => { throw new Error("unexpected"); },
    runAdvisor: async () => { throw new Error("unexpected"); },
  };
  const core = createCore({ db, agentRunner, version: "draft-test", owlRoot: root, dataDir: root });
  const { conversation_id } = await core.getActiveConversation();
  const send = async (a) => {
    const id = await core.advisorActions.persistAdvisorReply(conversation_id, "", createUlid(), { channel: "web" }, [a]);
    return db.get("SELECT body FROM messages WHERE id = ?", id).body;
  };
  return { db, send };
}

const startedCount = (db, workId) =>
  db.get("SELECT COUNT(*) AS n FROM events WHERE work_id = ? AND type = 'work.started'", workId).n;

test("draft:true creates a memo Work without starting it and says so", async (t) => {
  const { db, send } = await setup(t);
  const body = await send(action("Draft work", true));
  const work = db.get("SELECT id, state FROM works WHERE title = ?", "Draft work");
  assert.equal(work.state, "memo");
  assert.equal(startedCount(db, work.id), 0);
  assert.equal(body, ADVISOR_TEXT.ja.createdDraft("Draft work", work.id));
  assert.match(ADVISOR_TEXT.en.createdDraft("Draft work", work.id), /draft.*not been started/u);
  assert.match(ADVISOR_TEXT.ja.createdDraft("Draft work", work.id), /下書き.*開始していません/u);
});

