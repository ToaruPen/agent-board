import { ID_LIMIT, SHORT_FIELD_LIMIT, SOURCE_LIMIT } from "./limits.js";
import {
  type PostOrder,
  alignClockTime,
  alignEventTime,
  isSentAtSkewed,
  parsePostOrder,
} from "./normalizer.js";
import { PERF } from "./perf.js";
import type {
  EnqueuedBasis,
  JobKind,
  QueueJob,
  QueueJobRow,
  QueueLane,
  QueueReadStatus,
  QueueSnapshot,
  QueueSourceRow,
  QueueWaitOutcome,
} from "./queue.js";

export interface QueueObservedInterval {
  from: string;
  source_id: string;
  to: string;
}

export interface QueueIngestPayload {
  intervals: QueueObservedInterval[];
  postOrder?: PostOrder;
  records: QueueJobRow[];
  skewed?: boolean;
  snapshots: QueueSourceRow[];
}

const VALID_KINDS = new Set<JobKind>(["build", "capture", "check", "other", "review", "test"]);
const VALID_BASES = new Set<EnqueuedBasis>(["file_time", "first_seen", "recorded"]);
const VALID_STATUSES = new Set<QueueReadStatus>(["ok", "unconfigured", "unreadable"]);
const VALID_OUTCOMES = new Set<QueueWaitOutcome>(["left", "started"]);
const SAFE_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SAFE_WORKTREE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_INTERVAL_MS = 10 * 60 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function safeToken(value: unknown, maxLen: number): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLen) return null;
  if (!SAFE_TOKEN_RE.test(value)) return null;
  return value;
}

function safeLabel(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > SOURCE_LIMIT) return null;
  if (/[\r\n\0]/.test(value)) return null;
  return value;
}

function safeWorktree(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || value.length === 0 || value.length > SHORT_FIELD_LIMIT) {
    return null;
  }
  if (!SAFE_WORKTREE_RE.test(value) || value.includes("..")) return null;
  return value;
}

function nonNegInt(value: unknown, max = 10_000): number | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) {
    return null;
  }
  return value;
}

function parseJob(
  raw: unknown,
  receivedAt: string,
  sentAt: string | undefined,
  clockOffsetMs?: number,
): QueueJob {
  if (!isRecord(raw)) throw new Error("queue job must be an object");
  const jobId = safeToken(raw.job_id, SHORT_FIELD_LIMIT);
  const lane = safeToken(raw.lane, 32);
  const label = safeLabel(raw.label);
  const slots = nonNegInt(raw.slots, 10_000);
  if (!jobId || !lane || !label || slots === null) {
    throw new Error("queue job is missing a required field");
  }
  if (typeof raw.kind !== "string" || !VALID_KINDS.has(raw.kind as JobKind)) {
    throw new Error("queue job kind is invalid");
  }
  if (
    typeof raw.enqueued_basis !== "string" ||
    !VALID_BASES.has(raw.enqueued_basis as EnqueuedBasis)
  ) {
    throw new Error("queue job enqueued_basis is invalid");
  }
  if (typeof raw.enqueued_at !== "string" || !Number.isFinite(Date.parse(raw.enqueued_at))) {
    throw new Error("queue job enqueued_at is invalid");
  }
  if (typeof raw.priority !== "boolean") {
    throw new Error("queue job priority must be a boolean");
  }
  const enqueuedAt = alignClockTime(raw.enqueued_at, receivedAt, sentAt, clockOffsetMs);
  if (enqueuedAt === null) throw new Error("queue job enqueued_at is invalid");
  let startedAt: string | null = null;
  if (raw.started_at !== null && raw.started_at !== undefined) {
    if (typeof raw.started_at !== "string" || !Number.isFinite(Date.parse(raw.started_at))) {
      throw new Error("queue job started_at is invalid");
    }
    const alignedStart = alignClockTime(raw.started_at, receivedAt, sentAt, clockOffsetMs);
    if (alignedStart === null) throw new Error("queue job started_at is invalid");
    startedAt = Date.parse(alignedStart) < Date.parse(enqueuedAt) ? enqueuedAt : alignedStart;
  }
  return {
    enqueued_at: enqueuedAt,
    enqueued_basis: raw.enqueued_basis as EnqueuedBasis,
    job_id: jobId,
    kind: raw.kind as JobKind,
    label,
    lane,
    priority: raw.priority,
    slots,
    started_at: startedAt,
    worktree: safeWorktree(raw.worktree),
  };
}

function parseLane(raw: unknown): QueueLane {
  if (!isRecord(raw)) throw new Error("queue lane must be an object");
  const id = safeToken(raw.id, 32);
  const totalSlots = nonNegInt(raw.total_slots);
  const reservedSlots = nonNegInt(raw.reserved_slots);
  const running = nonNegInt(raw.running);
  const waiting = nonNegInt(raw.waiting);
  if (
    !id ||
    totalSlots === null ||
    reservedSlots === null ||
    running === null ||
    waiting === null
  ) {
    throw new Error("queue lane is invalid");
  }
  return {
    id,
    reserved_slots: reservedSlots,
    running,
    total_slots: totalSlots,
    waiting,
  };
}

function parseSnapshot(
  raw: unknown,
  machineId: string,
  receivedAt: string,
  sentAt: string | undefined,
  clockOffsetMs?: number,
): QueueSourceRow | null {
  if (!isRecord(raw)) throw new Error("queue snapshot must be an object");
  const adapter = safeToken(raw.adapter, SOURCE_LIMIT);
  const sourceId = safeToken(raw.source_id, SOURCE_LIMIT);
  if (!adapter || !sourceId) throw new Error("queue snapshot adapter or source_id is invalid");
  if (typeof raw.status !== "string" || !VALID_STATUSES.has(raw.status as QueueReadStatus)) {
    throw new Error("queue snapshot status is invalid");
  }
  if (typeof raw.observed_at !== "string" || !Number.isFinite(Date.parse(raw.observed_at))) {
    throw new Error("queue snapshot observed_at is invalid");
  }
  if (!Array.isArray(raw.lanes) || raw.lanes.length > 16) {
    throw new Error("queue snapshot lanes is invalid");
  }
  if (!Array.isArray(raw.jobs)) {
    throw new Error("queue snapshot jobs must be an array");
  }
  const observedAt = alignEventTime(
    raw.observed_at,
    receivedAt,
    sentAt,
    PERF.queueRetentionDays,
    clockOffsetMs,
  );
  const lanes = raw.lanes.map(parseLane);
  const rawJobs = raw.jobs.slice(0, PERF.queueSnapshotJobCap);
  const jobs = rawJobs.map((job) => parseJob(job, receivedAt, sentAt, clockOffsetMs));
  if (observedAt === null) return null;
  const truncated = Boolean(raw.truncated) || raw.jobs.length > PERF.queueSnapshotJobCap;
  return {
    adapter,
    jobs,
    lanes,
    machine_id: machineId,
    observed_at: observedAt,
    source_id: sourceId,
    status: raw.status as QueueReadStatus,
    truncated,
  };
}

function parseJobRecord(
  raw: unknown,
  machineId: string,
  receivedAt: string,
  sentAt: string | undefined,
  clockOffsetMs?: number,
): QueueJobRow | null {
  if (!isRecord(raw)) throw new Error("queue job record must be an object");
  const sourceId = safeToken(raw.source_id, SOURCE_LIMIT);
  if (!sourceId) throw new Error("queue job record source_id is invalid");
  if (typeof raw.outcome !== "string" || !VALID_OUTCOMES.has(raw.outcome as QueueWaitOutcome)) {
    throw new Error("queue job record outcome is invalid");
  }
  const job = parseJob(raw, receivedAt, sentAt, clockOffsetMs);
  let endedAt: string | null = null;
  if (raw.ended_at !== null && raw.ended_at !== undefined) {
    if (typeof raw.ended_at !== "string" || !Number.isFinite(Date.parse(raw.ended_at))) {
      throw new Error("queue job record ended_at is invalid");
    }
    const alignedEnd = alignClockTime(raw.ended_at, receivedAt, sentAt, clockOffsetMs);
    if (alignedEnd === null) throw new Error("queue job record ended_at is invalid");
    const floor = job.started_at ?? job.enqueued_at;
    endedAt = Date.parse(alignedEnd) < Date.parse(floor) ? floor : alignedEnd;
  }
  const receivedMs = Date.parse(receivedAt);
  const sortMs = Date.parse(job.started_at ?? job.enqueued_at);
  const retentionCutoffMs = receivedMs - PERF.queueRetentionDays * 24 * 60 * 60 * 1000;
  if (Number.isFinite(receivedMs) && Number.isFinite(sortMs) && sortMs < retentionCutoffMs) {
    return null;
  }
  return {
    ...job,
    ended_at: endedAt,
    machine_id: machineId,
    outcome: raw.outcome as QueueWaitOutcome,
    source_id: sourceId,
  };
}

function parseInterval(
  raw: unknown,
  receivedAt: string,
  sentAt: string | undefined,
  clockOffsetMs?: number,
): QueueObservedInterval | null {
  if (!isRecord(raw)) throw new Error("queue interval must be an object");
  const sourceId = safeToken(raw.source_id, SOURCE_LIMIT);
  if (
    !sourceId ||
    typeof raw.from !== "string" ||
    typeof raw.to !== "string" ||
    !Number.isFinite(Date.parse(raw.from)) ||
    !Number.isFinite(Date.parse(raw.to))
  ) {
    throw new Error("queue interval is invalid");
  }
  const from = alignClockTime(raw.from, receivedAt, sentAt, clockOffsetMs);
  const to = alignClockTime(raw.to, receivedAt, sentAt, clockOffsetMs);
  if (from === null || to === null) return null;
  const receivedMs = Date.parse(receivedAt);
  const retentionCutoffMs = receivedMs - PERF.queueRetentionDays * 24 * 60 * 60 * 1000;
  const toMs = Date.parse(to);
  if (Number.isFinite(retentionCutoffMs) && toMs <= retentionCutoffMs) return null;
  const fromMs = Math.max(Date.parse(from), retentionCutoffMs);
  if (toMs <= fromMs) return null;
  const clampedFrom =
    toMs - fromMs > MAX_INTERVAL_MS
      ? new Date(toMs - MAX_INTERVAL_MS).toISOString()
      : new Date(fromMs).toISOString();
  return { from: clampedFrom, source_id: sourceId, to };
}

export function parseQueueIngestBody(
  body: unknown,
  machineId: string,
  receivedAt: string,
  clockOffsetMs?: number,
): QueueIngestPayload {
  if (!isRecord(body)) throw new Error("queue ingest body must be an object");
  const postOrder = parsePostOrder(body);
  const sentAt =
    typeof body.sent_at === "string" && body.sent_at.length <= ID_LIMIT ? body.sent_at : undefined;
  if (isSentAtSkewed(sentAt, receivedAt)) {
    return {
      intervals: [],
      ...(postOrder ? { postOrder } : {}),
      records: [],
      skewed: true,
      snapshots: [],
    };
  }
  const rawSnapshots = body.snapshots ?? [];
  const rawRecords = body.records ?? [];
  const rawIntervals = body.intervals ?? [];
  if (!Array.isArray(rawSnapshots) || rawSnapshots.length > PERF.queueMaxSnapshotsPerPost) {
    throw new Error("queue snapshots is invalid");
  }
  if (!Array.isArray(rawRecords) || rawRecords.length > PERF.queueMaxRecordsPerPost) {
    throw new Error("queue records is invalid");
  }
  if (!Array.isArray(rawIntervals) || rawIntervals.length > PERF.queueMaxIntervalsPerPost) {
    throw new Error("queue intervals is invalid");
  }
  const snapshots: QueueSourceRow[] = [];
  for (const item of rawSnapshots) {
    const parsed = parseSnapshot(item, machineId, receivedAt, sentAt, clockOffsetMs);
    if (parsed) snapshots.push(parsed);
  }
  const records: QueueJobRow[] = [];
  for (const item of rawRecords) {
    const parsed = parseJobRecord(item, machineId, receivedAt, sentAt, clockOffsetMs);
    if (parsed) records.push(parsed);
  }
  const intervals: QueueObservedInterval[] = [];
  for (const item of rawIntervals) {
    const parsed = parseInterval(item, receivedAt, sentAt, clockOffsetMs);
    if (parsed) intervals.push(parsed);
  }
  return { intervals, ...(postOrder ? { postOrder } : {}), records, snapshots };
}

export function queueSnapshotSemantic(row: QueueSnapshot): string {
  return JSON.stringify({ ...row, observed_at: "" });
}
