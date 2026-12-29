// Job queues of a machine. A job is a build, a test run or a capture, never an agent.
// Slots are reservations handed out by the queue. They say nothing about CPU use.

export type JobKind = "build" | "capture" | "check" | "other" | "review" | "test";

// "recorded": the queue wrote the time down. "file_time": the creation time of the queue ticket.
// "first_seen": neither exists, so the job was enqueued no later than this and a wait is a lower bound.
export type EnqueuedBasis = "file_time" | "first_seen" | "recorded";

export interface QueueJob {
  enqueued_at: string;
  enqueued_basis: EnqueuedBasis;
  // Opaque and unique per job, also when the queue hands the same ticket number out again.
  job_id: string;
  kind: JobKind;
  // Built from a fixed vocabulary on the machine, such as "cargo test". Never a raw command line.
  label: string;
  lane: string;
  // Let past the others by the operator of the queue.
  priority: boolean;
  slots: number;
  started_at: string | null;
  // Folder name of the checkout the job runs for.
  worktree: string | null;
}

export interface QueueLane {
  id: string;
  reserved_slots: number;
  running: number;
  total_slots: number;
  waiting: number;
}

// "ok": the queue was read, and no jobs means an empty queue. "unconfigured": the adapter is on but
// this machine does not take part in the queue. "unreadable": reading failed; lanes and jobs are empty.
export type QueueReadStatus = "ok" | "unconfigured" | "unreadable";

export interface QueueSnapshot {
  // The adapter that read the queue, such as "goccha-places".
  adapter: string;
  jobs: QueueJob[];
  lanes: QueueLane[];
  observed_at: string;
  source_id: string;
  status: QueueReadStatus;
  // Jobs beyond the limit are left out of `jobs`. The lane counts still include them.
  truncated: boolean;
}

export interface QueueSourceRow extends QueueSnapshot {
  machine_id: string;
}

// "started": the wait has ended and is exact up to enqueued_basis. "left": the job was gone before
// a start was seen, so it either gave up or ran between two looks. It is not a wait sample.
export type QueueWaitOutcome = "left" | "started";

// One job as history keeps it. The end is when the ticket was first missing, not a reported end.
export interface QueueJobRecord extends QueueJob {
  // Null while it runs, and for good when nobody was looking when it ended.
  ended_at: string | null;
  outcome: QueueWaitOutcome;
}

export interface QueueJobRow extends QueueJobRecord {
  machine_id: string;
  source_id: string;
}

export interface QueueWaitStats {
  avg_wait_ms: number | null;
  lane: string;
  left: number;
  machine_id: string;
  max_wait_ms: number | null;
  // Jobs that started in the period, those that started at once included.
  samples: number;
  source_id: string;
  total_wait_ms: number;
  // Samples that waited for a second or longer.
  waited: number;
}

// How much of the period the queue was really watched. Short jobs between two looks are missed.
export interface QueueCoverage {
  first_observed_at: string | null;
  machine_id: string;
  observed_ms: number;
  source_id: string;
}

export interface QueueStats {
  coverage: QueueCoverage[];
  from: string;
  lanes: QueueWaitStats[];
  to: string;
  // Present when the job history cap evicted rows inside [from, to].
  truncated_before?: string;
}

export const QUEUE_PERIOD_HOURS = [24, 168, 720] as const;

// A queue is read every few seconds and reported at least once a minute.
export const QUEUE_STALE_MS = 150_000;

export type QueueHealth = "empty" | "busy" | "offline" | "stale" | "unconfigured" | "unreadable";

export function queueHealth(
  source: QueueSourceRow,
  machineOnline: boolean,
  now: number,
): QueueHealth {
  if (!machineOnline) return "offline";
  if (now - Date.parse(source.observed_at) > QUEUE_STALE_MS) return "stale";
  if (source.status !== "ok") return source.status;
  return source.lanes.some((lane) => lane.running + lane.waiting > 0) ? "busy" : "empty";
}

export function freeSlots(lane: QueueLane): number {
  return Math.max(0, lane.total_slots - lane.reserved_slots);
}

// Running jobs first, oldest start first. Then the waiting ones in the order the queue takes them:
// each lane lets its oldest priority job past the others, but only while no other one runs there.
export function inQueueOrder(jobs: QueueJob[]): QueueJob[] {
  const running = jobs
    .filter((job) => job.started_at !== null)
    .sort((a, b) => (a.started_at ?? "").localeCompare(b.started_at ?? ""));
  const waiting = jobs
    .filter((job) => job.started_at === null)
    .sort((a, b) => Date.parse(a.enqueued_at) - Date.parse(b.enqueued_at));
  const taken = new Set(running.filter((job) => job.priority).map((job) => job.lane));
  const passing = waiting.filter((job) => {
    if (!job.priority || taken.has(job.lane)) return false;
    taken.add(job.lane);
    return true;
  });
  return [...running, ...passing, ...waiting.filter((job) => !passing.includes(job))];
}

export type WaitReason =
  // The job needs more slots than its lane has free.
  | { free: number; kind: "slots"; needed: number; otherFree: { free: number; lane: string }[] }
  // It would fit, but the queue has not let it start yet.
  | { ahead: number; kind: "turn" };

export function waitReason(job: QueueJob, source: QueueSnapshot): WaitReason | null {
  if (job.started_at !== null) return null;
  const lane = source.lanes.find((each) => each.id === job.lane);
  if (!lane) return null;
  const free = freeSlots(lane);
  if (job.slots > free) {
    const otherFree = source.lanes
      .filter((each) => each.id !== lane.id && freeSlots(each) > 0)
      .map((each) => ({ free: freeSlots(each), lane: each.id }));
    return { free, kind: "slots", needed: job.slots, otherFree };
  }
  const waiting = inQueueOrder(source.jobs.filter((each) => each.lane === job.lane)).filter(
    (each) => each.started_at === null,
  );
  return { ahead: waiting.findIndex((each) => each.job_id === job.job_id), kind: "turn" };
}

export function longestWaitMs(
  source: QueueSnapshot,
  laneId: string | null,
  now: number,
): number | null {
  const waits = source.jobs
    .filter((job) => job.started_at === null && (laneId === null || job.lane === laneId))
    .map((job) => Math.max(0, now - Date.parse(job.enqueued_at)));
  return waits.length ? Math.max(...waits) : null;
}
