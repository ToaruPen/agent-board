import assert from "node:assert/strict";
import test from "node:test";
import type { RunRow } from "../src/shared/envelope.js";
import { type Bar, packLanes } from "../src/ui/lanes.js";

function bar(session: string, startMs: number, endMs: number): Bar {
  return { endMs, open: false, run: { session_id: session } as RunRow, startMs };
}
const shape = (lanes: Bar[][]) =>
  lanes.map((lane) => lane.map((b) => `${b.run.session_id}${b.startMs}`).join(" "));

test("the number of rows is the peak number of simultaneous runs", () => {
  const lanes = packLanes([bar("a", 0, 10), bar("b", 5, 15), bar("c", 10, 20), bar("d", 16, 18)]);
  assert.deepEqual(shape(lanes), ["a0 c10", "b5 d16"]);
});

test("a session returns to its own row when that row is free", () => {
  const lanes = packLanes([bar("a", 0, 10), bar("b", 0, 30), bar("a", 40, 50), bar("b", 41, 60)]);
  assert.deepEqual(shape(lanes), ["a0 a40", "b0 b41"]);
});
