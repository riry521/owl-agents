import assert from "node:assert/strict";
import { test } from "node:test";

import { WorkDriver } from "../../packages/core/dist/work-driver.js";

test("stop() resolves only after an in-flight tick has finished", async () => {
  let finishTick;
  let markTickStarted;
  let tickFinished = false;
  const tickCompletion = new Promise((resolve) => { finishTick = resolve; });
  const tickStarted = new Promise((resolve) => { markTickStarted = resolve; });
  const driver = new WorkDriver({
    tick: async () => {
      markTickStarted();
      await tickCompletion;
      tickFinished = true;
    },
    getState: () => "running",
    onTickError: async () => {},
    tickIntervalMs: 1,
  });

  driver.start(["work-1"]);
  await tickStarted;
  const stopped = driver.stop().then(() => tickFinished);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(tickFinished, false);
  finishTick();
  assert.equal(await stopped, true);
});

