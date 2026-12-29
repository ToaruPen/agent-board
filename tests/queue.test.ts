import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type QueueJob,
  type QueueSourceRow,
  freeSlots,
  inQueueOrder,
  longestWaitMs,
  queueHealth,
  waitReason,
} from "../src/shared/queue.js";

const NOW = Date.parse("2026-01-10T12:00:00.000Z");
const ago = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();

function job(id: string, slots: number, enqueued: number, started: number | null): QueueJob {
  return {
    enqueued_at: ago(enqueued),
    enqueued_basis: "file_time",
    job_id: id,
    kind: "test",
    label: "cargo test",
    lane: "long",
    priority: false,
    slots,
    started_at: started === null ? null : ago(started),
    worktree: "demo",
  };
}

// 11 of 14 long slots are reserved, a 5-slot test waits, and all three short slots are free.
function source(extra: Partial<QueueSourceRow> = {}): QueueSourceRow {
  return {
    adapter: "goccha-places",
    jobs: [job("a", 6, 700, 600), job("b", 5, 500, 400), job("c", 5, 240, null)],
    lanes: [
      { id: "short", reserved_slots: 0, running: 0, total_slots: 3, waiting: 0 },
      { id: "long", reserved_slots: 11, running: 2, total_slots: 14, waiting: 1 },
    ],
    machine_id: "desk",
    observed_at: ago(5),
    source_id: "main",
    status: "ok",
    truncated: false,
    ...extra,
  };
}

test("a wait names the missing slots, and free slots of another lane do not help", () => {
  const queue = source();
  const waiting = queue.jobs[2] as QueueJob;
  assert.deepEqual(waitReason(waiting, queue), {
    free: 3,
    kind: "slots",
    needed: 5,
    otherFree: [{ free: 3, lane: "short" }],
  });
  assert.equal(waitReason(queue.jobs[0] as QueueJob, queue), null);
});

test("a job that would fit waits for its turn behind older ones", () => {
  const small = job("d", 2, 60, null);
  const queue = source();
  queue.jobs.push(small);
  assert.deepEqual(waitReason(small, queue), { ahead: 1, kind: "turn" });
});

test("a priority job goes first, and the older normal one waits behind it", () => {
  const normal = job("d", 2, 60, null);
  const first = { ...job("e", 2, 30, null), priority: true };
  const queue = source({ jobs: [normal, first] });
  assert.deepEqual(waitReason(first, queue), { ahead: 0, kind: "turn" });
  assert.deepEqual(waitReason(normal, queue), { ahead: 1, kind: "turn" });
  const running = job("f", 2, 90, 10);
  assert.deepEqual(inQueueOrder([normal, first, running]), [running, first, normal]);
});

test("only one priority job at a time goes past the others of its lane", () => {
  const normal = job("d", 2, 90, null);
  const first = { ...job("e", 2, 60, null), priority: true };
  const second = { ...job("f", 2, 30, null), priority: true };
  assert.deepEqual(inQueueOrder([second, normal, first]), [first, normal, second]);
  const running = { ...job("g", 2, 120, 10), priority: true };
  const jobs = [running, second, normal, first];
  assert.deepEqual(inQueueOrder(jobs), [running, normal, first, second]);
  assert.deepEqual(waitReason(second, source({ jobs })), { ahead: 2, kind: "turn" });
  // Another lane has its own.
  const elsewhere = { ...second, lane: "short" };
  assert.deepEqual(inQueueOrder([running, normal, elsewhere]), [running, elsewhere, normal]);
});

test("the longest wait counts only jobs that have not started", () => {
  assert.equal(longestWaitMs(source(), "long", NOW), 240_000);
  assert.equal(longestWaitMs(source(), "short", NOW), null);
});

test("an over-reserved lane has no free slots, never a negative number", () => {
  assert.equal(
    freeSlots({ id: "long", reserved_slots: 9, running: 1, total_slots: 4, waiting: 0 }),
    0,
  );
});

test("an empty queue differs from one that nobody can see", () => {
  const empty = source({
    jobs: [],
    lanes: [{ id: "long", reserved_slots: 0, running: 0, total_slots: 14, waiting: 0 }],
  });
  assert.equal(queueHealth(empty, true, NOW), "empty");
  assert.equal(queueHealth(source(), true, NOW), "busy");
  assert.equal(queueHealth(empty, false, NOW), "offline");
  assert.equal(queueHealth({ ...empty, observed_at: ago(600) }, true, NOW), "stale");
  assert.equal(
    queueHealth(source({ jobs: [], lanes: [], status: "unconfigured" }), true, NOW),
    "unconfigured",
  );
  assert.equal(
    queueHealth(source({ jobs: [], lanes: [], status: "unreadable" }), true, NOW),
    "unreadable",
  );
});
