import assert from "node:assert/strict";
import test from "node:test";
import type { MachineRow, SessionRow } from "../src/shared/envelope.js";
import { TITLE_LIMIT } from "../src/shared/limits.js";
import type { QueueSourceRow } from "../src/shared/queue.js";
import type { T3SourceRow, T3ThreadRow } from "../src/shared/t3.js";
import {
  currentMachines,
  instructionOf,
  knownSources,
  machines,
  putQueues,
  putT3,
  queues,
  replaceSources,
  requestOf,
  sessions,
  showThreadWaits,
  t3Sources,
  t3Threads,
} from "../src/ui/model.js";

const queue = (machine_id: string, observed_at: string): QueueSourceRow => ({
  adapter: "goccha-places",
  jobs: [],
  lanes: [],
  machine_id,
  observed_at,
  source_id: "places",
  status: "ok",
  truncated: false,
});
const source = (observed_at: string): T3SourceRow => ({
  machine_id: "machine-a",
  observed_at,
  projects: [],
  status: "ok",
});
const thread = (thread_id: string) => ({ machine_id: "machine-a", thread_id }) as T3ThreadRow;
const OLD = "2026-01-01T00:00:00.000Z";
const NEW = "2026-01-01T00:01:00.000Z";

test("a snapshot that comes late keeps newer rows and drops vanished sources", () => {
  putQueues([queue("machine-a", NEW), queue("gone", NEW)]);
  putT3([source(NEW)], [thread("new")]);
  replaceSources([queue("machine-a", OLD)], [source(OLD)], [thread("old")]);
  assert.deepEqual(
    [...queues.values()].map((row) => [row.machine_id, row.observed_at]),
    [["machine-a", NEW]],
  );
  assert.equal(t3Sources.get("machine-a")?.observed_at, NEW);
  assert.deepEqual(
    [...t3Threads.values()].map((row) => row.thread_id),
    ["new"],
  );
  replaceSources([], [], []);
  assert.equal(queues.size + t3Sources.size + t3Threads.size, 0);
});

test("a snapshot does not drop a source that was added after it was asked for", () => {
  putQueues([queue("machine-a", OLD)]);
  const before = knownSources();
  putQueues([queue("machine-b", NEW)]);
  putT3([source(NEW)], [thread("new")]);
  replaceSources([], [], [], before);
  assert.deepEqual([...queues.keys()], ["machine-b places"]);
  assert.equal(t3Threads.size, 1);
  replaceSources([], [], []);
  assert.equal(queues.size + t3Sources.size + t3Threads.size, 0);
});

test("a late snapshot does not undo a change that carries the same time", () => {
  putT3([source(NEW)], [{ ...thread("t"), state: "idle" }]);
  putQueues([queue("machine-a", NEW)]);
  const before = knownSources();
  putT3([source(NEW)], [{ ...thread("t"), state: "running" }]);
  const changed = { ...queue("machine-a", NEW), truncated: true };
  putQueues([changed]);
  replaceSources(
    [queue("machine-a", NEW)],
    [source(NEW)],
    [{ ...thread("t"), state: "idle" }],
    before,
  );
  assert.equal([...t3Threads.values()][0]?.state, "running");
  assert.equal([...queues.values()][0], changed);
  // A snapshot over the socket comes in order, so it wins.
  replaceSources([queue("machine-a", NEW)], [source(NEW)], [{ ...thread("t"), state: "idle" }]);
  assert.equal([...t3Threads.values()][0]?.state, "idle");
  replaceSources([], [], []);
});

test("a late answer does not undo a machine row that came over the socket", () => {
  const row = (machine_id: string, spool_depth: number) =>
    ({ last_heartbeat_at: OLD, machine_id, spool_depth }) as MachineRow;
  machines.set("machine-a", row("machine-a", 19));
  const before = knownSources();
  machines.set("machine-a", row("machine-a", 0));
  const answer = [row("machine-a", 19), row("machine-b", 1)];
  assert.deepEqual(
    currentMachines(answer, before).map((each) => each.machine_id),
    ["machine-b"],
  );
  machines.clear();
});

test("a run whose prompt nobody saw does not show the one of an older run", () => {
  const session = {
    last_prompt: "older",
    run: { prompt: "" },
    title: "first",
  } as unknown as SessionRow;
  assert.equal(instructionOf(session), "");
  assert.equal(instructionOf({ ...session, run: null }), "older");
});

test("an instruction that begins like the first one is still shown", () => {
  const of = (title: string, prompt: string) =>
    instructionOf({ last_prompt: "", run: { prompt }, title } as unknown as SessionRow);
  assert.equal(of("build", "build"), "");
  assert.equal(of("build", "build no more, read the log"), "build no more, read the log");
  assert.equal(of("build it", "build"), "build");
  const long = "a".repeat(200);
  assert.equal(of(long.slice(0, TITLE_LIMIT), long), "");
});

test("the whole request shows only when the title is its start", () => {
  const first = "a".repeat(200);
  const session = { last_prompt: first, run: null, title: "a".repeat(TITLE_LIMIT) };
  const of = (extra: object) => requestOf({ ...session, ...extra } as unknown as SessionRow);
  assert.equal(of({}), first);
  assert.equal(of({ last_prompt: "b".repeat(200) }), "");
  assert.equal(of({ run: { prompt: "" } }), "");
});

test("a question from the thread list shows on the session and leaves with the thread", () => {
  const now = Date.parse(NEW);
  const row = {
    activity: "running",
    attention: "none",
    last_event_at: OLD,
    lifecycle: "active",
    machine_id: "machine-a",
    session_id: "s",
    subagents: [],
    t3_thread_id: "t1",
  } as unknown as SessionRow;
  sessions.set("s", row);
  machines.set("machine-a", { last_heartbeat_at: NEW, machine_id: "machine-a" } as MachineRow);
  const asks = { ...thread("t1"), state: "waiting", waiting_since: NEW } as T3ThreadRow;
  putT3([source(NEW)], [asks]);
  showThreadWaits(now);
  showThreadWaits(now);
  assert.equal(sessions.get("s")?.attention, "needs_input");
  putT3([source(NEW)], [{ ...asks, state: "idle" }]);
  showThreadWaits(now);
  assert.equal(sessions.get("s"), row);
  sessions.clear();
  machines.clear();
  replaceSources([], [], []);
});
