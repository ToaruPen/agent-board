import {
  type AuditEntry,
  type CommandResult,
  type DialogueMessage,
  type DialogueStatus,
  MUSE_THREAD_ID,
  type PendingCommand,
  TERMINAL_STATUSES,
} from "../shared/dialogue.js";
import type {
  MachineRow,
  PullRequestRow,
  RunRow,
  SessionRow,
  StoredEvent,
} from "../shared/envelope.js";
import { parseEnvelope } from "../shared/envelope.js";
import { newMessageId } from "../shared/ids.js";
import { MESSAGE_LIMIT, truncate } from "../shared/limits.js";
import { log } from "../shared/logger.js";
import {
  CLOCK_STEP_BACK_TOLERANCE_MS,
  NORMALIZER_VERSION,
  type PostOrder,
  applyEventDetailed,
  hydrateSessionRow,
  isSentAtSkewed,
} from "../shared/normalizer.js";
import { PERF } from "../shared/perf.js";
import { type QueueIngestPayload, queueSnapshotSemantic } from "../shared/queue-wire.js";
import type {
  QueueCoverage,
  QueueJobRow,
  QueueSourceRow,
  QueueStats,
  QueueWaitStats,
} from "../shared/queue.js";
import { inT3Thread, lastActivityAt } from "../shared/status.js";
import {
  type T3RawTimes,
  T3_START_PREFIX,
  isValidT3Id,
  t3DialogueThreadId,
  t3Semantic,
  t3StartThreadId,
  t3ThreadSemantic,
} from "../shared/t3-wire.js";
import type { T3SourceRow, T3ThreadRow } from "../shared/t3.js";

export const WORKER_PERF = PERF;

export interface StoreMetrics {
  broadcasts: number;
  droppedClockSkew: number;
  droppedExpired: number;
  droppedForeignMachine: number;
  eventWrites: number;
  heartbeatWrites: number;
  ingestRequests: number;
  sessionWrites: number;
  sqlRowsRead: number;
  sqlRowsWritten: number;
}

export interface QueueObservedNotice {
  machine_id: string;
  observed_at: string;
  source_id: string;
}

export interface T3ObservedNotice {
  machine_id: string;
  observed_at: string;
}

export interface QueuePutResult {
  changed: QueueSourceRow[];
  observed: QueueObservedNotice[];
}

export interface T3PutResult {
  changed: boolean;
  observed: T3ObservedNotice | null;
}

export interface PruneCounts {
  events: number;
  messages: number;
  pulls: number;
  queueJobs: number;
  runs: number;
  sessions: number;
}

export interface ListQueueJobsOptions {
  limit: number;
  machineId?: string;
  sourceId?: string;
}

export interface ListRunsOptions {
  limit: number;
  sessionId?: string;
  since?: string;
}

export interface ListRunsResult {
  runs: RunRow[];
  truncated: boolean;
}

export interface ClockObservation {
  clockEpoch: number;
  // The offset before the clock was last set back.
  earlierOffsetMs?: number;
  hasSequence: boolean;
  offsetMs: number;
}

export interface BoardBackend {
  readonly metrics: StoreMetrics;
  addAudit(entry: Omit<AuditEntry, "audit_id">): void;
  addEvent(event: StoredEvent): void;
  addMessage(message: DialogueMessage): void;
  addRun(run: RunRow): boolean;
  clearMachinePresence(machineId: string): void;
  countEvents(): number;
  countMessages(threadId: string): number;
  countRuns(): number;
  countSessions(): number;
  deleteMessages(messageIds: string[]): void;
  deleteOldestEvents(keep: number, sessionId?: string): number;
  deleteOldestRuns(keep: number, sessionId?: string): number;
  deleteOldestSessions(keep: number): number;
  // The newest heartbeat that is part of the stored row.
  getHeartbeatOrder(machineId: string): PostOrder | null;
  getMachine(machineId: string): MachineRow | null;
  // Last pushed online state of a machine, persisted so it survives Durable Object eviction.
  // Null means unknown.
  getMachinePresence(machineId: string): boolean | null;
  getMessage(messageId: string): DialogueMessage | null;
  getSession(sessionId: string): SessionRow | null;
  hasEvent(eventId: string): boolean;
  listAudit(messageId: string): AuditEntry[];
  listBoardSessions(machineId?: string): SessionRow[];
  listEvents(sessionId: string, limit: number): StoredEvent[];
  listMachines(): MachineRow[];
  listMessages(threadId: string, limit: number): DialogueMessage[];
  // Oldest first. A null machine selects the Muse thread, the only thread without a machine.
  listMessagesByStatus(machineId: string | null, statuses: DialogueStatus[]): DialogueMessage[];
  // Oldest first across all machines (including Muse where machine_id is null).
  listMessagesByStatuses(statuses: DialogueStatus[]): DialogueMessage[];
  listMessagesByThreadPrefix(prefix: string, limit: number): DialogueMessage[];
  listPulls(): PullRequestRow[];
  listQueueJobs(options: ListQueueJobsOptions): QueueJobRow[];
  listQueueSources(): QueueSourceRow[];
  listRuns(options: ListRunsOptions): ListRunsResult;
  listSessions(machineId: string | undefined, limit: number, offset: number): SessionRow[];
  listSessionsSince(sequence: number): SessionRow[];
  listT3(): { sources: T3SourceRow[]; threads: T3ThreadRow[] };
  nextSequence(): number;
  observeMachineClock(
    machineId: string,
    sampleMs: number,
    nowMs: number,
    sentMs: number,
    postOrder?: PostOrder,
  ): ClockObservation;
  prune(eventCutoff: string, endedCutoff: string): PruneCounts;
  putMachine(machine: MachineRow, order?: PostOrder | null): void;
  putMessage(message: DialogueMessage): void;
  putPulls(machineId: string, pulls: PullRequestRow[]): boolean;
  putQueueData(machineId: string, payload: QueueIngestPayload): QueuePutResult;
  putSession(session: SessionRow): void;
  putT3Data(
    machineId: string,
    source: T3SourceRow,
    threads: T3ThreadRow[],
    rawTimesByThread?: Record<string, T3RawTimes>,
    postOrder?: PostOrder,
  ): T3PutResult;
  queueStats(hours: number, nowIso: string): QueueStats;
  sequence(): number;
  setMachinePresence(machineId: string, online: boolean): void;
}

function isTerminal(status: DialogueStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

type StoredMachineRow = MachineRow & { _order?: PostOrder };

function parseMachineRow(raw: string): MachineRow {
  const { _order: _, ...machine } = JSON.parse(raw) as StoredMachineRow;
  return machine;
}

function parseSessionRow(raw: string): SessionRow {
  return hydrateSessionRow(JSON.parse(raw) as Partial<SessionRow>);
}

// A no_requeue session message clears session_id in the stored row and keeps it in
// t3_session_id so an older Worker (5eb92c6) rolled back onto this DB never reclaims and resends it.
interface StoredDialogueMessage extends DialogueMessage {
  t3_session_id?: string | null;
}

function serializeMessageRow(message: DialogueMessage): {
  rowJson: string;
  sessionId: string | null;
} {
  if (message.no_requeue && message.session_id !== null) {
    const stored: StoredDialogueMessage = {
      ...message,
      session_id: null,
      t3_session_id: message.session_id,
    };
    return { rowJson: JSON.stringify(stored), sessionId: null };
  }
  return { rowJson: JSON.stringify(message), sessionId: message.session_id };
}

function deserializeMessageRow(rawJson: string): DialogueMessage {
  const { t3_session_id: storedSessionId, ...message } = JSON.parse(
    rawJson,
  ) as StoredDialogueMessage;
  if (message.session_id === null && typeof storedSessionId === "string") {
    message.session_id = storedSessionId;
  }
  return message;
}

interface StoredT3ThreadRow extends T3ThreadRow {
  _raw_times?: T3RawTimes;
}

function serializeT3ThreadRow(thread: T3ThreadRow, rawTimes?: T3RawTimes): string {
  if (!rawTimes) return JSON.stringify(thread);
  const stored: StoredT3ThreadRow = { ...thread, _raw_times: rawTimes };
  return JSON.stringify(stored);
}

function unpackT3ThreadRow(rawJson: string): { rawTimes?: T3RawTimes; thread: T3ThreadRow } {
  const { _raw_times: rawTimes, ...thread } = JSON.parse(rawJson) as StoredT3ThreadRow;
  return rawTimes ? { rawTimes, thread } : { thread };
}

function deserializeT3ThreadRow(rawJson: string): T3ThreadRow {
  return unpackT3ThreadRow(rawJson).thread;
}

interface StoredT3SourceRow extends T3SourceRow {
  _seq?: number;
  _stream?: string;
}

function serializeT3SourceRow(source: T3SourceRow, postOrder?: PostOrder): string {
  const stored: StoredT3SourceRow = {
    ...source,
    ...(postOrder ? { _seq: postOrder.seq, _stream: postOrder.stream } : {}),
  };
  return JSON.stringify(stored);
}

function unpackT3SourceRow(rawJson: string): {
  postOrder?: PostOrder;
  source: T3SourceRow;
} {
  const { _seq: seq, _stream: stream, ...source } = JSON.parse(rawJson) as StoredT3SourceRow;
  const postOrder =
    typeof stream === "string" && typeof seq === "number" ? { seq, stream } : undefined;
  return {
    ...(postOrder ? { postOrder } : {}),
    source,
  };
}

interface StoredQueueSourceRow extends QueueSourceRow {
  _seq?: number;
  _stream?: string;
}

function serializeQueueSourceRow(source: QueueSourceRow, postOrder?: PostOrder): string {
  const stored: StoredQueueSourceRow = {
    ...source,
    ...(postOrder ? { _seq: postOrder.seq, _stream: postOrder.stream } : {}),
  };
  return JSON.stringify(stored);
}

function unpackQueueSourceRow(rawJson: string): {
  postOrder?: PostOrder;
  source: QueueSourceRow;
} {
  const { _seq: seq, _stream: stream, ...source } = JSON.parse(rawJson) as StoredQueueSourceRow;
  const postOrder =
    typeof stream === "string" && typeof seq === "number" ? { seq, stream } : undefined;
  return {
    ...(postOrder ? { postOrder } : {}),
    source,
  };
}

export const CLOCK_WINDOW_MS = 10 * 60 * 1000;
const CLOCK_HALF_WINDOW_MS = CLOCK_WINDOW_MS / 2;
const CLOCK_WRITE_THRESHOLD_MS = 500;

interface MachineClockState {
  clock_epoch?: number;
  cur_min_ms: number;
  cur_start_ms: number;
  last_sent_ms?: number | null;
  last_seq?: number | null;
  last_stream?: string | null;
  persisted_at_ms: number;
  prev_min_ms: number | null;
  prev_start_ms: number | null;
  stepped?: ClockStep;
}

// The last time the clock was set back: the reports around it in one stream, and the offset before.
interface ClockStep {
  first_seq: number;
  last_seq: number;
  last_sent_ms: number;
  offset_ms: number;
  stream: string;
}

// Whether a report that arrives late was sent before the clock was set back. Before the step, send
// times only grow from the last one known. After it, they lie below that.
function sentBeforeStep(step: ClockStep | undefined, order: PostOrder, sentMs: number): boolean {
  if (step?.stream !== order.stream || order.seq >= step.first_seq) return false;
  return order.seq <= step.last_seq || sentMs >= step.last_sent_ms - CLOCK_STEP_BACK_TOLERANCE_MS;
}

function effectiveClockOffset(state: MachineClockState, nowMs: number): number {
  if (
    state.prev_min_ms !== null &&
    state.prev_start_ms !== null &&
    nowMs - state.prev_start_ms < CLOCK_WINDOW_MS
  ) {
    return Math.min(state.cur_min_ms, state.prev_min_ms);
  }
  return state.cur_min_ms;
}

function stepMachineClock(
  prev: MachineClockState | null,
  sampleMs: number,
  nowMs: number,
  sentMs: number,
  postOrder?: PostOrder,
): { next: MachineClockState; observation: ClockObservation; shouldWrite: boolean } {
  const step = nextMachineClock(prev, sampleMs, nowMs, sentMs, postOrder);
  if (step.next.stepped) step.observation.earlierOffsetMs = step.next.stepped.offset_ms;
  return step;
}

function nextMachineClock(
  prev: MachineClockState | null,
  sampleMs: number,
  nowMs: number,
  sentMs: number,
  postOrder?: PostOrder,
): { next: MachineClockState; observation: ClockObservation; shouldWrite: boolean } {
  const hasSequence = postOrder !== undefined;
  if (!prev) {
    const next: MachineClockState = {
      cur_min_ms: sampleMs,
      cur_start_ms: nowMs,
      persisted_at_ms: nowMs,
      prev_min_ms: null,
      prev_start_ms: null,
      ...(postOrder
        ? { last_sent_ms: sentMs, last_seq: postOrder.seq, last_stream: postOrder.stream }
        : {}),
    };
    return {
      next,
      observation: {
        clockEpoch: 0,
        hasSequence,
        offsetMs: sampleMs,
      },
      shouldWrite: true,
    };
  }
  const prevEpoch = prev.clock_epoch ?? 0;
  if (postOrder && prev.last_stream === postOrder.stream && prev.last_seq != null) {
    if (postOrder.seq <= prev.last_seq) {
      const before = sentBeforeStep(prev.stepped, postOrder, sentMs) ? prev.stepped : undefined;
      return {
        next: prev,
        observation: {
          clockEpoch: before ? prevEpoch - 1 : prevEpoch,
          hasSequence: true,
          offsetMs: before ? before.offset_ms : effectiveClockOffset(prev, nowMs),
        },
        shouldWrite: false,
      };
    }
    if (prev.last_sent_ms != null && sentMs < prev.last_sent_ms - CLOCK_STEP_BACK_TOLERANCE_MS) {
      const nextEpoch = prevEpoch + 1;
      const next: MachineClockState = {
        clock_epoch: nextEpoch,
        cur_min_ms: sampleMs,
        cur_start_ms: nowMs,
        last_sent_ms: sentMs,
        last_seq: postOrder.seq,
        last_stream: postOrder.stream,
        persisted_at_ms: nowMs,
        prev_min_ms: null,
        prev_start_ms: null,
        stepped: {
          first_seq: postOrder.seq,
          last_seq: prev.last_seq,
          last_sent_ms: prev.last_sent_ms,
          offset_ms: effectiveClockOffset(prev, nowMs),
          stream: postOrder.stream,
        },
      };
      return {
        next,
        observation: {
          clockEpoch: nextEpoch,
          hasSequence: true,
          offsetMs: sampleMs,
        },
        shouldWrite: true,
      };
    }
  }

  const streamChanged = Boolean(postOrder && prev.last_stream !== postOrder.stream);
  const seqMeta = postOrder
    ? { last_sent_ms: sentMs, last_seq: postOrder.seq, last_stream: postOrder.stream }
    : {
        ...(prev.last_sent_ms !== undefined ? { last_sent_ms: prev.last_sent_ms } : {}),
        ...(prev.last_seq !== undefined ? { last_seq: prev.last_seq } : {}),
        ...(prev.last_stream !== undefined ? { last_stream: prev.last_stream } : {}),
      };
  const epochMeta =
    prevEpoch > 0
      ? { clock_epoch: prevEpoch, ...(prev.stepped ? { stepped: prev.stepped } : {}) }
      : {};

  if (nowMs < prev.cur_start_ms) {
    const improved = prev.cur_min_ms - sampleMs >= CLOCK_WRITE_THRESHOLD_MS;
    const shouldWrite = improved || streamChanged;
    const next: MachineClockState = {
      ...prev,
      ...epochMeta,
      ...seqMeta,
      cur_min_ms: improved ? sampleMs : prev.cur_min_ms,
      persisted_at_ms: shouldWrite ? nowMs : prev.persisted_at_ms,
    };
    return {
      next,
      observation: {
        clockEpoch: prevEpoch,
        hasSequence,
        offsetMs: effectiveClockOffset(next, nowMs),
      },
      shouldWrite,
    };
  }
  if (nowMs - prev.cur_start_ms >= CLOCK_WINDOW_MS) {
    const next: MachineClockState = {
      ...epochMeta,
      ...seqMeta,
      cur_min_ms: sampleMs,
      cur_start_ms: nowMs,
      persisted_at_ms: nowMs,
      prev_min_ms: null,
      prev_start_ms: null,
    };
    return {
      next,
      observation: {
        clockEpoch: prevEpoch,
        hasSequence,
        offsetMs: sampleMs,
      },
      shouldWrite: true,
    };
  }
  if (nowMs - prev.cur_start_ms >= CLOCK_HALF_WINDOW_MS) {
    const rotated: MachineClockState = {
      ...epochMeta,
      ...seqMeta,
      cur_min_ms: sampleMs,
      cur_start_ms: nowMs,
      persisted_at_ms: nowMs,
      prev_min_ms: prev.cur_min_ms,
      prev_start_ms: prev.cur_start_ms,
    };
    return {
      next: rotated,
      observation: {
        clockEpoch: prevEpoch,
        hasSequence,
        offsetMs: effectiveClockOffset(rotated, nowMs),
      },
      shouldWrite: true,
    };
  }
  if (prev.cur_min_ms - sampleMs >= CLOCK_WRITE_THRESHOLD_MS) {
    const next: MachineClockState = {
      ...prev,
      ...epochMeta,
      ...seqMeta,
      cur_min_ms: sampleMs,
      persisted_at_ms: nowMs,
    };
    return {
      next,
      observation: {
        clockEpoch: prevEpoch,
        hasSequence,
        offsetMs: effectiveClockOffset(next, nowMs),
      },
      shouldWrite: true,
    };
  }
  const next: MachineClockState = {
    ...prev,
    ...epochMeta,
    ...seqMeta,
    persisted_at_ms: streamChanged ? nowMs : prev.persisted_at_ms,
  };
  return {
    next,
    observation: {
      clockEpoch: prevEpoch,
      hasSequence,
      offsetMs: effectiveClockOffset(next, nowMs),
    },
    shouldWrite: streamChanged,
  };
}

function isOlderSnapshot(
  prevOrder: PostOrder | undefined,
  prevObservedAt: string,
  nextOrder: PostOrder | undefined,
  nextObservedAt: string,
): boolean {
  if (prevOrder && nextOrder && prevOrder.stream === nextOrder.stream) {
    return nextOrder.seq <= prevOrder.seq;
  }
  return Date.parse(nextObservedAt) < Date.parse(prevObservedAt);
}

function isNewerObservation(
  prevOrder: PostOrder | undefined,
  prevObservedAt: string,
  nextOrder: PostOrder | undefined,
  nextObservedAt: string,
): boolean {
  if (prevOrder && nextOrder && prevOrder.stream === nextOrder.stream) {
    return nextOrder.seq > prevOrder.seq && nextObservedAt !== prevObservedAt;
  }
  return Date.parse(nextObservedAt) > Date.parse(prevObservedAt);
}

function computeWaitMs(job: {
  enqueued_at: string;
  outcome: string;
  started_at: string | null;
}): number | null {
  if (job.outcome !== "started" || job.started_at === null) return null;
  const startMs = Date.parse(job.started_at);
  const enqMs = Date.parse(job.enqueued_at);
  if (!Number.isFinite(startMs) || !Number.isFinite(enqMs)) return null;
  return Math.max(0, startMs - enqMs);
}

function maxIsoTimestamp(a: string | null, b: string): string {
  if (!a) return b;
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (!Number.isFinite(aMs)) return b;
  if (!Number.isFinite(bMs)) return a;
  return bMs > aMs ? b : a;
}

const HOUR_MS = 3_600_000;
const QUEUE_STATS_CACHE_TTL_MS = 10_000;
const QUEUE_STATS_CACHE_MIN_ROWS = 1_000;

type HourRange = [number, number];

function mergeHourRanges(existing: HourRange[], added: HourRange): HourRange[] {
  const all = [...existing, added].sort((a, b) => a[0] - b[0]);
  const merged: HourRange[] = [];
  for (const [start, end] of all) {
    const last = merged[merged.length - 1];
    if (!last || start > last[1]) {
      merged.push([start, end]);
    } else if (end > last[1]) {
      last[1] = end;
    }
  }
  return merged;
}

function sumHourRanges(ranges: HourRange[]): number {
  let total = 0;
  for (const [start, end] of ranges) total += Math.max(0, end - start);
  return Math.min(HOUR_MS, total);
}

function splitIntervalByHour(
  fromMs: number,
  toMs: number,
): Array<{ hourStartIso: string; range: HourRange }> {
  if (toMs <= fromMs) return [];
  const out: Array<{ hourStartIso: string; range: HourRange }> = [];
  let cursor = Math.floor(fromMs / HOUR_MS) * HOUR_MS;
  while (cursor < toMs) {
    const segStart = Math.max(fromMs, cursor) - cursor;
    const segEnd = Math.min(toMs, cursor + HOUR_MS) - cursor;
    if (segEnd > segStart) {
      out.push({ hourStartIso: new Date(cursor).toISOString(), range: [segStart, segEnd] });
    }
    cursor += HOUR_MS;
  }
  return out;
}

function mergeQueueJobRecord(existing: QueueJobRow | null, incoming: QueueJobRow): QueueJobRow {
  if (!existing) return clone(incoming);
  const preferIncomingEnqueue =
    existing.enqueued_basis === "first_seen" && incoming.enqueued_basis !== "first_seen";
  const incomingWorseBasis =
    existing.enqueued_basis !== "first_seen" && incoming.enqueued_basis === "first_seen";
  // Update enqueued_at and started_at only together from the same report so differing POST
  // delays never mix timestamps from two reports and distort wait duration.
  let enqueuedAt = existing.enqueued_at;
  let enqueuedBasis = existing.enqueued_basis;
  let startedAt = existing.started_at;
  if (existing.started_at === null) {
    if (incoming.started_at !== null) {
      enqueuedAt = incoming.enqueued_at;
      enqueuedBasis = incoming.enqueued_basis;
      startedAt = incoming.started_at;
    } else if (preferIncomingEnqueue) {
      enqueuedAt = incoming.enqueued_at;
      enqueuedBasis = incoming.enqueued_basis;
    }
  } else if (incoming.started_at !== null) {
    const takeIncoming =
      preferIncomingEnqueue ||
      (!incomingWorseBasis && Date.parse(incoming.started_at) < Date.parse(existing.started_at));
    if (takeIncoming) {
      enqueuedAt = incoming.enqueued_at;
      enqueuedBasis = incoming.enqueued_basis;
      startedAt = incoming.started_at;
    }
  }
  if (startedAt !== null && Date.parse(startedAt) < Date.parse(enqueuedAt)) {
    startedAt = enqueuedAt;
  }
  const outcome =
    existing.outcome === "started" || incoming.outcome === "started" || startedAt !== null
      ? "started"
      : "left";
  let endedAt = existing.ended_at ?? incoming.ended_at;
  if (endedAt !== null) {
    const floor = startedAt ?? enqueuedAt;
    if (Date.parse(endedAt) < Date.parse(floor)) endedAt = floor;
  }
  return {
    ...existing,
    ended_at: endedAt,
    enqueued_at: enqueuedAt,
    enqueued_basis: enqueuedBasis,
    kind: incoming.kind,
    label: incoming.label,
    lane: incoming.lane,
    outcome,
    priority: existing.priority || incoming.priority,
    slots: incoming.slots,
    started_at: startedAt,
    worktree: incoming.worktree ?? existing.worktree,
  };
}

function queueSourceKey(machineId: string, sourceId: string): string {
  return `${machineId}\0${sourceId}`;
}

function queueJobKey(machineId: string, sourceId: string, jobId: string): string {
  return `${machineId}\0${sourceId}\0${jobId}`;
}

function queueCoverageKey(machineId: string, sourceId: string, hourStart: string): string {
  return `${machineId}\0${sourceId}\0${hourStart}`;
}

function computeQueueCoverage(
  sources: QueueSourceRow[],
  buckets: Array<{
    hour_start: string;
    machine_id: string;
    ranges: HourRange[];
    source_id: string;
  }>,
  fromMs: number,
  toMs: number,
): QueueCoverage[] {
  const covMap = new Map<
    string,
    { firstMs: number | null; machine_id: string; observed_ms: number; source_id: string }
  >();
  for (const src of sources) {
    const key = queueSourceKey(src.machine_id, src.source_id);
    if (!covMap.has(key)) {
      covMap.set(key, {
        firstMs: null,
        machine_id: src.machine_id,
        observed_ms: 0,
        source_id: src.source_id,
      });
    }
  }
  const windowDuration = Math.max(0, toMs - fromMs);
  for (const bucket of buckets) {
    const bucketStart = Date.parse(bucket.hour_start);
    const key = queueSourceKey(bucket.machine_id, bucket.source_id);
    let cov = covMap.get(key);
    if (!cov) {
      cov = {
        firstMs: null,
        machine_id: bucket.machine_id,
        observed_ms: 0,
        source_id: bucket.source_id,
      };
      covMap.set(key, cov);
    }
    for (const [segStart, segEnd] of bucket.ranges) {
      const absStart = bucketStart + segStart;
      const absEnd = bucketStart + segEnd;
      if (cov.firstMs === null || absStart < cov.firstMs) cov.firstMs = absStart;
      const clippedStart = Math.max(absStart, fromMs);
      const clippedEnd = Math.min(absEnd, toMs);
      if (clippedEnd > clippedStart) {
        cov.observed_ms += clippedEnd - clippedStart;
      }
    }
  }
  return [...covMap.values()]
    .map((cov) => ({
      first_observed_at: cov.firstMs !== null ? new Date(cov.firstMs).toISOString() : null,
      machine_id: cov.machine_id,
      observed_ms: Math.min(windowDuration, cov.observed_ms),
      source_id: cov.source_id,
    }))
    .sort(
      (a, b) => a.machine_id.localeCompare(b.machine_id) || a.source_id.localeCompare(b.source_id),
    );
}

function computeQueueStats(
  sources: QueueSourceRow[],
  jobs: QueueJobRow[],
  buckets: Array<{
    hour_start: string;
    machine_id: string;
    ranges: HourRange[];
    source_id: string;
  }>,
  hours: number,
  nowIso: string,
  truncatedBefore: string | null,
): QueueStats {
  const toMs = Date.parse(nowIso);
  const fromMs = toMs - hours * HOUR_MS;
  const from = new Date(fromMs).toISOString();

  interface LaneAcc {
    lane: string;
    left: number;
    machine_id: string;
    max_wait_ms: number | null;
    samples: number;
    source_id: string;
    total_wait_ms: number;
    waited: number;
  }
  const laneMap = new Map<string, LaneAcc>();
  const getAcc = (machineId: string, sourceId: string, lane: string): LaneAcc => {
    const key = `${machineId}\0${sourceId}\0${lane}`;
    let acc = laneMap.get(key);
    if (!acc) {
      acc = {
        lane,
        left: 0,
        machine_id: machineId,
        max_wait_ms: null,
        samples: 0,
        source_id: sourceId,
        total_wait_ms: 0,
        waited: 0,
      };
      laneMap.set(key, acc);
    }
    return acc;
  };
  for (const job of jobs) {
    if (job.outcome === "started" && job.started_at !== null) {
      const startMs = Date.parse(job.started_at);
      if (startMs < fromMs || startMs > toMs) continue;
      const waitMs = Math.max(0, startMs - Date.parse(job.enqueued_at));
      const acc = getAcc(job.machine_id, job.source_id, job.lane);
      acc.samples += 1;
      acc.total_wait_ms += waitMs;
      if (waitMs >= 1_000) acc.waited += 1;
      acc.max_wait_ms = acc.max_wait_ms === null ? waitMs : Math.max(acc.max_wait_ms, waitMs);
    } else if (job.outcome === "left") {
      const enqMs = Date.parse(job.enqueued_at);
      if (enqMs < fromMs || enqMs > toMs) continue;
      const acc = getAcc(job.machine_id, job.source_id, job.lane);
      acc.left += 1;
    }
  }

  const lanes: QueueWaitStats[] = [...laneMap.values()]
    .map((acc) => ({
      avg_wait_ms: acc.samples > 0 ? Math.round(acc.total_wait_ms / acc.samples) : null,
      lane: acc.lane,
      left: acc.left,
      machine_id: acc.machine_id,
      max_wait_ms: acc.max_wait_ms,
      samples: acc.samples,
      source_id: acc.source_id,
      total_wait_ms: acc.total_wait_ms,
      waited: acc.waited,
    }))
    .sort(
      (a, b) =>
        a.machine_id.localeCompare(b.machine_id) ||
        a.source_id.localeCompare(b.source_id) ||
        a.lane.localeCompare(b.lane),
    );

  const coverage = computeQueueCoverage(sources, buckets, fromMs, toMs);
  const result: QueueStats = { coverage, from, lanes, to: nowIso };
  if (truncatedBefore !== null && truncatedBefore >= from) {
    result.truncated_before = truncatedBefore;
  }
  return result;
}

function pullSemantic(row: PullRequestRow): string {
  return JSON.stringify({ ...row, checked_at: "" });
}

function pullKey(machineId: string, repo: string, number: number): string {
  return `${machineId}\0${repo}\0${number}`;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export class MemoryBoardBackend implements BoardBackend {
  readonly metrics: StoreMetrics = {
    broadcasts: 0,
    droppedClockSkew: 0,
    droppedExpired: 0,
    droppedForeignMachine: 0,
    eventWrites: 0,
    heartbeatWrites: 0,
    ingestRequests: 0,
    sessionWrites: 0,
    sqlRowsRead: 0,
    sqlRowsWritten: 0,
  };
  private readonly audit: AuditEntry[] = [];
  private currentSequence = 0;
  private readonly events: StoredEvent[] = [];
  private readonly machineClocks = new Map<string, MachineClockState>();
  private readonly machinePresence = new Map<string, boolean>();
  private readonly heartbeatOrders = new Map<string, PostOrder | null>();
  private readonly machines = new Map<string, MachineRow>();
  private readonly messages = new Map<string, DialogueMessage>();
  private nextAuditId = 1;
  private readonly pulls = new Map<string, PullRequestRow>();
  private readonly queueCoverage = new Map<
    string,
    { hour_start: string; machine_id: string; ranges: HourRange[]; source_id: string }
  >();
  private readonly queueJobs = new Map<string, QueueJobRow>();
  private queueJobsTruncatedBefore: string | null = null;
  private readonly queueSourceMeta = new Map<string, PostOrder>();
  private readonly queueSources = new Map<string, QueueSourceRow>();
  private readonly runs = new Map<string, RunRow>();
  private readonly sessions = new Map<string, SessionRow>();
  private readonly t3RawTimes = new Map<string, T3RawTimes>();
  private readonly t3SourceMeta = new Map<string, PostOrder>();
  private readonly t3Sources = new Map<string, T3SourceRow>();
  private readonly t3Threads = new Map<string, T3ThreadRow>();

  observeMachineClock(
    machineId: string,
    sampleMs: number,
    nowMs: number,
    sentMs: number,
    postOrder?: PostOrder,
  ): ClockObservation {
    const prev = this.machineClocks.get(machineId) ?? null;
    const { next, observation } = stepMachineClock(prev, sampleMs, nowMs, sentMs, postOrder);
    this.machineClocks.set(machineId, next);
    return observation;
  }

  addAudit(entry: Omit<AuditEntry, "audit_id">): void {
    this.audit.push({ ...entry, audit_id: this.nextAuditId });
    this.nextAuditId += 1;
  }

  addEvent(event: StoredEvent): void {
    this.events.push(clone(event));
    this.metrics.eventWrites += 1;
  }

  addMessage(message: DialogueMessage): void {
    if (this.messages.has(message.message_id)) throw new Error("message already exists");
    this.messages.set(message.message_id, clone(message));
  }

  addRun(run: RunRow): boolean {
    if (this.runs.has(run.run_id)) return false;
    this.runs.set(run.run_id, clone(run));
    return true;
  }

  countRuns(): number {
    return this.runs.size;
  }

  deleteOldestRuns(keep: number, sessionId?: string): number {
    const matching = [...this.runs.values()]
      .filter((run) => !sessionId || run.session_id === sessionId)
      .sort((a, b) => {
        const cmp = b.ended_at.localeCompare(a.ended_at);
        return cmp !== 0 ? cmp : b.run_id.localeCompare(a.run_id);
      });
    if (matching.length <= keep) return 0;
    const victims = matching.slice(keep);
    for (const run of victims) this.runs.delete(run.run_id);
    return victims.length;
  }

  listPulls(): PullRequestRow[] {
    return clone([...this.pulls.values()].sort((a, b) => b.checked_at.localeCompare(a.checked_at)));
  }

  putPulls(machineId: string, pulls: PullRequestRow[]): boolean {
    let changed = false;
    for (const pull of pulls) {
      const row: PullRequestRow = { ...clone(pull), machine_id: machineId };
      const key = pullKey(machineId, row.repo, row.number);
      const prev = this.pulls.get(key);
      if (!prev || pullSemantic(prev) !== pullSemantic(row)) changed = true;
      this.pulls.set(key, row);
    }
    if (this.pulls.size > PERF.pullsGlobalCap) {
      const sorted = [...this.pulls.entries()].sort((a, b) =>
        a[1].checked_at.localeCompare(b[1].checked_at),
      );
      const excess = this.pulls.size - PERF.pullsGlobalCap;
      for (const [key] of sorted.slice(0, excess)) {
        this.pulls.delete(key);
      }
    }
    return changed;
  }

  listQueueJobs(options: ListQueueJobsOptions): QueueJobRow[] {
    return clone(
      [...this.queueJobs.values()]
        .filter((job) => {
          if (options.machineId && job.machine_id !== options.machineId) return false;
          if (options.sourceId && job.source_id !== options.sourceId) return false;
          return true;
        })
        .sort((a, b) => {
          const aSort = a.started_at ?? a.enqueued_at;
          const bSort = b.started_at ?? b.enqueued_at;
          const cmp = bSort.localeCompare(aSort);
          return cmp !== 0 ? cmp : b.job_id.localeCompare(a.job_id);
        })
        .slice(0, options.limit),
    );
  }

  listQueueSources(): QueueSourceRow[] {
    return clone(
      [...this.queueSources.values()].sort(
        (a, b) =>
          a.machine_id.localeCompare(b.machine_id) || a.source_id.localeCompare(b.source_id),
      ),
    );
  }

  putQueueData(machineId: string, payload: QueueIngestPayload): QueuePutResult {
    const changedSources: QueueSourceRow[] = [];
    const observedSources: QueueObservedNotice[] = [];
    for (const snap of payload.snapshots) {
      const row: QueueSourceRow = { ...clone(snap), machine_id: machineId };
      const key = queueSourceKey(machineId, row.source_id);
      const prev = this.queueSources.get(key);
      const prevOrder = this.queueSourceMeta.get(key);
      if (
        prev &&
        isOlderSnapshot(prevOrder, prev.observed_at, payload.postOrder, row.observed_at)
      ) {
        continue;
      }
      if (!prev || queueSnapshotSemantic(prev) !== queueSnapshotSemantic(row)) {
        changedSources.push(clone(row));
        this.queueSources.set(key, row);
        if (payload.postOrder) this.queueSourceMeta.set(key, payload.postOrder);
        else this.queueSourceMeta.delete(key);
      } else if (
        isNewerObservation(prevOrder, prev.observed_at, payload.postOrder, row.observed_at)
      ) {
        observedSources.push({
          machine_id: machineId,
          observed_at: row.observed_at,
          source_id: row.source_id,
        });
        this.queueSources.set(key, row);
        if (payload.postOrder) this.queueSourceMeta.set(key, payload.postOrder);
        else this.queueSourceMeta.delete(key);
      }
    }
    if (this.queueSources.size > PERF.queueSourcesGlobalCap) {
      const oldest = [...this.queueSources.entries()]
        .sort((a, b) => a[1].observed_at.localeCompare(b[1].observed_at))
        .slice(0, this.queueSources.size - PERF.queueSourcesGlobalCap);
      for (const [key] of oldest) {
        this.queueSources.delete(key);
        this.queueSourceMeta.delete(key);
      }
    }

    for (const rec of payload.records) {
      const incoming: QueueJobRow = { ...clone(rec), machine_id: machineId };
      const key = queueJobKey(incoming.machine_id, incoming.source_id, incoming.job_id);
      const merged = mergeQueueJobRecord(this.queueJobs.get(key) ?? null, incoming);
      this.queueJobs.set(key, merged);
    }
    if (this.queueJobs.size > PERF.queueJobsGlobalCap) {
      const oldest = [...this.queueJobs.values()]
        .sort((a, b) => {
          const cmp = (a.started_at ?? a.enqueued_at).localeCompare(b.started_at ?? b.enqueued_at);
          if (cmp !== 0) return cmp;
          return queueJobKey(a.machine_id, a.source_id, a.job_id).localeCompare(
            queueJobKey(b.machine_id, b.source_id, b.job_id),
          );
        })
        .slice(0, this.queueJobs.size - PERF.queueJobsGlobalCap);
      for (const victim of oldest) {
        const sortAt = victim.started_at ?? victim.enqueued_at;
        this.queueJobsTruncatedBefore = maxIsoTimestamp(this.queueJobsTruncatedBefore, sortAt);
        this.queueJobs.delete(queueJobKey(victim.machine_id, victim.source_id, victim.job_id));
      }
    }

    for (const interval of payload.intervals) {
      const pieces = splitIntervalByHour(Date.parse(interval.from), Date.parse(interval.to));
      for (const { hourStartIso, range } of pieces) {
        const key = queueCoverageKey(machineId, interval.source_id, hourStartIso);
        const existing = this.queueCoverage.get(key);
        const ranges = mergeHourRanges(existing?.ranges ?? [], range);
        this.queueCoverage.set(key, {
          hour_start: hourStartIso,
          machine_id: machineId,
          ranges,
          source_id: interval.source_id,
        });
      }
    }
    return { changed: changedSources, observed: observedSources };
  }

  queueStats(hours: number, nowIso: string): QueueStats {
    return computeQueueStats(
      [...this.queueSources.values()],
      [...this.queueJobs.values()],
      [...this.queueCoverage.values()],
      hours,
      nowIso,
      this.queueJobsTruncatedBefore,
    );
  }

  listRuns(options: ListRunsOptions): ListRunsResult {
    const matching = [...this.runs.values()]
      .filter((run) => {
        if (options.sessionId && run.session_id !== options.sessionId) return false;
        if (options.since && run.ended_at < options.since) return false;
        return true;
      })
      .sort((a, b) => {
        const cmp = b.ended_at.localeCompare(a.ended_at);
        return cmp !== 0 ? cmp : b.run_id.localeCompare(a.run_id);
      });
    const truncated = matching.length > options.limit;
    return {
      runs: clone(matching.slice(0, options.limit)),
      truncated,
    };
  }

  countMessages(threadId: string): number {
    return this.threadMessages(threadId).length;
  }

  deleteMessages(messageIds: string[]): void {
    const ids = new Set(messageIds);
    for (const id of ids) this.messages.delete(id);
    const kept = this.audit.filter((entry) => !ids.has(entry.message_id));
    this.audit.splice(0, this.audit.length, ...kept);
  }

  getMessage(messageId: string): DialogueMessage | null {
    const row = this.messages.get(messageId);
    return row ? clone(row) : null;
  }

  listAudit(messageId: string): AuditEntry[] {
    return clone(this.audit.filter((entry) => entry.message_id === messageId));
  }

  listMessages(threadId: string, limit: number): DialogueMessage[] {
    return clone(this.threadMessages(threadId).slice(-limit));
  }

  listMessagesByStatus(machineId: string | null, statuses: DialogueStatus[]): DialogueMessage[] {
    return clone(
      this.ordered().filter((row) => row.machine_id === machineId && statuses.includes(row.status)),
    );
  }

  listMessagesByStatuses(statuses: DialogueStatus[]): DialogueMessage[] {
    return clone(this.ordered().filter((row) => statuses.includes(row.status)));
  }

  listMessagesByThreadPrefix(prefix: string, limit: number): DialogueMessage[] {
    return clone(
      this.ordered()
        .filter((row) => row.thread_id.startsWith(prefix))
        .slice(-limit),
    );
  }

  listT3(): { sources: T3SourceRow[]; threads: T3ThreadRow[] } {
    const sources = [...this.t3Sources.values()].sort((a, b) =>
      a.machine_id.localeCompare(b.machine_id),
    );
    const threads = [...this.t3Threads.values()].sort((a, b) =>
      b.updated_at.localeCompare(a.updated_at),
    );
    return clone({ sources, threads });
  }

  putT3Data(
    machineId: string,
    source: T3SourceRow,
    threads: T3ThreadRow[],
    rawTimesByThread?: Record<string, T3RawTimes>,
    postOrder?: PostOrder,
  ): T3PutResult {
    const prevSource = this.t3Sources.get(machineId);
    const prevOrder = this.t3SourceMeta.get(machineId);
    const nextSource: T3SourceRow = { ...clone(source), machine_id: machineId };
    if (
      prevSource &&
      isOlderSnapshot(prevOrder, prevSource.observed_at, postOrder, nextSource.observed_at)
    ) {
      return { changed: false, observed: null };
    }
    const prevThreads = [...this.t3Threads.values()].filter((t) => t.machine_id === machineId);
    const prevRawMap: Record<string, T3RawTimes> = {};
    for (const t of prevThreads) {
      const rt = this.t3RawTimes.get(`${machineId}\0${t.thread_id}`);
      if (rt) prevRawMap[t.thread_id] = rt;
    }
    const nextThreads = threads
      .slice(0, PERF.t3MaxThreadsPerMachine)
      .map((t) => ({ ...clone(t), machine_id: machineId }));
    const changed =
      !prevSource ||
      t3Semantic(prevSource, prevThreads, prevRawMap) !==
        t3Semantic(nextSource, nextThreads, rawTimesByThread);
    if (!changed) {
      if (
        prevSource &&
        !isNewerObservation(prevOrder, prevSource.observed_at, postOrder, nextSource.observed_at)
      ) {
        return { changed: false, observed: null };
      }
      this.t3Sources.set(machineId, nextSource);
      if (postOrder) this.t3SourceMeta.set(machineId, postOrder);
      else this.t3SourceMeta.delete(machineId);
      return {
        changed: false,
        observed: { machine_id: machineId, observed_at: nextSource.observed_at },
      };
    }
    this.t3Sources.set(machineId, nextSource);
    if (postOrder) this.t3SourceMeta.set(machineId, postOrder);
    else this.t3SourceMeta.delete(machineId);
    const nextKeys = new Set<string>();
    for (const thread of nextThreads) {
      const key = `${machineId}\0${thread.thread_id}`;
      nextKeys.add(key);
      this.t3Threads.set(key, thread);
      const rt = rawTimesByThread?.[thread.thread_id];
      if (rt) this.t3RawTimes.set(key, { ...rt });
      else this.t3RawTimes.delete(key);
    }
    for (const key of [...this.t3Threads.keys()]) {
      if (key.startsWith(`${machineId}\0`) && !nextKeys.has(key)) {
        this.t3Threads.delete(key);
        this.t3RawTimes.delete(key);
      }
    }
    if (this.t3Sources.size > PERF.t3SourcesGlobalCap) {
      const oldest = [...this.t3Sources.entries()]
        .sort((a, b) => a[1].observed_at.localeCompare(b[1].observed_at))
        .slice(0, this.t3Sources.size - PERF.t3SourcesGlobalCap);
      for (const [evictedMachine] of oldest) {
        this.t3Sources.delete(evictedMachine);
        this.t3SourceMeta.delete(evictedMachine);
        for (const key of [...this.t3Threads.keys()]) {
          if (key.startsWith(`${evictedMachine}\0`)) {
            this.t3Threads.delete(key);
            this.t3RawTimes.delete(key);
          }
        }
      }
    }
    return { changed: true, observed: null };
  }

  putMessage(message: DialogueMessage): void {
    this.messages.set(message.message_id, clone(message));
  }

  // Array.sort is stable, so equal timestamps keep insertion order like the SQL rowid tie break.
  private ordered(): DialogueMessage[] {
    return [...this.messages.values()].sort((a, b) => a.created_at.localeCompare(b.created_at));
  }

  private threadMessages(threadId: string): DialogueMessage[] {
    return this.ordered().filter((row) => row.thread_id === threadId);
  }

  countEvents(): number {
    return this.events.length;
  }

  countSessions(): number {
    return this.sessions.size;
  }

  deleteOldestEvents(keep: number, sessionId?: string): number {
    const matching = this.events
      .map((event, index) => ({ event, index }))
      .filter(({ event }) => !sessionId || event.envelope.session_id === sessionId)
      .sort((a, b) => b.index - a.index);
    const remove = new Set(matching.slice(keep).map(({ index }) => index));
    const before = this.events.length;
    const kept = this.events.filter((_, index) => !remove.has(index));
    this.events.splice(0, this.events.length, ...kept);
    return before - this.events.length;
  }

  deleteOldestSessions(keep: number): number {
    if (this.sessions.size <= keep) return 0;
    const endedFirst = [...this.sessions.values()].sort((a, b) => {
      const aActive = a.lifecycle === "active" ? 1 : 0;
      const bActive = b.lifecycle === "active" ? 1 : 0;
      if (aActive !== bActive) return aActive - bActive;
      return a.last_event_at.localeCompare(b.last_event_at);
    });
    let deleted = 0;
    for (const row of endedFirst) {
      if (this.sessions.size <= keep) break;
      this.sessions.delete(row.session_id);
      deleted += 1;
    }
    return deleted;
  }

  getMachine(machineId: string): MachineRow | null {
    const row = this.machines.get(machineId);
    return row ? clone(row) : null;
  }

  getSession(sessionId: string): SessionRow | null {
    const row = this.sessions.get(sessionId);
    return row ? hydrateSessionRow(clone(row)) : null;
  }

  hasEvent(eventId: string): boolean {
    return this.events.some((event) => event.envelope.event_id === eventId);
  }

  listBoardSessions(machineId?: string): SessionRow[] {
    const filtered = [...this.sessions.values()]
      .filter((row) => !machineId || row.machine_id === machineId)
      .sort((a, b) => b.last_event_at.localeCompare(a.last_event_at));
    const active = filtered
      .filter((row) => row.lifecycle === "active")
      .slice(0, PERF.sessionsGlobalCap);
    const ended = filtered.filter((row) => row.lifecycle !== "active").slice(0, PERF.boardEndedCap);
    return [...active, ...ended]
      .sort((a, b) => b.last_event_at.localeCompare(a.last_event_at))
      .map((row) => hydrateSessionRow(clone(row)));
  }

  listEvents(sessionId: string, limit: number): StoredEvent[] {
    return clone(
      this.events.filter((event) => event.envelope.session_id === sessionId).slice(-limit),
    );
  }

  listMachines(): MachineRow[] {
    return clone([...this.machines.values()]);
  }

  listSessions(machineId: string | undefined, limit: number, offset: number): SessionRow[] {
    return [...this.sessions.values()]
      .filter((row) => !machineId || row.machine_id === machineId)
      .sort((a, b) => b.last_event_at.localeCompare(a.last_event_at))
      .slice(offset, offset + limit)
      .map((row) => hydrateSessionRow(clone(row)));
  }

  listSessionsSince(sequence: number): SessionRow[] {
    return [...this.sessions.values()]
      .filter((row) => row.board_seq > sequence)
      .sort((a, b) => a.board_seq - b.board_seq)
      .map((row) => hydrateSessionRow(clone(row)));
  }

  nextSequence(): number {
    this.currentSequence += 1;
    return this.currentSequence;
  }

  prune(eventCutoff: string, endedCutoff: string): PruneCounts {
    const beforeEvents = this.events.length;
    const keptEvents = this.events.filter((event) => event.received_at >= eventCutoff);
    this.events.splice(0, this.events.length, ...keptEvents);
    let sessions = 0;
    for (const row of [...this.sessions.values()]) {
      if (row.last_event_at < endedCutoff) {
        this.sessions.delete(row.session_id);
        sessions += 1;
      }
    }
    let runs = 0;
    for (const run of [...this.runs.values()]) {
      if (run.ended_at < endedCutoff) {
        this.runs.delete(run.run_id);
        runs += 1;
      }
    }
    let pulls = 0;
    for (const [key, pull] of [...this.pulls.entries()]) {
      if (pull.checked_at < endedCutoff) {
        this.pulls.delete(key);
        pulls += 1;
      }
    }
    for (const [key, src] of [...this.queueSources.entries()]) {
      if (src.observed_at < endedCutoff) {
        this.queueSources.delete(key);
        this.queueSourceMeta.delete(key);
      }
    }
    let queueJobs = 0;
    for (const [id, job] of [...this.queueJobs.entries()]) {
      if ((job.started_at ?? job.enqueued_at) < endedCutoff) {
        this.queueJobs.delete(id);
        queueJobs += 1;
      }
    }
    if (this.queueJobsTruncatedBefore !== null && this.queueJobsTruncatedBefore < endedCutoff) {
      this.queueJobsTruncatedBefore = null;
    }
    for (const [key, bucket] of [...this.queueCoverage.entries()]) {
      if (bucket.hour_start < endedCutoff) this.queueCoverage.delete(key);
    }
    for (const [machineId, src] of [...this.t3Sources.entries()]) {
      if (src.observed_at < endedCutoff) {
        this.t3Sources.delete(machineId);
        this.t3SourceMeta.delete(machineId);
        for (const key of [...this.t3Threads.keys()]) {
          if (key.startsWith(`${machineId}\0`)) {
            this.t3Threads.delete(key);
            this.t3RawTimes.delete(key);
          }
        }
      }
    }
    const endedCutoffMs = Date.parse(endedCutoff);
    if (Number.isFinite(endedCutoffMs)) {
      for (const [machineId, clock] of [...this.machineClocks.entries()]) {
        if (clock.cur_start_ms < endedCutoffMs) this.machineClocks.delete(machineId);
      }
    }
    const staleMessages = [...this.messages.values()]
      .filter((row) => isTerminal(row.status) && row.updated_at < endedCutoff)
      .map((row) => row.message_id);
    this.deleteMessages(staleMessages);
    return {
      events: beforeEvents - keptEvents.length,
      messages: staleMessages.length,
      pulls,
      queueJobs,
      runs,
      sessions,
    };
  }

  getHeartbeatOrder(machineId: string): PostOrder | null {
    return this.heartbeatOrders.get(machineId) ?? null;
  }

  putMachine(machine: MachineRow, order: PostOrder | null = null): void {
    this.machines.set(machine.machine_id, clone(machine));
    this.heartbeatOrders.set(machine.machine_id, order);
    this.metrics.heartbeatWrites += 1;
  }

  getMachinePresence(machineId: string): boolean | null {
    return this.machinePresence.get(machineId) ?? null;
  }

  setMachinePresence(machineId: string, online: boolean): void {
    this.machinePresence.set(machineId, online);
  }

  clearMachinePresence(machineId: string): void {
    this.machinePresence.delete(machineId);
  }

  putSession(session: SessionRow): void {
    this.sessions.set(session.session_id, clone(session));
    this.metrics.sessionWrites += 1;
  }

  sequence(): number {
    return this.currentSequence;
  }
}

export interface SqlCursor<T> {
  readonly rowsRead?: number;
  readonly rowsWritten?: number;
  toArray(): T[];
}

export interface SqlStorage {
  exec<T = Record<string, unknown>>(query: string, ...params: unknown[]): SqlCursor<T>;
}

interface CountRow {
  count: number;
}

interface EventRow {
  board_seq: number;
  envelope_json: string;
  machine_id: string;
  received_at: string;
}

interface KeyValueRow {
  value: string;
}

interface AuditRow {
  audit_id: number;
  row_json: string;
}

export type SqlTransactionRunner = <T>(fn: () => T) => T;

interface QueueStatsCacheEntry {
  result: QueueStats;
  toMs: number;
  wallMs: number;
}

export class SqlBoardBackend implements BoardBackend {
  readonly metrics: StoreMetrics = {
    broadcasts: 0,
    droppedClockSkew: 0,
    droppedExpired: 0,
    droppedForeignMachine: 0,
    eventWrites: 0,
    heartbeatWrites: 0,
    ingestRequests: 0,
    sessionWrites: 0,
    sqlRowsRead: 0,
    sqlRowsWritten: 0,
  };
  private readonly sql: SqlStorage;
  private readonly transaction: SqlTransactionRunner | undefined;
  private readonly queueStatsCache = new Map<number, QueueStatsCacheEntry>();
  private readonly machineClocks = new Map<string, MachineClockState>();

  observeMachineClock(
    machineId: string,
    sampleMs: number,
    nowMs: number,
    sentMs: number,
    postOrder?: PostOrder,
  ): ClockObservation {
    let prev = this.machineClocks.get(machineId) ?? null;
    if (prev === null) {
      const row = this.exec<KeyValueRow>(
        "SELECT row_json AS value FROM machine_clocks WHERE machine_id = ?",
        machineId,
      ).rows[0];
      if (row) {
        prev = JSON.parse(row.value) as MachineClockState;
      }
    }
    const { next, observation, shouldWrite } = stepMachineClock(
      prev,
      sampleMs,
      nowMs,
      sentMs,
      postOrder,
    );
    this.machineClocks.set(machineId, next);
    if (shouldWrite) {
      this.execWrite(
        "INSERT INTO machine_clocks (machine_id, row_json) VALUES (?, ?) ON CONFLICT(machine_id) DO UPDATE SET row_json = excluded.row_json",
        machineId,
        JSON.stringify(next),
      );
    }
    return observation;
  }

  private pinLegacyDeliveredMessages(): void {
    const rows = this.exec<{ message_id: string; row_json: string }>(
      "SELECT message_id, row_json FROM messages WHERE status IN ('delivered', 'running', 'queued') AND session_id IS NOT NULL",
    ).rows;
    for (const row of rows) {
      const msg = deserializeMessageRow(row.row_json);
      if (msg.route) continue;
      const wasInFlight =
        msg.status === "delivered" ||
        msg.status === "running" ||
        (msg.status === "queued" &&
          this.listAudit(msg.message_id).some(
            (entry) =>
              entry.action === "offered" ||
              entry.action === "running" ||
              entry.action === "reclaimed",
          ));
      if (!wasInFlight) continue;
      const pinned: DialogueMessage = { ...msg, no_requeue: true, route: "cli" };
      const { rowJson, sessionId } = serializeMessageRow(pinned);
      this.execWrite(
        "UPDATE messages SET session_id = ?, row_json = ? WHERE message_id = ?",
        sessionId,
        rowJson,
        msg.message_id,
      );
    }
  }

  private inTransaction<T>(fn: () => T): T {
    if (this.transaction) return this.transaction(fn);
    this.sql.exec("BEGIN");
    try {
      const result = fn();
      this.sql.exec("COMMIT");
      return result;
    } catch (error) {
      this.sql.exec("ROLLBACK");
      throw error;
    }
  }

  private ensureCounterTriggers(): void {
    const installed = this.exec<KeyValueRow>(
      "SELECT value FROM meta WHERE key = 'counter_triggers_v1'",
    ).rows[0]?.value;
    if (installed === "1") return;
    this.inTransaction(() => {
      this.sql.exec(
        "CREATE TRIGGER IF NOT EXISTS events_ai AFTER INSERT ON events BEGIN INSERT INTO meta (key, value) VALUES ('events_count', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(meta.value AS INTEGER) + 1 AS TEXT); INSERT INTO session_stats (session_id, event_count, run_count) VALUES (NEW.session_id, 1, 0) ON CONFLICT(session_id) DO UPDATE SET event_count = session_stats.event_count + 1; END",
      );
      this.sql.exec(
        "CREATE TRIGGER IF NOT EXISTS events_ad AFTER DELETE ON events BEGIN UPDATE meta SET value = CAST(MAX(0, CAST(value AS INTEGER) - 1) AS TEXT) WHERE key = 'events_count'; UPDATE session_stats SET event_count = MAX(0, event_count - 1) WHERE session_id = OLD.session_id; DELETE FROM session_stats WHERE session_id = OLD.session_id AND event_count <= 0 AND run_count <= 0; END",
      );
      this.sql.exec(
        "CREATE TRIGGER IF NOT EXISTS runs_ai AFTER INSERT ON runs BEGIN INSERT INTO meta (key, value) VALUES ('runs_count', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(meta.value AS INTEGER) + 1 AS TEXT); INSERT INTO session_stats (session_id, event_count, run_count) VALUES (NEW.session_id, 0, 1) ON CONFLICT(session_id) DO UPDATE SET run_count = session_stats.run_count + 1; END",
      );
      this.sql.exec(
        "CREATE TRIGGER IF NOT EXISTS runs_ad AFTER DELETE ON runs BEGIN UPDATE meta SET value = CAST(MAX(0, CAST(value AS INTEGER) - 1) AS TEXT) WHERE key = 'runs_count'; UPDATE session_stats SET run_count = MAX(0, run_count - 1) WHERE session_id = OLD.session_id; DELETE FROM session_stats WHERE session_id = OLD.session_id AND event_count <= 0 AND run_count <= 0; END",
      );
      this.sql.exec(
        "CREATE TRIGGER IF NOT EXISTS sessions_ai AFTER INSERT ON sessions BEGIN INSERT INTO meta (key, value) VALUES ('sessions_count', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(meta.value AS INTEGER) + 1 AS TEXT); END",
      );
      this.sql.exec(
        "CREATE TRIGGER IF NOT EXISTS sessions_ad AFTER DELETE ON sessions BEGIN UPDATE meta SET value = CAST(MAX(0, CAST(value AS INTEGER) - 1) AS TEXT) WHERE key = 'sessions_count'; END",
      );
      this.sql.exec(
        "CREATE TRIGGER IF NOT EXISTS queue_jobs_ai AFTER INSERT ON queue_jobs BEGIN INSERT INTO meta (key, value) VALUES ('queue_jobs_count', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(meta.value AS INTEGER) + 1 AS TEXT); END",
      );
      this.sql.exec(
        "CREATE TRIGGER IF NOT EXISTS queue_jobs_ad AFTER DELETE ON queue_jobs BEGIN UPDATE meta SET value = CAST(MAX(0, CAST(value AS INTEGER) - 1) AS TEXT) WHERE key = 'queue_jobs_count'; END",
      );
      const eventsCount =
        this.exec<CountRow>("SELECT COUNT(*) AS count FROM events").rows[0]?.count ?? 0;
      const sessionsCount =
        this.exec<CountRow>("SELECT COUNT(*) AS count FROM sessions").rows[0]?.count ?? 0;
      const runsCount =
        this.exec<CountRow>("SELECT COUNT(*) AS count FROM runs").rows[0]?.count ?? 0;
      const queueJobsCount =
        this.exec<CountRow>("SELECT COUNT(*) AS count FROM queue_jobs").rows[0]?.count ?? 0;
      this.setMetaCounter("events_count", eventsCount);
      this.setMetaCounter("sessions_count", sessionsCount);
      this.setMetaCounter("runs_count", runsCount);
      this.setMetaCounter("queue_jobs_count", queueJobsCount);
      this.exec("DELETE FROM session_stats");
      this.exec(
        "INSERT INTO session_stats (session_id, event_count, run_count) SELECT session_id, SUM(ec), SUM(rc) FROM (SELECT session_id, COUNT(*) AS ec, 0 AS rc FROM events GROUP BY session_id UNION ALL SELECT session_id, 0 AS ec, COUNT(*) AS rc FROM runs GROUP BY session_id) GROUP BY session_id",
      );
      this.exec(
        "INSERT INTO meta (key, value) VALUES ('counter_triggers_v1', '1') ON CONFLICT(key) DO UPDATE SET value = '1'",
      );
    });
  }

  private exec<T = Record<string, unknown>>(
    query: string,
    ...params: unknown[]
  ): { rows: T[]; rowsRead: number; rowsWritten: number } {
    const cursor = this.sql.exec<T>(query, ...params);
    const rows = cursor.toArray();
    const rowsRead = cursor.rowsRead ?? 0;
    const rowsWritten = cursor.rowsWritten ?? 0;
    this.metrics.sqlRowsRead += rowsRead;
    this.metrics.sqlRowsWritten += rowsWritten;
    return { rows, rowsRead, rowsWritten };
  }

  // Returns logical table rows changed via SQLite changes() (0 rowsRead).
  // Cloudflare DO cursor.rowsWritten counts index writes too and cannot be used as a row count.
  private execWrite(query: string, ...params: unknown[]): number {
    this.exec(query, ...params);
    return this.exec<{ n: number }>("SELECT changes() AS n").rows[0]?.n ?? 0;
  }

  private getMetaCounter(
    key: "events_count" | "queue_jobs_count" | "runs_count" | "sessions_count",
  ): number {
    const existing = this.exec<KeyValueRow>("SELECT value FROM meta WHERE key = ?", key).rows[0];
    return existing !== undefined ? Number(existing.value) : 0;
  }

  private setMetaCounter(
    key: "events_count" | "queue_jobs_count" | "runs_count" | "sessions_count",
    value: number,
  ): void {
    const clamped = Math.max(0, value);
    this.exec(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      String(clamped),
    );
  }

  private getSessionStats(sessionId: string): { event_count: number; run_count: number } {
    const existing = this.exec<{ event_count: number; run_count: number }>(
      "SELECT event_count, run_count FROM session_stats WHERE session_id = ?",
      sessionId,
    ).rows[0];
    return existing ?? { event_count: 0, run_count: 0 };
  }

  constructor(sql: SqlStorage, transaction?: SqlTransactionRunner) {
    this.sql = sql;
    this.transaction = transaction;
    this.sql.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS sessions (session_id TEXT PRIMARY KEY, machine_id TEXT NOT NULL, lifecycle TEXT NOT NULL, last_event_at TEXT NOT NULL, board_seq INTEGER NOT NULL, row_json TEXT NOT NULL)",
    );
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS sessions_machine ON sessions (machine_id, last_event_at DESC)",
    );
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS sessions_lifecycle ON sessions (lifecycle, last_event_at DESC)",
    );
    this.sql.exec("CREATE INDEX IF NOT EXISTS sessions_last_event ON sessions (last_event_at)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS sessions_sequence ON sessions (board_seq)");
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS events (internal_id INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL, board_seq INTEGER NOT NULL, received_at TEXT NOT NULL, machine_id TEXT NOT NULL, envelope_json TEXT NOT NULL)",
    );
    this.sql.exec("CREATE INDEX IF NOT EXISTS events_session ON events (session_id, internal_id)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS events_received ON events (received_at)");
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS machines (machine_id TEXT PRIMARY KEY, row_json TEXT NOT NULL)",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS machine_presence (machine_id TEXT PRIMARY KEY, online INTEGER NOT NULL)",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS machine_clocks (machine_id TEXT PRIMARY KEY, row_json TEXT NOT NULL)",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS messages (message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, session_id TEXT, machine_id TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, row_json TEXT NOT NULL)",
    );
    this.sql.exec("CREATE INDEX IF NOT EXISTS messages_thread ON messages (thread_id, created_at)");
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS messages_machine_status ON messages (machine_id, status)",
    );
    this.sql.exec("CREATE INDEX IF NOT EXISTS messages_status ON messages (status, updated_at)");
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS audit (audit_id INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT NOT NULL, at TEXT NOT NULL, row_json TEXT NOT NULL)",
    );
    this.sql.exec("CREATE INDEX IF NOT EXISTS audit_message ON audit (message_id)");
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS runs (run_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, machine_id TEXT NOT NULL, ended_at TEXT NOT NULL, row_json TEXT NOT NULL)",
    );
    this.sql.exec("CREATE INDEX IF NOT EXISTS runs_ended ON runs (ended_at DESC, run_id DESC)");
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS runs_session_ended ON runs (session_id, ended_at DESC, run_id DESC)",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS session_stats (session_id TEXT PRIMARY KEY, event_count INTEGER NOT NULL DEFAULT 0, run_count INTEGER NOT NULL DEFAULT 0)",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS pulls (machine_id TEXT NOT NULL, repo TEXT NOT NULL, number INTEGER NOT NULL, checked_at TEXT NOT NULL, row_json TEXT NOT NULL, PRIMARY KEY (machine_id, repo, number))",
    );
    this.sql.exec("CREATE INDEX IF NOT EXISTS pulls_checked ON pulls (checked_at DESC)");
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS queue_sources (machine_id TEXT NOT NULL, source_id TEXT NOT NULL, observed_at TEXT NOT NULL, row_json TEXT NOT NULL, PRIMARY KEY (machine_id, source_id))",
    );
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS queue_sources_observed ON queue_sources (observed_at)",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS queue_jobs (machine_id TEXT NOT NULL, source_id TEXT NOT NULL, job_id TEXT NOT NULL, lane TEXT NOT NULL, outcome TEXT NOT NULL, enqueued_at TEXT NOT NULL, started_at TEXT, ended_at TEXT, sort_at TEXT NOT NULL, wait_ms INTEGER, row_json TEXT NOT NULL, PRIMARY KEY (machine_id, source_id, job_id))",
    );
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS queue_jobs_sort ON queue_jobs (sort_at DESC, machine_id DESC, source_id DESC, job_id DESC)",
    );
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS queue_jobs_machine_source ON queue_jobs (machine_id, source_id, sort_at DESC)",
    );
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS queue_jobs_stats ON queue_jobs (sort_at, machine_id, source_id, lane, outcome, wait_ms)",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS queue_coverage (machine_id TEXT NOT NULL, source_id TEXT NOT NULL, hour_start TEXT NOT NULL, ranges_json TEXT NOT NULL, observed_ms INTEGER NOT NULL, PRIMARY KEY (machine_id, source_id, hour_start))",
    );
    this.sql.exec("CREATE INDEX IF NOT EXISTS queue_coverage_hour ON queue_coverage (hour_start)");
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS t3_sources (machine_id TEXT PRIMARY KEY, observed_at TEXT NOT NULL, row_json TEXT NOT NULL)",
    );
    this.sql.exec("CREATE INDEX IF NOT EXISTS t3_sources_observed ON t3_sources (observed_at)");
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS t3_threads (machine_id TEXT NOT NULL, thread_id TEXT NOT NULL, updated_at TEXT NOT NULL, row_json TEXT NOT NULL, PRIMARY KEY (machine_id, thread_id))",
    );
    this.sql.exec("CREATE INDEX IF NOT EXISTS t3_threads_updated ON t3_threads (updated_at DESC)");
    this.ensureCounterTriggers();
    this.pinLegacyDeliveredMessages();
  }

  listT3(): { sources: T3SourceRow[]; threads: T3ThreadRow[] } {
    const sources = this.exec<KeyValueRow>(
      "SELECT row_json AS value FROM t3_sources ORDER BY machine_id ASC LIMIT ?",
      PERF.t3SourcesGlobalCap,
    ).rows.map((row) => unpackT3SourceRow(row.value).source);
    const threads = this.exec<KeyValueRow>(
      "SELECT row_json AS value FROM t3_threads ORDER BY updated_at DESC",
    ).rows.map((row) => deserializeT3ThreadRow(row.value));
    return { sources, threads };
  }

  putT3Data(
    machineId: string,
    source: T3SourceRow,
    threads: T3ThreadRow[],
    rawTimesByThread?: Record<string, T3RawTimes>,
    postOrder?: PostOrder,
  ): T3PutResult {
    const prevSourceRow = this.exec<KeyValueRow>(
      "SELECT row_json AS value FROM t3_sources WHERE machine_id = ?",
      machineId,
    ).rows[0];
    const prevUnpacked = prevSourceRow ? unpackT3SourceRow(prevSourceRow.value) : null;
    const prevSource = prevUnpacked?.source ?? null;
    const nextSource: T3SourceRow = { ...source, machine_id: machineId };
    if (
      prevSource &&
      isOlderSnapshot(
        prevUnpacked?.postOrder,
        prevSource.observed_at,
        postOrder,
        nextSource.observed_at,
      )
    ) {
      return { changed: false, observed: null };
    }
    const prevRows = this.exec<{ row_json: string; thread_id: string }>(
      "SELECT thread_id, row_json FROM t3_threads WHERE machine_id = ?",
      machineId,
    ).rows;
    const prevThreads: T3ThreadRow[] = [];
    const prevRawMap: Record<string, T3RawTimes> = {};
    const prevSemanticById = new Map<string, string>();
    for (const row of prevRows) {
      const unpacked = unpackT3ThreadRow(row.row_json);
      prevThreads.push(unpacked.thread);
      if (unpacked.rawTimes) prevRawMap[row.thread_id] = unpacked.rawTimes;
      prevSemanticById.set(row.thread_id, t3ThreadSemantic(unpacked.thread, unpacked.rawTimes));
    }
    const nextThreads = threads
      .slice(0, PERF.t3MaxThreadsPerMachine)
      .map((t) => ({ ...t, machine_id: machineId }));
    const changed =
      !prevSource ||
      t3Semantic(prevSource, prevThreads, prevRawMap) !==
        t3Semantic(nextSource, nextThreads, rawTimesByThread);

    if (!changed) {
      if (
        prevSource &&
        !isNewerObservation(
          prevUnpacked?.postOrder,
          prevSource.observed_at,
          postOrder,
          nextSource.observed_at,
        )
      ) {
        return { changed: false, observed: null };
      }
      this.execWrite(
        "UPDATE t3_sources SET observed_at = ?, row_json = ? WHERE machine_id = ?",
        nextSource.observed_at,
        serializeT3SourceRow(nextSource, postOrder),
        machineId,
      );
      return {
        changed: false,
        observed: { machine_id: machineId, observed_at: nextSource.observed_at },
      };
    }

    this.execWrite(
      "INSERT INTO t3_sources (machine_id, observed_at, row_json) VALUES (?, ?, ?) ON CONFLICT(machine_id) DO UPDATE SET observed_at = excluded.observed_at, row_json = excluded.row_json",
      machineId,
      nextSource.observed_at,
      serializeT3SourceRow(nextSource, postOrder),
    );
    const nextIds = new Set<string>();
    for (const thread of nextThreads) {
      nextIds.add(thread.thread_id);
      const rawTimes = rawTimesByThread?.[thread.thread_id];
      const nextSem = t3ThreadSemantic(thread, rawTimes);
      if (prevSemanticById.get(thread.thread_id) !== nextSem) {
        this.execWrite(
          "INSERT INTO t3_threads (machine_id, thread_id, updated_at, row_json) VALUES (?, ?, ?, ?) ON CONFLICT(machine_id, thread_id) DO UPDATE SET updated_at = excluded.updated_at, row_json = excluded.row_json",
          machineId,
          thread.thread_id,
          thread.updated_at,
          serializeT3ThreadRow(thread, rawTimes),
        );
      }
    }
    for (const prevId of prevSemanticById.keys()) {
      if (!nextIds.has(prevId)) {
        this.execWrite(
          "DELETE FROM t3_threads WHERE machine_id = ? AND thread_id = ?",
          machineId,
          prevId,
        );
      }
    }
    const srcCount =
      this.exec<CountRow>("SELECT COUNT(*) AS count FROM t3_sources").rows[0]?.count ?? 0;
    if (srcCount > PERF.t3SourcesGlobalCap) {
      const excess = srcCount - PERF.t3SourcesGlobalCap;
      const victims = this.exec<{ machine_id: string }>(
        "SELECT machine_id FROM t3_sources ORDER BY observed_at ASC, machine_id ASC LIMIT ?",
        excess,
      ).rows;
      for (const victim of victims) {
        this.execWrite("DELETE FROM t3_threads WHERE machine_id = ?", victim.machine_id);
        this.execWrite("DELETE FROM t3_sources WHERE machine_id = ?", victim.machine_id);
      }
    }
    return { changed: true, observed: null };
  }

  listQueueJobs(options: ListQueueJobsOptions): QueueJobRow[] {
    let rows: KeyValueRow[];
    if (options.machineId && options.sourceId) {
      rows = this.exec<KeyValueRow>(
        "SELECT row_json AS value FROM queue_jobs WHERE machine_id = ? AND source_id = ? ORDER BY sort_at DESC, job_id DESC LIMIT ?",
        options.machineId,
        options.sourceId,
        options.limit,
      ).rows;
    } else if (options.machineId) {
      rows = this.exec<KeyValueRow>(
        "SELECT row_json AS value FROM queue_jobs WHERE machine_id = ? ORDER BY sort_at DESC, job_id DESC LIMIT ?",
        options.machineId,
        options.limit,
      ).rows;
    } else if (options.sourceId) {
      rows = this.exec<KeyValueRow>(
        "SELECT row_json AS value FROM queue_jobs WHERE source_id = ? ORDER BY sort_at DESC, job_id DESC LIMIT ?",
        options.sourceId,
        options.limit,
      ).rows;
    } else {
      rows = this.exec<KeyValueRow>(
        "SELECT row_json AS value FROM queue_jobs ORDER BY sort_at DESC, job_id DESC LIMIT ?",
        options.limit,
      ).rows;
    }
    return rows.map((row) => JSON.parse(row.value) as QueueJobRow);
  }

  listQueueSources(): QueueSourceRow[] {
    return this.exec<KeyValueRow>(
      "SELECT row_json AS value FROM queue_sources ORDER BY machine_id ASC, source_id ASC LIMIT ?",
      PERF.queueSourcesGlobalCap,
    ).rows.map((row) => unpackQueueSourceRow(row.value).source);
  }

  putQueueData(machineId: string, payload: QueueIngestPayload): QueuePutResult {
    const changedSources: QueueSourceRow[] = [];
    const observedSources: QueueObservedNotice[] = [];
    let statsDirty = false;
    for (const snap of payload.snapshots) {
      const row: QueueSourceRow = { ...snap, machine_id: machineId };
      const existing = this.exec<KeyValueRow>(
        "SELECT row_json AS value FROM queue_sources WHERE machine_id = ? AND source_id = ?",
        machineId,
        row.source_id,
      ).rows[0];
      const prevUnpacked = existing ? unpackQueueSourceRow(existing.value) : null;
      const prev = prevUnpacked?.source ?? null;
      if (
        prev &&
        isOlderSnapshot(
          prevUnpacked?.postOrder,
          prev.observed_at,
          payload.postOrder,
          row.observed_at,
        )
      ) {
        continue;
      }
      if (!prev || queueSnapshotSemantic(prev) !== queueSnapshotSemantic(row)) {
        if (!prev) statsDirty = true;
        changedSources.push(clone(row));
        this.execWrite(
          "INSERT INTO queue_sources (machine_id, source_id, observed_at, row_json) VALUES (?, ?, ?, ?) ON CONFLICT(machine_id, source_id) DO UPDATE SET observed_at = excluded.observed_at, row_json = excluded.row_json",
          machineId,
          row.source_id,
          row.observed_at,
          serializeQueueSourceRow(row, payload.postOrder),
        );
      } else if (
        isNewerObservation(
          prevUnpacked?.postOrder,
          prev.observed_at,
          payload.postOrder,
          row.observed_at,
        )
      ) {
        observedSources.push({
          machine_id: machineId,
          observed_at: row.observed_at,
          source_id: row.source_id,
        });
        this.execWrite(
          "UPDATE queue_sources SET observed_at = ?, row_json = ? WHERE machine_id = ? AND source_id = ?",
          row.observed_at,
          serializeQueueSourceRow(row, payload.postOrder),
          machineId,
          row.source_id,
        );
      }
    }
    if (payload.snapshots.length > 0) {
      const srcCount =
        this.exec<CountRow>("SELECT COUNT(*) AS count FROM queue_sources").rows[0]?.count ?? 0;
      if (srcCount > PERF.queueSourcesGlobalCap) {
        const excess = srcCount - PERF.queueSourcesGlobalCap;
        const victims = this.exec<{ machine_id: string; source_id: string }>(
          "SELECT machine_id, source_id FROM queue_sources ORDER BY observed_at ASC, machine_id ASC, source_id ASC LIMIT ?",
          excess,
        ).rows;
        for (const victim of victims) {
          this.execWrite(
            "DELETE FROM queue_sources WHERE machine_id = ? AND source_id = ?",
            victim.machine_id,
            victim.source_id,
          );
        }
        statsDirty = true;
      }
    }

    for (const rec of payload.records) {
      const incoming: QueueJobRow = { ...rec, machine_id: machineId };
      const existingRow = this.exec<KeyValueRow>(
        "SELECT row_json AS value FROM queue_jobs WHERE machine_id = ? AND source_id = ? AND job_id = ?",
        incoming.machine_id,
        incoming.source_id,
        incoming.job_id,
      ).rows[0];
      const existing = existingRow ? (JSON.parse(existingRow.value) as QueueJobRow) : null;
      const merged = mergeQueueJobRecord(existing, incoming);
      const sortAt = merged.started_at ?? merged.enqueued_at;
      const waitMs = computeWaitMs(merged);
      this.execWrite(
        "INSERT INTO queue_jobs (machine_id, source_id, job_id, lane, outcome, enqueued_at, started_at, ended_at, sort_at, wait_ms, row_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(machine_id, source_id, job_id) DO UPDATE SET lane = excluded.lane, outcome = excluded.outcome, enqueued_at = excluded.enqueued_at, started_at = excluded.started_at, ended_at = excluded.ended_at, sort_at = excluded.sort_at, wait_ms = excluded.wait_ms, row_json = excluded.row_json",
        merged.machine_id,
        merged.source_id,
        merged.job_id,
        merged.lane,
        merged.outcome,
        merged.enqueued_at,
        merged.started_at,
        merged.ended_at,
        sortAt,
        waitMs,
        JSON.stringify(merged),
      );
      statsDirty = true;
    }

    if (payload.records.length > 0) {
      const jobCount = this.getMetaCounter("queue_jobs_count");
      if (jobCount > PERF.queueJobsGlobalCap) {
        const excess = jobCount - PERF.queueJobsGlobalCap;
        this.inTransaction(() => {
          const boundary = this.exec<{ sort_at: string }>(
            "SELECT sort_at FROM queue_jobs ORDER BY sort_at ASC, machine_id ASC, source_id ASC, job_id ASC LIMIT 1 OFFSET ?",
            excess - 1,
          ).rows[0];
          if (!boundary) return;
          this.execWrite(
            "DELETE FROM queue_jobs WHERE rowid IN (SELECT rowid FROM queue_jobs ORDER BY sort_at ASC, machine_id ASC, source_id ASC, job_id ASC LIMIT ?)",
            excess,
          );
          const prevTrunc =
            this.exec<KeyValueRow>(
              "SELECT value FROM meta WHERE key = 'queue_jobs_truncated_before'",
            ).rows[0]?.value ?? null;
          const nextTrunc = maxIsoTimestamp(prevTrunc, boundary.sort_at);
          this.exec(
            "INSERT INTO meta (key, value) VALUES ('queue_jobs_truncated_before', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            nextTrunc,
          );
        });
      }
    }

    for (const interval of payload.intervals) {
      const pieces = splitIntervalByHour(Date.parse(interval.from), Date.parse(interval.to));
      for (const { hourStartIso, range } of pieces) {
        const existing = this.exec<{ ranges_json: string }>(
          "SELECT ranges_json FROM queue_coverage WHERE machine_id = ? AND source_id = ? AND hour_start = ?",
          machineId,
          interval.source_id,
          hourStartIso,
        ).rows[0];
        const prevRanges = existing ? (JSON.parse(existing.ranges_json) as HourRange[]) : [];
        const mergedRanges = mergeHourRanges(prevRanges, range);
        const observedMs = sumHourRanges(mergedRanges);
        this.execWrite(
          "INSERT INTO queue_coverage (machine_id, source_id, hour_start, ranges_json, observed_ms) VALUES (?, ?, ?, ?, ?) ON CONFLICT(machine_id, source_id, hour_start) DO UPDATE SET ranges_json = excluded.ranges_json, observed_ms = excluded.observed_ms",
          machineId,
          interval.source_id,
          hourStartIso,
          JSON.stringify(mergedRanges),
          observedMs,
        );
        statsDirty = true;
      }
    }
    if (statsDirty) this.queueStatsCache.clear();

    return { changed: changedSources, observed: observedSources };
  }

  queueStats(hours: number, nowIso: string): QueueStats {
    const toMs = Date.parse(nowIso);
    const cached = this.queueStatsCache.get(hours);
    if (
      cached &&
      Math.abs(toMs - cached.toMs) <= QUEUE_STATS_CACHE_TTL_MS &&
      Date.now() - cached.wallMs <= QUEUE_STATS_CACHE_TTL_MS
    ) {
      return clone(cached.result);
    }
    const fromMs = toMs - hours * HOUR_MS;
    const fromIso = new Date(fromMs).toISOString();
    const bucketFloorIso = new Date(Math.floor(fromMs / HOUR_MS) * HOUR_MS).toISOString();
    const sources = this.listQueueSources();
    const aggQuery = this.exec<{
      lane: string;
      left_count: number;
      machine_id: string;
      max_wait_ms: number | null;
      samples: number;
      source_id: string;
      total_wait_ms: number;
      waited: number;
    }>(
      "SELECT machine_id, source_id, lane, SUM(CASE WHEN outcome = 'started' AND wait_ms IS NOT NULL THEN 1 ELSE 0 END) AS samples, SUM(CASE WHEN outcome = 'started' AND wait_ms >= 1000 THEN 1 ELSE 0 END) AS waited, SUM(CASE WHEN outcome = 'left' THEN 1 ELSE 0 END) AS left_count, COALESCE(SUM(CASE WHEN outcome = 'started' AND wait_ms IS NOT NULL THEN wait_ms ELSE 0 END), 0) AS total_wait_ms, MAX(CASE WHEN outcome = 'started' AND wait_ms IS NOT NULL THEN wait_ms ELSE NULL END) AS max_wait_ms FROM queue_jobs WHERE sort_at >= ? AND sort_at <= ? GROUP BY machine_id, source_id, lane ORDER BY machine_id ASC, source_id ASC, lane ASC",
      fromIso,
      nowIso,
    );
    const lanes: QueueWaitStats[] = aggQuery.rows.map((row) => ({
      avg_wait_ms: row.samples > 0 ? Math.round(row.total_wait_ms / row.samples) : null,
      lane: row.lane,
      left: row.left_count,
      machine_id: row.machine_id,
      max_wait_ms: row.max_wait_ms,
      samples: row.samples,
      source_id: row.source_id,
      total_wait_ms: row.total_wait_ms,
      waited: row.waited,
    }));
    const buckets = this.exec<{
      hour_start: string;
      machine_id: string;
      ranges_json: string;
      source_id: string;
    }>(
      "SELECT machine_id, source_id, hour_start, ranges_json FROM queue_coverage WHERE hour_start >= ?",
      bucketFloorIso,
    ).rows.map((row) => ({
      hour_start: row.hour_start,
      machine_id: row.machine_id,
      ranges: JSON.parse(row.ranges_json) as HourRange[],
      source_id: row.source_id,
    }));
    const coverage = computeQueueCoverage(sources, buckets, fromMs, toMs);
    const truncatedBefore =
      this.exec<KeyValueRow>("SELECT value FROM meta WHERE key = 'queue_jobs_truncated_before'")
        .rows[0]?.value ?? null;
    const result: QueueStats = { coverage, from: fromIso, lanes, to: nowIso };
    if (truncatedBefore !== null && truncatedBefore >= fromIso) {
      result.truncated_before = truncatedBefore;
    }
    if (
      aggQuery.rowsRead >= QUEUE_STATS_CACHE_MIN_ROWS ||
      this.getMetaCounter("queue_jobs_count") >= QUEUE_STATS_CACHE_MIN_ROWS
    ) {
      this.queueStatsCache.set(hours, {
        result: clone(result),
        toMs,
        wallMs: Date.now(),
      });
    }
    return result;
  }

  listPulls(): PullRequestRow[] {
    return this.exec<KeyValueRow>(
      "SELECT row_json AS value FROM pulls ORDER BY checked_at DESC LIMIT ?",
      PERF.pullsGlobalCap,
    ).rows.map((row) => JSON.parse(row.value) as PullRequestRow);
  }

  putPulls(machineId: string, pulls: PullRequestRow[]): boolean {
    let changed = false;
    for (const pull of pulls) {
      const row: PullRequestRow = { ...pull, machine_id: machineId };
      const existing = this.exec<KeyValueRow>(
        "SELECT row_json AS value FROM pulls WHERE machine_id = ? AND repo = ? AND number = ?",
        machineId,
        row.repo,
        row.number,
      ).rows[0];
      if (
        !existing ||
        pullSemantic(JSON.parse(existing.value) as PullRequestRow) !== pullSemantic(row)
      ) {
        changed = true;
      }
      this.execWrite(
        "INSERT INTO pulls (machine_id, repo, number, checked_at, row_json) VALUES (?, ?, ?, ?, ?) ON CONFLICT(machine_id, repo, number) DO UPDATE SET checked_at = excluded.checked_at, row_json = excluded.row_json",
        machineId,
        row.repo,
        row.number,
        row.checked_at,
        JSON.stringify(row),
      );
    }
    const count = this.exec<CountRow>("SELECT COUNT(*) AS count FROM pulls").rows[0]?.count ?? 0;
    if (count > PERF.pullsGlobalCap) {
      const excess = count - PERF.pullsGlobalCap;
      const victims = this.exec<{ machine_id: string; number: number; repo: string }>(
        "SELECT machine_id, repo, number FROM pulls ORDER BY checked_at ASC LIMIT ?",
        excess,
      ).rows;
      for (const victim of victims) {
        this.execWrite(
          "DELETE FROM pulls WHERE machine_id = ? AND repo = ? AND number = ?",
          victim.machine_id,
          victim.repo,
          victim.number,
        );
      }
    }
    return changed;
  }

  addRun(run: RunRow): boolean {
    const inserted = this.execWrite(
      "INSERT OR IGNORE INTO runs (run_id, session_id, machine_id, ended_at, row_json) VALUES (?, ?, ?, ?, ?)",
      run.run_id,
      run.session_id,
      run.machine_id,
      run.ended_at,
      JSON.stringify(run),
    );
    return inserted > 0;
  }

  countRuns(): number {
    return this.getMetaCounter("runs_count");
  }

  deleteOldestRuns(keep: number, sessionId?: string): number {
    if (sessionId) {
      const count = this.getSessionStats(sessionId).run_count;
      if (count <= keep) return 0;
      const excess = count - keep;
      const victims = this.exec<{ run_id: string }>(
        "SELECT run_id FROM runs WHERE session_id = ? ORDER BY ended_at ASC, run_id ASC LIMIT ?",
        sessionId,
        excess,
      ).rows;
      if (!victims.length) return 0;
      const placeholders = victims.map(() => "?").join(", ");
      return this.execWrite(
        `DELETE FROM runs WHERE run_id IN (${placeholders})`,
        ...victims.map((v) => v.run_id),
      );
    }
    const count = this.countRuns();
    if (count <= keep) return 0;
    const excess = count - keep;
    const victims = this.exec<{ run_id: string }>(
      "SELECT run_id FROM runs ORDER BY ended_at ASC, run_id ASC LIMIT ?",
      excess,
    ).rows;
    if (!victims.length) return 0;
    const placeholders = victims.map(() => "?").join(", ");
    return this.execWrite(
      `DELETE FROM runs WHERE run_id IN (${placeholders})`,
      ...victims.map((v) => v.run_id),
    );
  }

  listRuns(options: ListRunsOptions): ListRunsResult {
    const limitPlusOne = options.limit + 1;
    let rows: KeyValueRow[];
    if (options.sessionId && options.since) {
      rows = this.sql
        .exec<KeyValueRow>(
          "SELECT row_json AS value FROM runs WHERE session_id = ? AND ended_at >= ? ORDER BY ended_at DESC, run_id DESC LIMIT ?",
          options.sessionId,
          options.since,
          limitPlusOne,
        )
        .toArray();
    } else if (options.sessionId) {
      rows = this.sql
        .exec<KeyValueRow>(
          "SELECT row_json AS value FROM runs WHERE session_id = ? ORDER BY ended_at DESC, run_id DESC LIMIT ?",
          options.sessionId,
          limitPlusOne,
        )
        .toArray();
    } else if (options.since) {
      rows = this.sql
        .exec<KeyValueRow>(
          "SELECT row_json AS value FROM runs WHERE ended_at >= ? ORDER BY ended_at DESC, run_id DESC LIMIT ?",
          options.since,
          limitPlusOne,
        )
        .toArray();
    } else {
      rows = this.sql
        .exec<KeyValueRow>(
          "SELECT row_json AS value FROM runs ORDER BY ended_at DESC, run_id DESC LIMIT ?",
          limitPlusOne,
        )
        .toArray();
    }
    const truncated = rows.length > options.limit;
    const sliced = truncated ? rows.slice(0, options.limit) : rows;
    return {
      runs: sliced.map((row) => JSON.parse(row.value) as RunRow),
      truncated,
    };
  }

  addAudit(entry: Omit<AuditEntry, "audit_id">): void {
    this.sql.exec(
      "INSERT INTO audit (message_id, at, row_json) VALUES (?, ?, ?)",
      entry.message_id,
      entry.at,
      JSON.stringify(entry),
    );
  }

  addMessage(message: DialogueMessage): void {
    const { rowJson, sessionId } = serializeMessageRow(message);
    this.sql.exec(
      "INSERT INTO messages (message_id, thread_id, session_id, machine_id, status, created_at, updated_at, row_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      message.message_id,
      message.thread_id,
      sessionId,
      message.machine_id,
      message.status,
      message.created_at,
      message.updated_at,
      rowJson,
    );
  }

  countMessages(threadId: string): number {
    return (
      this.sql
        .exec<CountRow>("SELECT COUNT(*) AS count FROM messages WHERE thread_id = ?", threadId)
        .toArray()[0]?.count ?? 0
    );
  }

  deleteMessages(messageIds: string[]): void {
    for (const messageId of messageIds) {
      this.sql.exec("DELETE FROM audit WHERE message_id = ?", messageId);
      this.sql.exec("DELETE FROM messages WHERE message_id = ?", messageId);
    }
  }

  getMessage(messageId: string): DialogueMessage | null {
    const row = this.sql
      .exec<KeyValueRow>("SELECT row_json AS value FROM messages WHERE message_id = ?", messageId)
      .toArray()[0];
    return row ? deserializeMessageRow(row.value) : null;
  }

  listAudit(messageId: string): AuditEntry[] {
    return this.sql
      .exec<AuditRow>(
        "SELECT audit_id, row_json FROM audit WHERE message_id = ? ORDER BY audit_id ASC",
        messageId,
      )
      .toArray()
      .map((row) => ({ ...(JSON.parse(row.row_json) as AuditEntry), audit_id: row.audit_id }));
  }

  listMessages(threadId: string, limit: number): DialogueMessage[] {
    return this.sql
      .exec<KeyValueRow>(
        "SELECT row_json AS value FROM messages WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
        threadId,
        limit,
      )
      .toArray()
      .reverse()
      .map((row) => deserializeMessageRow(row.value));
  }

  listMessagesByStatus(machineId: string | null, statuses: DialogueStatus[]): DialogueMessage[] {
    if (!statuses.length) return [];
    const placeholders = statuses.map(() => "?").join(", ");
    return this.sql
      .exec<KeyValueRow>(
        `SELECT row_json AS value FROM messages WHERE machine_id IS ? AND status IN (${placeholders}) ORDER BY created_at ASC, rowid ASC`,
        machineId,
        ...statuses,
      )
      .toArray()
      .map((row) => deserializeMessageRow(row.value));
  }

  listMessagesByStatuses(statuses: DialogueStatus[]): DialogueMessage[] {
    if (!statuses.length) return [];
    const placeholders = statuses.map(() => "?").join(", ");
    return this.sql
      .exec<KeyValueRow>(
        `SELECT row_json AS value FROM messages WHERE status IN (${placeholders}) ORDER BY created_at ASC, rowid ASC`,
        ...statuses,
      )
      .toArray()
      .map((row) => deserializeMessageRow(row.value));
  }

  listMessagesByThreadPrefix(prefix: string, limit: number): DialogueMessage[] {
    return this.exec<KeyValueRow>(
      "SELECT row_json AS value FROM messages WHERE thread_id LIKE ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
      `${prefix}%`,
      limit,
    )
      .rows.reverse()
      .map((row) => deserializeMessageRow(row.value));
  }

  putMessage(message: DialogueMessage): void {
    const { rowJson, sessionId } = serializeMessageRow(message);
    this.sql.exec(
      "INSERT INTO messages (message_id, thread_id, session_id, machine_id, status, created_at, updated_at, row_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(message_id) DO UPDATE SET thread_id = excluded.thread_id, session_id = excluded.session_id, machine_id = excluded.machine_id, status = excluded.status, created_at = excluded.created_at, updated_at = excluded.updated_at, row_json = excluded.row_json",
      message.message_id,
      message.thread_id,
      sessionId,
      message.machine_id,
      message.status,
      message.created_at,
      message.updated_at,
      rowJson,
    );
  }

  addEvent(event: StoredEvent): void {
    this.execWrite(
      "INSERT INTO events (event_id, session_id, board_seq, received_at, machine_id, envelope_json) VALUES (?, ?, ?, ?, ?, ?)",
      event.envelope.event_id,
      event.envelope.session_id,
      event.board_seq,
      event.received_at,
      event.machine_id,
      JSON.stringify(event.envelope),
    );
    this.metrics.eventWrites += 1;
  }

  countEvents(): number {
    return this.getMetaCounter("events_count");
  }

  countSessions(): number {
    return this.getMetaCounter("sessions_count");
  }

  deleteOldestEvents(keep: number, sessionId?: string): number {
    if (sessionId) {
      const count = this.getSessionStats(sessionId).event_count;
      if (count <= keep) return 0;
      const excess = count - keep;
      const boundary = this.exec<{ internal_id: number }>(
        "SELECT internal_id FROM events WHERE session_id = ? ORDER BY internal_id ASC LIMIT 1 OFFSET ?",
        sessionId,
        excess - 1,
      ).rows[0];
      if (!boundary) return 0;
      return this.execWrite(
        "DELETE FROM events WHERE session_id = ? AND internal_id <= ?",
        sessionId,
        boundary.internal_id,
      );
    }
    const count = this.countEvents();
    if (count <= keep) return 0;
    const excess = count - keep;
    const boundary = this.exec<{ internal_id: number }>(
      "SELECT internal_id FROM events ORDER BY internal_id ASC LIMIT 1 OFFSET ?",
      excess - 1,
    ).rows[0];
    if (!boundary) return 0;
    return this.execWrite("DELETE FROM events WHERE internal_id <= ?", boundary.internal_id);
  }

  deleteOldestSessions(keep: number): number {
    const count = this.countSessions();
    if (count <= keep) return 0;
    const excess = count - keep;
    const endedCandidates = this.exec<{ last_event_at: string; session_id: string }>(
      "SELECT session_id, last_event_at FROM sessions WHERE lifecycle = 'ended' ORDER BY last_event_at ASC LIMIT ?",
      excess,
    ).rows;
    const failedCandidates = this.exec<{ last_event_at: string; session_id: string }>(
      "SELECT session_id, last_event_at FROM sessions WHERE lifecycle = 'failed' ORDER BY last_event_at ASC LIMIT ?",
      excess,
    ).rows;
    const inactiveVictims = [...endedCandidates, ...failedCandidates]
      .sort((a, b) => a.last_event_at.localeCompare(b.last_event_at))
      .slice(0, excess)
      .map((row) => row.session_id);
    let deleted = 0;
    if (inactiveVictims.length) {
      const placeholders = inactiveVictims.map(() => "?").join(", ");
      deleted += this.execWrite(
        `DELETE FROM sessions WHERE session_id IN (${placeholders})`,
        ...inactiveVictims,
      );
    }
    const remaining = excess - deleted;
    if (remaining > 0) {
      const activeVictims = this.exec<{ session_id: string }>(
        "SELECT session_id FROM sessions WHERE lifecycle = 'active' ORDER BY last_event_at ASC LIMIT ?",
        remaining,
      ).rows.map((row) => row.session_id);
      if (activeVictims.length) {
        const placeholders = activeVictims.map(() => "?").join(", ");
        deleted += this.execWrite(
          `DELETE FROM sessions WHERE session_id IN (${placeholders})`,
          ...activeVictims,
        );
      }
    }
    return deleted;
  }

  getMachine(machineId: string): MachineRow | null {
    const row = this.exec<KeyValueRow>(
      "SELECT row_json AS value FROM machines WHERE machine_id = ?",
      machineId,
    ).rows[0];
    return row ? parseMachineRow(row.value) : null;
  }

  getSession(sessionId: string): SessionRow | null {
    const row = this.exec<KeyValueRow>(
      "SELECT row_json AS value FROM sessions WHERE session_id = ?",
      sessionId,
    ).rows[0];
    return row ? parseSessionRow(row.value) : null;
  }

  hasEvent(eventId: string): boolean {
    return (
      this.exec<{ found: number }>(
        "SELECT 1 AS found FROM events WHERE event_id = ? LIMIT 1",
        eventId,
      ).rows.length > 0
    );
  }

  listBoardSessions(machineId?: string): SessionRow[] {
    const activeRows = machineId
      ? this.exec<KeyValueRow>(
          "SELECT row_json AS value FROM sessions WHERE machine_id = ? AND lifecycle = 'active' ORDER BY last_event_at DESC LIMIT ?",
          machineId,
          PERF.sessionsGlobalCap,
        ).rows
      : this.exec<KeyValueRow>(
          "SELECT row_json AS value FROM sessions WHERE lifecycle = 'active' ORDER BY last_event_at DESC LIMIT ?",
          PERF.sessionsGlobalCap,
        ).rows;
    const endedRows = machineId
      ? this.exec<KeyValueRow>(
          "SELECT row_json AS value FROM sessions WHERE machine_id = ? AND lifecycle != 'active' ORDER BY last_event_at DESC LIMIT ?",
          machineId,
          PERF.boardEndedCap,
        ).rows
      : this.exec<KeyValueRow>(
          "SELECT row_json AS value FROM sessions WHERE lifecycle != 'active' ORDER BY last_event_at DESC LIMIT ?",
          PERF.boardEndedCap,
        ).rows;
    return [...activeRows, ...endedRows]
      .map((row) => parseSessionRow(row.value))
      .sort((a, b) => b.last_event_at.localeCompare(a.last_event_at));
  }

  listEvents(sessionId: string, limit: number): StoredEvent[] {
    const rows = this.exec<EventRow>(
      "SELECT board_seq, machine_id, received_at, envelope_json FROM events WHERE session_id = ? ORDER BY internal_id DESC LIMIT ?",
      sessionId,
      limit,
    ).rows.reverse();
    return rows.map((row) => ({
      board_seq: row.board_seq,
      envelope: parseEnvelope(JSON.parse(row.envelope_json)),
      machine_id: row.machine_id,
      received_at: row.received_at,
    }));
  }

  listMachines(): MachineRow[] {
    return this.exec<KeyValueRow>(
      "SELECT row_json AS value FROM machines ORDER BY machine_id",
    ).rows.map((row) => parseMachineRow(row.value));
  }

  listSessions(machineId: string | undefined, limit: number, offset: number): SessionRow[] {
    const rows = machineId
      ? this.exec<KeyValueRow>(
          "SELECT row_json AS value FROM sessions WHERE machine_id = ? ORDER BY last_event_at DESC LIMIT ? OFFSET ?",
          machineId,
          limit,
          offset,
        ).rows
      : this.exec<KeyValueRow>(
          "SELECT row_json AS value FROM sessions ORDER BY last_event_at DESC LIMIT ? OFFSET ?",
          limit,
          offset,
        ).rows;
    return rows.map((row) => parseSessionRow(row.value));
  }

  listSessionsSince(sequence: number): SessionRow[] {
    return this.exec<KeyValueRow>(
      "SELECT row_json AS value FROM sessions WHERE board_seq > ? ORDER BY board_seq ASC",
      sequence,
    ).rows.map((row) => parseSessionRow(row.value));
  }

  nextSequence(): number {
    const next = this.sequence() + 1;
    this.exec(
      "INSERT INTO meta (key, value) VALUES ('board_seq', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      String(next),
    );
    return next;
  }

  prune(eventCutoff: string, endedCutoff: string): PruneCounts {
    const events = this.execWrite("DELETE FROM events WHERE received_at < ?", eventCutoff);
    const sessions = this.execWrite("DELETE FROM sessions WHERE last_event_at < ?", endedCutoff);
    const runs = this.execWrite("DELETE FROM runs WHERE ended_at < ?", endedCutoff);
    const pulls = this.execWrite("DELETE FROM pulls WHERE checked_at < ?", endedCutoff);
    const queueSources = this.execWrite(
      "DELETE FROM queue_sources WHERE observed_at < ?",
      endedCutoff,
    );
    const queueJobs = this.execWrite("DELETE FROM queue_jobs WHERE sort_at < ?", endedCutoff);
    const queueCoverage = this.execWrite(
      "DELETE FROM queue_coverage WHERE hour_start < ?",
      endedCutoff,
    );
    const trunc = this.exec<KeyValueRow>(
      "SELECT value FROM meta WHERE key = 'queue_jobs_truncated_before'",
    ).rows[0]?.value;
    if (trunc !== undefined && trunc < endedCutoff) {
      this.execWrite("DELETE FROM meta WHERE key = 'queue_jobs_truncated_before'");
    }
    if (queueSources > 0 || queueJobs > 0 || queueCoverage > 0) {
      this.queueStatsCache.clear();
    }
    this.execWrite(
      "DELETE FROM t3_threads WHERE machine_id IN (SELECT machine_id FROM t3_sources WHERE observed_at < ?)",
      endedCutoff,
    );
    this.execWrite("DELETE FROM t3_sources WHERE observed_at < ?", endedCutoff);
    const endedCutoffMs = Date.parse(endedCutoff);
    if (Number.isFinite(endedCutoffMs)) {
      const clockRows = this.exec<{ machine_id: string; row_json: string }>(
        "SELECT machine_id, row_json FROM machine_clocks",
      ).rows;
      for (const row of clockRows) {
        const parsed = JSON.parse(row.row_json) as MachineClockState;
        if (parsed.cur_start_ms < endedCutoffMs) {
          this.execWrite("DELETE FROM machine_clocks WHERE machine_id = ?", row.machine_id);
          this.machineClocks.delete(row.machine_id);
        }
      }
    }
    const terminal = TERMINAL_STATUSES.map(() => "?").join(", ");
    const stale = `SELECT message_id FROM messages WHERE status IN (${terminal}) AND updated_at < ?`;
    this.execWrite(
      `DELETE FROM audit WHERE message_id IN (${stale})`,
      ...TERMINAL_STATUSES,
      endedCutoff,
    );
    const messages = this.execWrite(
      `DELETE FROM messages WHERE message_id IN (${stale})`,
      ...TERMINAL_STATUSES,
      endedCutoff,
    );
    return { events, messages, pulls, queueJobs, runs, sessions };
  }

  getHeartbeatOrder(machineId: string): PostOrder | null {
    const row = this.exec<KeyValueRow>(
      "SELECT row_json AS value FROM machines WHERE machine_id = ?",
      machineId,
    ).rows[0];
    return row ? ((JSON.parse(row.value) as StoredMachineRow)._order ?? null) : null;
  }

  putMachine(machine: MachineRow, order: PostOrder | null = null): void {
    this.exec(
      "INSERT INTO machines (machine_id, row_json) VALUES (?, ?) ON CONFLICT(machine_id) DO UPDATE SET row_json = excluded.row_json",
      machine.machine_id,
      JSON.stringify(order ? { ...machine, _order: order } : machine),
    );
    this.metrics.heartbeatWrites += 1;
  }

  getMachinePresence(machineId: string): boolean | null {
    const row = this.exec<{ online: number }>(
      "SELECT online FROM machine_presence WHERE machine_id = ?",
      machineId,
    ).rows[0];
    return row ? row.online !== 0 : null;
  }

  setMachinePresence(machineId: string, online: boolean): void {
    this.exec(
      "INSERT INTO machine_presence (machine_id, online) VALUES (?, ?) ON CONFLICT(machine_id) DO UPDATE SET online = excluded.online",
      machineId,
      online ? 1 : 0,
    );
  }

  clearMachinePresence(machineId: string): void {
    this.exec("DELETE FROM machine_presence WHERE machine_id = ?", machineId);
  }

  putSession(session: SessionRow): void {
    this.execWrite(
      "INSERT INTO sessions (session_id, machine_id, lifecycle, last_event_at, board_seq, row_json) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET machine_id = excluded.machine_id, lifecycle = excluded.lifecycle, last_event_at = excluded.last_event_at, board_seq = excluded.board_seq, row_json = excluded.row_json",
      session.session_id,
      session.machine_id,
      session.lifecycle,
      session.last_event_at,
      session.board_seq,
      JSON.stringify(session),
    );
    this.metrics.sessionWrites += 1;
  }

  sequence(): number {
    const row = this.exec<KeyValueRow>("SELECT value FROM meta WHERE key = 'board_seq'").rows[0];
    return row ? Number(row.value) : 0;
  }
}

function semantic(row: SessionRow): string {
  const copy = {
    ...row,
    board_seq: 0,
    clock_epoch: 0,
    last_event_at: "",
    observed_at: null,
    run_synced_at: null,
    subagents: row.subagents.map((agent) => ({
      ...agent,
      clock_epoch: 0,
      last_event_at: null,
      observed_at: null,
    })),
    subagents_cleared_at: null,
    subagents_cleared_epoch: 0,
  };
  return JSON.stringify(copy);
}

export interface IngestResult {
  accepted: number;
  changed: SessionRow[];
  closedRuns: Record<string, RunRow[]>;
  dropped: number;
  duplicates: number;
}

export interface MessageOutcome {
  message: DialogueMessage;
  previousThreadId?: string;
  replyMessage: DialogueMessage | null;
}

const REASON_LIMIT = 200;
const RECLAIM_GRACE_MS = 60_000;
// How long an unaccepted T3 "running" report holds back the next instruction for the same thread.
const T3_ACCEPT_BLOCK_MS = 120_000;

function plusMs(iso: string, ms: number): string {
  return new Date(Date.parse(iso) + ms).toISOString();
}

// One staleness predicate for heartbeat, sweep and deadline. A machine is stale at exactly
// last_heartbeat_at + machineStaleMs, so a sweep at the returned deadline always flips it.
function machineOnline(row: MachineRow, nowMs: number): boolean {
  return nowMs - Date.parse(row.last_heartbeat_at) < PERF.machineStaleMs;
}

function validBody(body: string): string {
  const trimmed = body.trim();
  if (!trimmed) throw new Error("message body is empty");
  if (trimmed.length > PERF.dialogueMessageMaxChars) throw new Error("message too long");
  return trimmed;
}

export class BoardService {
  private readonly backend: BoardBackend;
  constructor(backend: BoardBackend) {
    this.backend = backend;
  }

  private observeMachineClockDetailed(
    machineId: string,
    sentAt: string | undefined,
    receivedAt: string,
    postOrder?: PostOrder,
  ): ClockObservation | undefined {
    if (typeof sentAt !== "string" || isSentAtSkewed(sentAt, receivedAt)) return undefined;
    const sentMs = Date.parse(sentAt);
    const receivedMs = Date.parse(receivedAt);
    if (!Number.isFinite(sentMs) || !Number.isFinite(receivedMs)) return undefined;
    return this.backend.observeMachineClock(
      machineId,
      receivedMs - sentMs,
      receivedMs,
      sentMs,
      postOrder,
    );
  }

  observeMachineClock(
    machineId: string,
    sentAt: string | undefined,
    receivedAt: string,
    postOrder?: PostOrder,
  ): number | undefined {
    return this.observeMachineClockDetailed(machineId, sentAt, receivedAt, postOrder)?.offsetMs;
  }

  ingest(
    machineId: string,
    envelopes: ReturnType<typeof parseEnvelope>[],
    receivedAt = new Date().toISOString(),
    sentAt?: string,
    postOrder?: PostOrder,
  ): IngestResult {
    this.backend.metrics.ingestRequests += 1;
    if (isSentAtSkewed(sentAt, receivedAt)) {
      this.backend.metrics.droppedClockSkew += 1;
      log("warn", "dropped ingest with skewed sent_at", {
        kind: "events",
        machine_id: machineId,
      });
      return {
        accepted: 0,
        changed: [],
        closedRuns: {},
        dropped: envelopes.length,
        duplicates: 0,
      };
    }
    const clockObs = this.observeMachineClockDetailed(machineId, sentAt, receivedAt, postOrder);
    let accepted = 0;
    let dropped = 0;
    let duplicates = 0;
    const changed: SessionRow[] = [];
    const closedRuns: Record<string, RunRow[]> = {};
    const touched = new Set<string>();
    const touchedRuns = new Set<string>();
    const originals = new Map<string, SessionRow | null>();
    const working = new Map<string, SessionRow>();
    const pendingEvents = new Map<string, StoredEvent[]>();
    const pendingRuns = new Map<string, RunRow[]>();
    const seenInBatch = new Set<string>();
    const applyOptions = {
      ...(clockObs
        ? {
            clockEpoch: clockObs.clockEpoch,
            clockOffsetMs: clockObs.offsetMs,
            ...(clockObs.earlierOffsetMs !== undefined
              ? { earlierOffsetMs: clockObs.earlierOffsetMs }
              : {}),
            hasSequence: clockObs.hasSequence,
          }
        : postOrder
          ? { hasSequence: true }
          : {}),
      ...(sentAt !== undefined ? { sentAt } : {}),
    };
    for (const envelope of envelopes) {
      if (seenInBatch.has(envelope.event_id) || this.backend.hasEvent(envelope.event_id)) {
        duplicates += 1;
        continue;
      }
      seenInBatch.add(envelope.event_id);
      if (!originals.has(envelope.session_id)) {
        originals.set(envelope.session_id, this.backend.getSession(envelope.session_id));
      }
      const current =
        working.get(envelope.session_id) ?? originals.get(envelope.session_id) ?? null;
      const outcome = applyEventDetailed(current, envelope, receivedAt, machineId, applyOptions);
      if (outcome.dropReason) {
        dropped += 1;
        if (outcome.dropReason === "foreign_machine") {
          this.backend.metrics.droppedForeignMachine += 1;
          log("warn", "dropped event for active session owned by another machine", {
            event_name: envelope.event_name,
            machine_id: machineId,
            owner_machine_id: current?.machine_id ?? null,
            session_id: envelope.session_id,
          });
        } else if (outcome.dropReason === "expired") {
          this.backend.metrics.droppedExpired += 1;
        }
        continue;
      }
      accepted += 1;
      working.set(envelope.session_id, outcome.row);
      if (outcome.closedRun) {
        const list = pendingRuns.get(envelope.session_id) ?? [];
        list.push(outcome.closedRun);
        pendingRuns.set(envelope.session_id, list);
      }
      const events = pendingEvents.get(envelope.session_id) ?? [];
      events.push({
        board_seq: current?.board_seq ?? 0,
        envelope,
        machine_id: machineId,
        received_at: receivedAt,
      });
      pendingEvents.set(envelope.session_id, events);
      touched.add(envelope.session_id);
    }
    for (const sessionId of touched) {
      const original = originals.get(sessionId) ?? null;
      const candidate = working.get(sessionId);
      if (!candidate) continue;
      let eventSequence = original?.board_seq ?? 0;
      if (!original || semantic(candidate) !== semantic(original)) {
        const sequence = this.backend.nextSequence();
        candidate.board_seq = sequence;
        this.backend.putSession(candidate);
        changed.push(clone(candidate));
        eventSequence = sequence;
      } else {
        const clearedMovedForward =
          candidate.subagents_cleared_at != null &&
          candidate.subagents_cleared_at !== original.subagents_cleared_at;
        if (
          clearedMovedForward ||
          Date.parse(lastActivityAt(candidate)) - Date.parse(lastActivityAt(original)) >=
            PERF.lastSeenWriteThrottleMs
        ) {
          this.backend.putSession({ ...candidate, board_seq: original.board_seq });
          eventSequence = original.board_seq;
        }
      }
      for (const event of pendingEvents.get(sessionId) ?? []) {
        this.backend.addEvent({ ...event, board_seq: eventSequence });
      }
      for (const run of pendingRuns.get(sessionId) ?? []) {
        if (this.backend.addRun(run)) {
          const list = closedRuns[sessionId] ?? [];
          list.push(clone(run));
          closedRuns[sessionId] = list;
          touchedRuns.add(sessionId);
        }
      }
    }
    for (const sessionId of touched) {
      this.backend.deleteOldestEvents(PERF.eventsPerSessionCap, sessionId);
    }
    if (touched.size) this.backend.deleteOldestEvents(PERF.eventsGlobalCap);
    for (const sessionId of touchedRuns) {
      this.backend.deleteOldestRuns(PERF.runsPerSessionCap, sessionId);
    }
    if (touchedRuns.size) this.backend.deleteOldestRuns(PERF.runsGlobalCap);
    if (this.backend.countSessions() > PERF.sessionsGlobalCap) {
      this.backend.deleteOldestSessions(PERF.sessionsGlobalCap);
    }
    return { accepted, changed, closedRuns, dropped, duplicates };
  }

  heartbeat(
    machineId: string,
    senderVersion: string,
    spoolDepth: number,
    receivedAt = new Date().toISOString(),
    features?: string[] | null,
    sentAt?: string,
    postOrder?: PostOrder,
  ): {
    commands: PendingCommand[];
    machineTransitions: MachineRow[];
    throttled: boolean;
    transitionedThreads: string[];
  } {
    this.observeMachineClock(machineId, sentAt, receivedAt, postOrder);
    const current = this.backend.getMachine(machineId);
    // Other reports share the sequence, so the order of heartbeats is kept apart from it.
    const newest = this.backend.getHeartbeatOrder(machineId);
    const late = Boolean(
      postOrder && newest?.stream === postOrder.stream && postOrder.seq < newest.seq,
    );
    // When a newer heartbeat came already, this one proves contact, not what it says.
    const said =
      late && current !== null
        ? current
        : { features, sender_version: senderVersion, spool_depth: spoolDepth };
    const presence = this.backend.getMachinePresence(machineId);
    // Unknown presence is derived from row freshness without a report. A stale row counts as
    // offline even when presence says online, so the online push stays correct after a missed
    // sweep.
    const wasOnline =
      current !== null && machineOnline(current, Date.parse(receivedAt)) && presence !== false;
    // Missing or null features means an old sender (none enabled). Never retain stale features.
    const nextFeatures = Array.isArray(said.features) ? [...said.features] : null;
    const prevFeatures = current?.features ?? null;
    const featuresChanged = JSON.stringify(prevFeatures) !== JSON.stringify(nextFeatures);
    const spoolEmptyChanged = current !== null && current.spool_depth > 0 !== said.spool_depth > 0;
    // A write also keeps the order, so only a heartbeat without news of either can go unwritten.
    // The daemon sends one per minute.
    const throttled =
      current !== null &&
      (late || !postOrder) &&
      !featuresChanged &&
      !spoolEmptyChanged &&
      Date.parse(receivedAt) - Date.parse(current.last_heartbeat_at) <
        PERF.heartbeatWriteThrottleMs;
    if (!throttled) {
      const nextMachine: MachineRow = {
        ...(nextFeatures !== null ? { features: nextFeatures } : {}),
        last_heartbeat_at: receivedAt,
        machine_id: machineId,
        sender_version: said.sender_version,
        spool_depth: said.spool_depth,
      };
      this.backend.putMachine(nextMachine, late ? newest : (postOrder ?? null));
    }
    if (presence !== true) this.backend.setMachinePresence(machineId, true);
    // Apply this heartbeat's features before offering commands.
    const offered = this.offerCommandsInternal(machineId, receivedAt);
    const transitionedThreads = [...new Set(offered.transitioned.map((m) => m.thread_id))];
    const shouldBroadcast = !wasOnline || featuresChanged || spoolEmptyChanged;
    const row = shouldBroadcast ? this.backend.getMachine(machineId) : null;
    return {
      commands: offered.commands,
      machineTransitions: row ? [row] : [],
      throttled,
      transitionedThreads,
    };
  }

  // Flips machines persisted as online whose heartbeat is now stale to offline and returns their
  // rows. Presence lives in the backend, so a freshly woken Durable Object still reports the flip.
  // Machines with unknown presence are resolved from freshness without being reported.
  sweepMachineTransitions(nowIso: string): MachineRow[] {
    const nowMs = Date.parse(nowIso);
    const transitions: MachineRow[] = [];
    for (const row of this.backend.listMachines()) {
      const online = machineOnline(row, nowMs);
      const presence = this.backend.getMachinePresence(row.machine_id);
      if (presence === online) continue;
      this.backend.setMachinePresence(row.machine_id, online);
      if (presence === true) transitions.push(row);
    }
    return transitions;
  }

  // Earliest epoch ms at which a machine persisted as online goes stale, or null when none is.
  // Unknown machines are resolved by heartbeat or sweep, so call this after one of them.
  nextMachineStaleDeadline(): number | null {
    let deadline: number | null = null;
    for (const row of this.backend.listMachines()) {
      if (this.backend.getMachinePresence(row.machine_id) !== true) continue;
      const staleAt = Date.parse(row.last_heartbeat_at) + PERF.machineStaleMs;
      if (deadline === null || staleAt < deadline) deadline = staleAt;
    }
    return deadline;
  }

  private audit(
    messageId: string,
    actor: string,
    action: string,
    at: string,
    detail: string | null = null,
  ): void {
    this.backend.addAudit({ action, actor, at, detail, message_id: messageId });
  }

  private transition(
    message: DialogueMessage,
    status: DialogueStatus,
    actor: string,
    nowIso: string,
    changes: Partial<DialogueMessage> = {},
    detail: string | null = null,
    action: string = status,
  ): DialogueMessage {
    const next: DialogueMessage = { ...message, ...changes, status, updated_at: nowIso };
    this.backend.putMessage(next);
    this.audit(next.message_id, actor, action, nowIso, detail);
    return next;
  }

  private addReply(
    original: DialogueMessage,
    author: DialogueMessage["author"],
    body: string,
    nowIso: string,
  ): DialogueMessage {
    const reply: DialogueMessage = {
      author,
      body: truncate(body, MESSAGE_LIMIT),
      created_at: nowIso,
      expires_at: original.expires_at,
      machine_id: original.machine_id,
      message_id: newMessageId(),
      reason: null,
      reply_to: original.message_id,
      session_id: original.session_id,
      status: "answered",
      thread_id: original.thread_id,
      updated_at: nowIso,
    };
    this.backend.addMessage(reply);
    return reply;
  }

  private enforceThreadCap(threadId: string): void {
    const count = this.backend.countMessages(threadId);
    const excess = count - PERF.dialogueThreadCap;
    if (excess <= 0) return;
    const victims = this.backend
      .listMessages(threadId, count)
      .filter((message) => isTerminal(message.status))
      .slice(0, excess)
      .map((message) => message.message_id);
    if (victims.length) this.backend.deleteMessages(victims);
  }

  createMessage(
    threadId: string,
    body: string,
    nowIso = new Date().toISOString(),
  ): DialogueMessage {
    const text = validBody(body);
    let session: SessionRow | null = null;
    if (threadId !== MUSE_THREAD_ID) {
      session = this.backend.getSession(threadId);
      if (!session) throw new Error("session not found");
    }
    const message: DialogueMessage = {
      author: "pen",
      body: text,
      created_at: nowIso,
      expires_at: plusMs(nowIso, PERF.dialogueExpiryMs),
      machine_id: session?.machine_id ?? null,
      message_id: newMessageId(),
      reason: null,
      reply_to: null,
      session_id: session?.session_id ?? null,
      status: "queued",
      thread_id: threadId,
      updated_at: nowIso,
    };
    this.backend.addMessage(message);
    this.audit(message.message_id, "pen", "created", nowIso);
    this.enforceThreadCap(threadId);
    return message;
  }

  createT3Message(
    machineId: string,
    t3ThreadId: string,
    body: string,
    nowIso = new Date().toISOString(),
  ): DialogueMessage {
    const text = validBody(body);
    if (!isValidT3Id(t3ThreadId)) throw new Error("invalid dialogue body");
    const machine = this.backend.getMachine(machineId);
    if (!machine || !(machine.features ?? []).includes("t3")) {
      throw new Error("t3 not enabled on machine");
    }
    const { threads } = this.backend.listT3();
    const exists = threads.some(
      (thread) => thread.machine_id === machineId && thread.thread_id === t3ThreadId,
    );
    if (!exists) throw new Error("thread not found");
    const dialogueThread = t3DialogueThreadId(machineId, t3ThreadId);
    const message: DialogueMessage = {
      author: "pen",
      body: text,
      created_at: nowIso,
      expires_at: plusMs(nowIso, PERF.dialogueExpiryMs),
      machine_id: machineId,
      message_id: newMessageId(),
      project_id: null,
      reason: null,
      reply_to: null,
      session_id: null,
      status: "queued",
      t3_thread_id: t3ThreadId,
      thread_id: dialogueThread,
      updated_at: nowIso,
    };
    this.backend.addMessage(message);
    this.audit(message.message_id, "pen", "created", nowIso);
    this.enforceThreadCap(dialogueThread);
    return message;
  }

  createT3Start(
    machineId: string,
    projectId: string,
    body: string,
    nowIso = new Date().toISOString(),
  ): DialogueMessage {
    const text = validBody(body);
    if (!isValidT3Id(projectId)) throw new Error("invalid dialogue body");
    const machine = this.backend.getMachine(machineId);
    if (!machine || !(machine.features ?? []).includes("t3")) {
      throw new Error("t3 not enabled on machine");
    }
    const { sources } = this.backend.listT3();
    const source = sources.find((s) => s.machine_id === machineId && s.status === "ok");
    if (!source || !source.projects.some((p) => p.project_id === projectId)) {
      throw new Error("project not found");
    }
    const startThread = t3StartThreadId(machineId);
    const message: DialogueMessage = {
      author: "pen",
      body: text,
      created_at: nowIso,
      expires_at: plusMs(nowIso, PERF.dialogueExpiryMs),
      machine_id: machineId,
      message_id: newMessageId(),
      project_id: projectId,
      reason: null,
      reply_to: null,
      session_id: null,
      status: "queued",
      t3_thread_id: null,
      thread_id: startThread,
      updated_at: nowIso,
    };
    this.backend.addMessage(message);
    this.audit(message.message_id, "pen", "created", nowIso);
    this.enforceThreadCap(startThread);
    return message;
  }

  listT3Starts(limit: number): DialogueMessage[] {
    return this.backend.listMessagesByThreadPrefix(
      T3_START_PREFIX,
      Math.max(1, Math.min(PERF.dialogueThreadCap, Math.floor(limit))),
    );
  }

  listThread(threadId: string, limit: number): DialogueMessage[] {
    return this.backend.listMessages(
      threadId,
      Math.max(1, Math.min(PERF.dialogueThreadCap, Math.floor(limit))),
    );
  }

  expireMessages(machineId: string | null, nowIso = new Date().toISOString()): DialogueMessage[] {
    const now = Date.parse(nowIso);
    return this.backend
      .listMessagesByStatus(machineId, ["queued", "held_busy"])
      .filter((message) => Date.parse(message.expires_at) <= now)
      .map((message) => this.transition(message, "expired", "worker", nowIso));
  }

  private isT3Routed(message: DialogueMessage): boolean {
    return !message.session_id && Boolean(message.t3_thread_id || message.project_id);
  }

  private isLegacyNoRequeue(message: DialogueMessage): boolean {
    if (message.no_requeue) return true;
    return (
      message.session_id !== null &&
      !message.route &&
      (message.status === "delivered" || message.status === "running")
    );
  }

  // Expires queued/held/delivered messages past their deadline and times out running messages
  // across all machines without requiring a heartbeat.
  sweepDialogueDeadlines(nowIso = new Date().toISOString()): DialogueMessage[] {
    const now = Date.parse(nowIso);
    const reclaimBefore = now - (PERF.dialogueExecTimeoutMs + RECLAIM_GRACE_MS);
    const t3TimeoutBefore = now - (PERF.t3ReplyTimeoutMs + RECLAIM_GRACE_MS);
    const transitioned: DialogueMessage[] = [];
    for (const message of this.backend.listMessagesByStatuses([
      "queued",
      "held_busy",
      "delivered",
      "running",
    ])) {
      if (message.status === "queued" && message.no_requeue) {
        transitioned.push(
          this.transition(
            message,
            "failed",
            "worker",
            nowIso,
            { reason: "delivery_unknown" },
            "delivery_unknown",
          ),
        );
      } else if (message.status === "queued" || message.status === "held_busy") {
        if (Date.parse(message.expires_at) <= now) {
          transitioned.push(this.transition(message, "expired", "worker", nowIso));
        }
      } else if (message.status === "running") {
        const deadlineBefore = this.isT3Routed(message) ? t3TimeoutBefore : reclaimBefore;
        if (Date.parse(message.updated_at) < deadlineBefore) {
          const reason = this.isLegacyNoRequeue(message) ? "delivery_unknown" : "timeout";
          transitioned.push(
            this.transition(message, "failed", "worker", nowIso, { reason }, reason),
          );
        }
      } else if (message.status === "delivered") {
        if (this.isLegacyNoRequeue(message)) {
          if (Date.parse(message.updated_at) < reclaimBefore) {
            transitioned.push(
              this.transition(
                message,
                "failed",
                "worker",
                nowIso,
                { reason: "delivery_unknown" },
                "delivery_unknown",
              ),
            );
          }
        } else if (
          Date.parse(message.expires_at) <= now &&
          Date.parse(message.updated_at) < reclaimBefore
        ) {
          transitioned.push(this.transition(message, "expired", "worker", nowIso));
        }
      }
    }
    return transitioned;
  }

  nextDialogueDeadline(): number | null {
    let deadline: number | null = null;
    const consider = (ms: number): void => {
      if (!Number.isFinite(ms)) return;
      if (deadline === null || ms < deadline) deadline = ms;
    };
    for (const message of this.backend.listMessagesByStatuses([
      "queued",
      "held_busy",
      "delivered",
      "running",
    ])) {
      if (message.status === "queued" && message.no_requeue) {
        consider(Date.parse(message.updated_at));
      } else if (message.status === "queued" || message.status === "held_busy") {
        consider(Date.parse(message.expires_at));
      } else if (message.status === "running") {
        const timeoutMs = this.isT3Routed(message)
          ? PERF.t3ReplyTimeoutMs
          : PERF.dialogueExecTimeoutMs;
        consider(Date.parse(message.updated_at) + timeoutMs + RECLAIM_GRACE_MS + 1);
      } else if (message.status === "delivered") {
        const reclaimAt =
          Date.parse(message.updated_at) + PERF.dialogueExecTimeoutMs + RECLAIM_GRACE_MS + 1;
        consider(
          this.isLegacyNoRequeue(message)
            ? reclaimAt
            : Math.max(Date.parse(message.expires_at), reclaimAt),
        );
      }
    }
    return deadline;
  }

  private offerCommandsInternal(
    machineId: string,
    nowIso: string,
  ): { commands: PendingCommand[]; transitioned: DialogueMessage[] } {
    const transitioned: DialogueMessage[] = [...this.expireMessages(machineId, nowIso)];
    const now = Date.parse(nowIso);
    const reclaimBefore = now - (PERF.dialogueExecTimeoutMs + RECLAIM_GRACE_MS);
    const machine = this.backend.getMachine(machineId);
    const supportsT3 = (machine?.features ?? []).includes("t3");

    const blockKey = (message: DialogueMessage): string | null => {
      if (message.session_id) return `session:${message.session_id}`;
      if (message.t3_thread_id) return `t3:${message.t3_thread_id}`;
      return message.project_id ? `t3-start:${message.machine_id ?? ""}` : null;
    };

    // A session or T3 target is blocked once it has a command in flight or its oldest waiting
    // message is not yet eligible, so each target receives its messages in order.
    // T3 Code queues instructions itself, so once the sender reports that T3 accepted the
    // instruction (or after a short acceptance grace if that report was lost), the next
    // instruction for that thread may be offered.
    const blocked = new Set<string>();
    for (const message of this.backend.listMessagesByStatus(machineId, ["delivered", "running"])) {
      if (message.status === "running" && this.isT3Routed(message)) {
        if (now - Date.parse(message.updated_at) > PERF.t3ReplyTimeoutMs + RECLAIM_GRACE_MS) {
          transitioned.push(
            this.transition(message, "failed", "worker", nowIso, { reason: "timeout" }, "timeout"),
          );
        } else if (
          !message.t3_accepted_at &&
          now - Date.parse(message.updated_at) < T3_ACCEPT_BLOCK_MS
        ) {
          const key = blockKey(message);
          if (key) blocked.add(key);
        }
        continue;
      }
      if (Date.parse(message.updated_at) < reclaimBefore) {
        if (this.isLegacyNoRequeue(message)) {
          transitioned.push(
            this.transition(
              message,
              "failed",
              "worker",
              nowIso,
              { reason: "delivery_unknown", route: "cli" },
              "delivery_unknown",
            ),
          );
        } else if (message.status === "running") {
          transitioned.push(
            this.transition(message, "failed", "worker", nowIso, { reason: "timeout" }, "timeout"),
          );
        } else if (Date.parse(message.expires_at) <= now) {
          transitioned.push(this.transition(message, "expired", "worker", nowIso));
        } else {
          transitioned.push(
            this.transition(message, "queued", "worker", nowIso, {}, null, "reclaimed"),
          );
        }
      } else {
        const key = blockKey(message);
        if (key) blocked.add(key);
      }
    }
    const commands: PendingCommand[] = [];
    for (const message of this.backend.listMessagesByStatus(machineId, ["queued", "held_busy"])) {
      if (Date.parse(message.expires_at) <= now) continue;

      // Never automatically re-offer a legacy 5eb92c6 delivered message that was reclaimed before upgrade.
      if (message.status === "queued" && message.no_requeue) {
        transitioned.push(
          this.transition(
            message,
            "failed",
            "worker",
            nowIso,
            { reason: "delivery_unknown" },
            "delivery_unknown",
          ),
        );
        continue;
      }

      // Never re-offer a T3 message that already reached "running" before a rollback reclaimed it.
      if (
        message.route === "t3" &&
        message.status === "queued" &&
        this.backend.listAudit(message.message_id).some((entry) => entry.action === "running")
      ) {
        transitioned.push(
          this.transition(
            message,
            "failed",
            "worker",
            nowIso,
            { reason: "delivery_unknown" },
            "delivery_unknown",
          ),
        );
        continue;
      }

      // Direct T3 thread message (t3_send)
      if (!message.session_id && message.t3_thread_id) {
        if (!supportsT3) continue;
        const key = blockKey(message);
        if (!key || blocked.has(key)) continue;
        blocked.add(key);
        transitioned.push(
          this.transition(
            message,
            "delivered",
            machineId,
            nowIso,
            { reason: null, route: "t3" },
            null,
            "offered",
          ),
        );
        commands.push({
          body: message.body,
          kind: "t3_send",
          message_id: message.message_id,
          thread_id: message.t3_thread_id,
        });
        continue;
      }

      // New T3 thread start (t3_start)
      if (!message.session_id && message.project_id) {
        if (!supportsT3) continue;
        const key = blockKey(message);
        if (!key || blocked.has(key)) continue;
        blocked.add(key);
        transitioned.push(
          this.transition(
            message,
            "delivered",
            machineId,
            nowIso,
            { reason: null, route: "t3" },
            null,
            "offered",
          ),
        );
        commands.push({
          body: message.body,
          kind: "t3_start",
          message_id: message.message_id,
          project_id: message.project_id,
        });
        continue;
      }

      // Session command
      const sessionId = message.session_id;
      if (!sessionId) continue;
      const session = this.backend.getSession(sessionId);
      if (!session) {
        transitioned.push(
          this.transition(
            message,
            "failed",
            "worker",
            nowIso,
            { reason: "session_not_found" },
            "session_not_found",
          ),
        );
        continue;
      }
      if (session.machine_id !== machineId) {
        transitioned.push(
          this.transition(
            message,
            "failed",
            "worker",
            nowIso,
            { reason: "session_moved" },
            "session_moved",
          ),
        );
        continue;
      }
      // Resuming the session on the command line would run it beside its thread, and nobody chose
      // that thread as the target.
      if (supportsT3 && !message.route && inT3Thread(session)) {
        const reason = "in_t3_thread";
        transitioned.push(this.transition(message, "failed", "worker", nowIso, { reason }, reason));
        continue;
      }

      const key = blockKey(message);
      if (!key || blocked.has(key)) continue;
      blocked.add(key);
      if (message.status === "held_busy") {
        const sessionMoved = session.board_seq > (message.last_offer_seq ?? -1);
        const retryDue = now - Date.parse(message.updated_at) >= PERF.dialogueHeldRetryMs;
        if (!sessionMoved && !retryDue) continue;
      }
      transitioned.push(
        this.transition(
          message,
          "delivered",
          machineId,
          nowIso,
          { reason: null, route: "cli" },
          null,
          "offered",
        ),
      );
      commands.push({
        body: message.body,
        cli: session.cli,
        cwd: session.cwd,
        message_id: message.message_id,
        session_id: sessionId,
      });
    }
    return { commands, transitioned };
  }

  offerCommands(machineId: string, nowIso = new Date().toISOString()): PendingCommand[] {
    return this.offerCommandsInternal(machineId, nowIso).commands;
  }

  reportResult(
    machineId: string,
    messageId: string,
    result: CommandResult,
    nowIso = new Date().toISOString(),
  ): MessageOutcome {
    const message = this.backend.getMessage(messageId);
    if (!message) throw new Error("message not found");
    if (message.machine_id !== machineId) throw new Error("message belongs to another machine");
    // The machine may report on a T3 instruction that went back to the queue because an earlier
    // report was lost, or a legacy 5eb92c6 instruction reclaimed before upgrade.
    const requeued =
      message.status === "queued" && (message.route === "t3" || Boolean(message.no_requeue));
    const inFlight = message.status === "delivered" || message.status === "running" || requeued;
    const attachThread = (): { changes: Partial<DialogueMessage>; previousThreadId?: string } => {
      if (typeof result.thread_id !== "string" || !isValidT3Id(result.thread_id)) {
        return { changes: {} };
      }
      const changes: Partial<DialogueMessage> = {};
      let previousThreadId: string | undefined;
      if (!message.t3_thread_id) {
        changes.t3_thread_id = result.thread_id;
      }
      if (message.thread_id.startsWith(T3_START_PREFIX)) {
        previousThreadId = message.thread_id;
        changes.thread_id = t3DialogueThreadId(machineId, result.thread_id);
        changes.t3_thread_id = result.thread_id;
      }
      return previousThreadId ? { changes, previousThreadId } : { changes };
    };
    if (result.status === "running") {
      const canAttachThread =
        message.status === "running" &&
        !message.t3_thread_id &&
        typeof result.thread_id === "string" &&
        isValidT3Id(result.thread_id);
      const canAccept =
        message.status === "running" && !message.t3_accepted_at && result.accepted === true;
      if (
        message.status === "running" &&
        Boolean(message.t3_accepted_at) &&
        result.accepted === true &&
        !canAttachThread
      ) {
        return { message, replyMessage: null };
      }
      if (message.status === "delivered" || requeued || canAttachThread || canAccept) {
        const { changes, previousThreadId } = attachThread();
        if (result.accepted === true && !message.t3_accepted_at) {
          changes.t3_accepted_at = nowIso;
        }
        const action = canAttachThread ? "thread_assigned" : canAccept ? "accepted" : "running";
        const updated = this.transition(
          message,
          "running",
          machineId,
          nowIso,
          changes,
          result.thread_id ?? null,
          action,
        );
        if (previousThreadId) this.enforceThreadCap(updated.thread_id);
        return {
          message: updated,
          ...(previousThreadId ? { previousThreadId } : {}),
          replyMessage: null,
        };
      }
    }
    if (result.status === "answered" && inFlight) {
      const { changes, previousThreadId } = attachThread();
      const answered = this.transition(message, "answered", machineId, nowIso, {
        ...changes,
        reason: null,
      });
      const replyMessage = this.addReply(answered, "agent", result.reply ?? "", nowIso);
      this.enforceThreadCap(answered.thread_id);
      return {
        message: answered,
        ...(previousThreadId ? { previousThreadId } : {}),
        replyMessage,
      };
    }
    if (result.status === "held_busy" && inFlight) {
      const reason = truncate(result.reason ?? "busy", REASON_LIMIT);
      const session = message.session_id ? this.backend.getSession(message.session_id) : null;
      const held = this.transition(
        message,
        "held_busy",
        machineId,
        nowIso,
        {
          last_offer_seq: session?.board_seq ?? null,
          ...(message.no_requeue ? { no_requeue: false } : {}),
          reason,
        },
        reason,
      );
      return { message: held, replyMessage: null };
    }
    if (result.status === "failed" && inFlight) {
      const { changes, previousThreadId } = attachThread();
      const reason = truncate(result.reason ?? "failed", REASON_LIMIT);
      const failed = this.transition(
        message,
        "failed",
        machineId,
        nowIso,
        { ...changes, reason },
        reason,
      );
      if (previousThreadId) this.enforceThreadCap(failed.thread_id);
      return {
        message: failed,
        ...(previousThreadId ? { previousThreadId } : {}),
        replyMessage: null,
      };
    }
    throw new Error("invalid transition");
  }

  museInbox(nowIso = new Date().toISOString()): DialogueMessage[] {
    this.expireMessages(null, nowIso);
    return this.backend
      .listMessagesByStatus(null, ["queued"])
      .filter((message) => message.thread_id === MUSE_THREAD_ID && message.author === "pen");
  }

  museReply(messageId: string, body: string, nowIso = new Date().toISOString()): MessageOutcome {
    const text = validBody(body);
    this.expireMessages(null, nowIso);
    const original = this.backend.getMessage(messageId);
    if (!original || original.thread_id !== MUSE_THREAD_ID) throw new Error("message not found");
    if (original.author !== "pen" || original.status !== "queued") {
      throw new Error("invalid transition");
    }
    const replyMessage = this.addReply(original, "muse", text, nowIso);
    this.audit(replyMessage.message_id, "muse", "replied", nowIso);
    const message = this.transition(original, "answered", "muse", nowIso);
    this.enforceThreadCap(MUSE_THREAD_ID);
    return { message, replyMessage };
  }

  getSession(sessionId: string): SessionRow | null {
    return this.backend.getSession(sessionId);
  }

  listBoardSessions(machineId?: string): SessionRow[] {
    return this.backend.listBoardSessions(machineId);
  }

  listRuns(options: ListRunsOptions): ListRunsResult {
    const limit = Math.max(1, Math.min(PERF.runsMaxLimit, Math.floor(options.limit)));
    return this.backend.listRuns({
      limit,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      ...(options.since ? { since: options.since } : {}),
    });
  }

  listSessions(machineId: string | undefined, limit: number, offset: number): SessionRow[] {
    return this.backend.listSessions(machineId, limit, offset);
  }

  listMachines(): MachineRow[] {
    return this.backend.listMachines();
  }

  listPulls(): PullRequestRow[] {
    return this.backend.listPulls();
  }

  putPulls(
    machineId: string,
    pulls: PullRequestRow[],
  ): { changed: boolean; pulls: PullRequestRow[] } {
    const changed = this.backend.putPulls(machineId, pulls);
    return { changed, pulls: changed ? this.backend.listPulls() : [] };
  }

  ingestQueues(machineId: string, payload: QueueIngestPayload): QueuePutResult {
    if (payload.skewed) {
      this.backend.metrics.droppedClockSkew += 1;
      log("warn", "dropped report with skewed sent_at", {
        kind: "queues",
        machine_id: machineId,
      });
      return { changed: [], observed: [] };
    }
    return this.backend.putQueueData(machineId, payload);
  }

  listQueueSources(): QueueSourceRow[] {
    return this.backend.listQueueSources();
  }

  listQueueJobs(options: ListQueueJobsOptions): QueueJobRow[] {
    const limit = Math.max(1, Math.min(PERF.queueJobsMaxLimit, Math.floor(options.limit)));
    return this.backend.listQueueJobs({
      limit,
      ...(options.machineId ? { machineId: options.machineId } : {}),
      ...(options.sourceId ? { sourceId: options.sourceId } : {}),
    });
  }

  queueStats(hours: number, nowIso = new Date().toISOString()): QueueStats {
    const safeHours = hours === 168 || hours === 720 ? hours : 24;
    return this.backend.queueStats(safeHours, nowIso);
  }

  ingestT3(
    machineId: string,
    source: T3SourceRow,
    threads: T3ThreadRow[],
    rawTimesByThread?: Record<string, T3RawTimes>,
    skewed = false,
    postOrder?: PostOrder,
  ): {
    changed: boolean;
    observed: T3ObservedNotice | null;
    sources: T3SourceRow[];
    threads: T3ThreadRow[];
  } {
    if (skewed) {
      this.backend.metrics.droppedClockSkew += 1;
      log("warn", "dropped report with skewed sent_at", {
        kind: "t3",
        machine_id: machineId,
      });
      return { changed: false, observed: null, sources: [], threads: [] };
    }
    const result = this.backend.putT3Data(machineId, source, threads, rawTimesByThread, postOrder);
    return {
      changed: result.changed,
      observed: result.observed,
      sources: result.changed ? [{ ...source, machine_id: machineId }] : [],
      threads: result.changed ? threads.map((t) => ({ ...t, machine_id: machineId })) : [],
    };
  }

  listT3(): { sources: T3SourceRow[]; threads: T3ThreadRow[] } {
    return this.backend.listT3();
  }

  recentEvents(sessionId: string, limit: number): StoredEvent[] {
    return this.backend.listEvents(sessionId, limit);
  }

  resync(
    since: number,
    nowIso = new Date().toISOString(),
  ): {
    machines: MachineRow[];
    pulls: PullRequestRow[];
    queues: QueueSourceRow[];
    sequence: number;
    server_time: string;
    sessions: SessionRow[];
    t3: { sources: T3SourceRow[]; threads: T3ThreadRow[] };
  } {
    return {
      machines: this.backend.listMachines(),
      pulls: this.backend.listPulls(),
      queues: this.backend.listQueueSources(),
      sequence: this.backend.sequence(),
      server_time: nowIso,
      sessions: this.backend.listSessionsSince(since),
      t3: this.backend.listT3(),
    };
  }

  prune(
    now = new Date(),
    eventRetentionDays: number = PERF.eventRetentionDays,
    sessionRetentionDays: number = PERF.sessionRetentionDays,
  ): PruneCounts {
    this.sweepDialogueDeadlines(now.toISOString());
    const eventCutoff = new Date(
      now.getTime() - eventRetentionDays * 24 * 60 * 60 * 1000,
    ).toISOString();
    const endedCutoff = new Date(
      now.getTime() - sessionRetentionDays * 24 * 60 * 60 * 1000,
    ).toISOString();
    return this.backend.prune(eventCutoff, endedCutoff);
  }

  metrics(): StoreMetrics & {
    events: number;
    normalizer_version: number;
    sequence: number;
    sessions: number;
  } {
    return {
      ...this.backend.metrics,
      events: this.backend.countEvents(),
      normalizer_version: NORMALIZER_VERSION,
      sequence: this.backend.sequence(),
      sessions: this.backend.countSessions(),
    };
  }

  seedSession(row: SessionRow): void {
    this.backend.putSession(row);
  }

  seedMachine(row: MachineRow): void {
    this.backend.putMachine(row);
    this.backend.clearMachinePresence(row.machine_id);
  }
}
