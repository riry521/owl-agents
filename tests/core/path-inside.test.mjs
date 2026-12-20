import assert from "node:assert/strict";
import test from "node:test";
import { isPathInside } from "../../packages/core/dist/path-inside.js";

test("a parent, a sibling and a .. escape are outside", () => {
  assert.equal(isPathInside("/a/b", "/a", true), false);
  assert.equal(isPathInside("/a/b", "/a/x", true), false);
  assert.equal(isPathInside("/a/b", "/a/b/../x", true), false);
});
