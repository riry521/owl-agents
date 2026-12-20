// Sweeping processes an agent run left behind. Only processes that carry this
// instance's OWL_INSTANCE_ID and the id of a finished run are ever killed.
import assert from "node:assert/strict";
import { test } from "node:test";

import { WorkspaceProcessSweeper } from "../../packages/core/dist/workspace-process-sweeper.js";

const WS = "/ws";
const OWL = 100;
const ME = "inst-mine";
const entries = [
  { work_id: "w1", task_id: "t1", path: `${WS}/w1/t1` },
  { work_id: "w1", task_id: "t2", path: `${WS}/w1/t2` },
  { work_id: "w1", task_id: null, path: `${WS}/w1/__work__` },
  { work_id: "w2", task_id: "t9", path: `${WS}/w2/t9` },
];
const idle = { works: new Set(), tasks: new Set() };
const runTable = {
  done1: { work_id: "w1", task_id: "t1", active: false },
  done2: { work_id: "w1", task_id: "t2", active: false },
  live1: { work_id: "w1", task_id: "t1", active: true },
  doneW: { work_id: "w1", task_id: null, active: false },
  done9: { work_id: "w2", task_id: "t9", active: false },
};

function row(pid, ppid, args, extra = {}) {
  return { pid, ppid, pgid: pid, tty: null, args, instanceId: null, runId: null, ...extra };
}
const mine = (runId) => ({ instanceId: ME, runId });

function fakeSweeper({ table, activity = idle, runs = runTable, dead = true }) {
  const signals = [];
  const alive = new Set(table.map((r) => r.pid));
  const logs = [];
  const sweeper = new WorkspaceProcessSweeper({
    listWorkspaces: async () => entries,
    activity: () => activity,
    instanceId: ME,
    runs: (ids) => new Map(ids.filter((id) => runs[id]).map((id) => [id, runs[id]])),
    ownerPid: OWL,
    snapshot: async () => table,
    signal: (pid, name) => {
      signals.push([pid, name]);
      if (dead && name === "SIGTERM") for (const r of table) if (r.pid === Math.abs(pid) || (pid < 0 && r.pgid === -pid)) alive.delete(r.pid);
      return true;
    },
    isAlive: (pid) => alive.has(pid),
    graceMs: 100,
    log: (message) => logs.push(message),
    platform: "linux",
  });
  return { sweeper, signals, logs };
}

const killed = (signals) => signals.filter(([, name]) => name === "SIGTERM").map(([pid]) => pid);

test("a marked orphan of a finished run is terminated and logged without its environment", async () => {
  const { sweeper, signals, logs } = fakeSweeper({
    table: [row(1, 0, "init"), row(OWL, 1, "owl"), row(500, 1, "node server.js SECRET=hunter2", mine("done1"))],
  });
  assert.deepEqual((await sweeper.sweep()).map((s) => s.pid), [500]);
  assert.deepEqual(killed(signals), [-500]);
  assert.match(logs[0], /500/);
  assert.match(logs[0], /done1/);
  assert.doesNotMatch(logs[0], /hunter2/);
});

test("processes without markers are never killed, whatever directory they are in", async () => {
  const { sweeper, signals } = fakeSweeper({
    table: [row(500, 1, "code /ws/w1/t1 --folder-uri"), row(501, 1, "git fsmonitor--daemon run", {}), row(502, 1, "tsserver", { runId: "done1" })],
  });
  assert.deepEqual(await sweeper.sweep(), []);
  assert.deepEqual(signals, []);
});

test("a process marked by another instance is never killed", async () => {
  const { sweeper } = fakeSweeper({ table: [row(500, 1, "x", { instanceId: "inst-other", runId: "done1" })] });
  assert.deepEqual(await sweeper.sweep(), []);
});

test("the owner, its descendants and processes with a tty are never swept", async () => {
  const { sweeper, signals } = fakeSweeper({
    table: [
      row(OWL, 1, "owl-server", mine("done1")),
      row(200, OWL, "agent", mine("done1")),
      row(201, 200, "dev server", { ...mine("done1"), pgid: 999 }),
      row(300, 1, "bash", { ...mine("done1"), tty: "ttys003" }),
      row(400, 1, "leftover", mine("done1")),
    ],
  });
  assert.deepEqual((await sweeper.sweep()).map((s) => s.pid), [400]);
  assert.deepEqual(killed(signals), [-400]);
});

test("a marked orphan whose run is active is kept", async () => {
  const { sweeper } = fakeSweeper({ table: [row(500, 1, "x", mine("live1"))] });
  assert.deepEqual(await sweeper.sweep(), []);
});
