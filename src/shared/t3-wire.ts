import type { RepoRef } from "./envelope.js";
import {
  ID_LIMIT,
  PATH_LIMIT,
  SHORT_FIELD_LIMIT,
  T3_ID_LIMIT,
  TITLE_LIMIT,
  truncate,
} from "./limits.js";
import { type PostOrder, alignClockTime, isSentAtSkewed, parsePostOrder } from "./normalizer.js";
import { PERF } from "./perf.js";
import type {
  T3ProjectRow,
  T3SourceRow,
  T3SourceStatus,
  T3ThreadRow,
  T3ThreadState,
} from "./t3.js";

export const T3_LINK_PREFIX = "https://app.t3.codes/";
export const T3_START_PREFIX = "t3-start:";

export function t3DialogueThreadId(machineId: string, threadId: string): string {
  return `t3:${machineId}:${threadId}`;
}

export function t3StartThreadId(machineId: string): string {
  return `${T3_START_PREFIX}${machineId}`;
}

export function isValidT3Id(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > T3_ID_LIMIT) {
    return false;
  }
  if (value.startsWith("-")) return false;
  return !/[\s\r\n\0]/.test(value);
}

export function sanitizeT3Link(value: unknown): string | null {
  if (typeof value !== "string" || !value.startsWith(T3_LINK_PREFIX)) return null;
  if (value.length > 512 || /[\s\r\n\0]/.test(value)) return null;
  return value;
}

const VALID_STATES = new Set<T3ThreadState>(["failed", "idle", "running", "unknown", "waiting"]);
const VALID_SOURCE_STATUSES = new Set<T3SourceStatus>(["disabled", "ok", "unavailable"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function safeStr(value: unknown, maxLen: number): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLen) return null;
  if (/[\r\n\0]/.test(value)) return null;
  return value;
}

function parseOptionalRepo(value: unknown): RepoRef | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) return null;
  const name = safeStr(value.name, ID_LIMIT);
  if (!name || typeof value.worktree !== "boolean") return null;
  let branch: string | null = null;
  if (value.branch !== undefined && value.branch !== null) {
    const b = safeStr(value.branch, ID_LIMIT);
    if (!b) return null;
    branch = b;
  }
  let host: string | null = null;
  if (value.host !== undefined && value.host !== null) {
    const h = safeStr(value.host, ID_LIMIT);
    if (!h || /[\s@/:]/.test(h)) return null;
    host = h;
  }
  let slug: string | null = null;
  if (value.slug !== undefined && value.slug !== null) {
    const s = safeStr(value.slug, ID_LIMIT);
    if (!s || /[\s@:]/.test(s) || !s.includes("/")) return null;
    slug = s;
  }
  return { branch, host, name, slug, worktree: value.worktree };
}

function alignOptionalIso(
  value: unknown,
  receivedAt: string,
  sentAt: string | undefined,
  clockOffsetMs?: number,
): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return null;
  return alignClockTime(value, receivedAt, sentAt, clockOffsetMs);
}

function rawOptionalIso(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

export interface T3RawTimes {
  running_since: string | null;
  updated_at: string | null;
  waiting_since: string | null;
}

export interface T3IngestPayload {
  expired: boolean;
  postOrder?: PostOrder;
  rawTimesByThread: Record<string, T3RawTimes>;
  skewed?: boolean;
  source: T3SourceRow;
  threads: T3ThreadRow[];
}

export function parseT3IngestBody(
  body: unknown,
  machineId: string,
  receivedAt: string,
  clockOffsetMs?: number,
): T3IngestPayload {
  if (!isRecord(body)) throw new Error("t3 ingest body must be an object");
  const postOrder = parsePostOrder(body);
  const sentAt =
    typeof body.sent_at === "string" && body.sent_at.length <= ID_LIMIT ? body.sent_at : undefined;
  if (isSentAtSkewed(sentAt, receivedAt)) {
    return {
      expired: false,
      ...(postOrder ? { postOrder } : {}),
      rawTimesByThread: {},
      skewed: true,
      source: {
        machine_id: machineId,
        observed_at: receivedAt,
        projects: [],
        status: "ok",
      },
      threads: [],
    };
  }
  if (!isRecord(body.source)) throw new Error("t3 source must be an object");
  const status = body.source.status;
  if (typeof status !== "string" || !VALID_SOURCE_STATUSES.has(status as T3SourceStatus)) {
    throw new Error("t3 source status is invalid");
  }
  const observedAt =
    alignOptionalIso(body.source.observed_at, receivedAt, sentAt, clockOffsetMs) ?? receivedAt;
  const rawProjects = Array.isArray(body.source.projects) ? body.source.projects : [];
  if (rawProjects.length > PERF.t3MaxProjects) {
    throw new Error("t3 projects exceeds limit");
  }
  const projects: T3ProjectRow[] = [];
  const seenProjects = new Set<string>();
  for (const item of rawProjects) {
    if (!isRecord(item)) throw new Error("t3 project must be an object");
    if (!isValidT3Id(item.project_id)) throw new Error("t3 project_id is invalid");
    const name = typeof item.name === "string" ? truncate(item.name.trim(), TITLE_LIMIT) : "";
    if (!name || /[\r\n\0]/.test(name)) throw new Error("t3 project name is invalid");
    if (!seenProjects.has(item.project_id)) {
      seenProjects.add(item.project_id);
      projects.push({ name, project_id: item.project_id });
    }
  }

  const rawThreads = Array.isArray(body.threads) ? body.threads : [];
  if (rawThreads.length > PERF.t3MaxThreadsPerMachine) {
    throw new Error("t3 threads exceeds limit");
  }
  const threads: T3ThreadRow[] = [];
  const rawTimesByThread: Record<string, T3RawTimes> = {};
  const seenThreads = new Set<string>();
  for (const item of rawThreads) {
    if (!isRecord(item)) throw new Error("t3 thread must be an object");
    if ("messages" in item && item.messages !== undefined) {
      throw new Error("t3 thread messages are not accepted");
    }
    if (!isValidT3Id(item.thread_id) || !isValidT3Id(item.project_id)) {
      throw new Error("t3 thread_id or project_id is invalid");
    }
    if (seenThreads.has(item.thread_id)) continue;
    seenThreads.add(item.thread_id);
    if (typeof item.state !== "string" || !VALID_STATES.has(item.state as T3ThreadState)) {
      throw new Error("t3 thread state is invalid");
    }
    const provider = safeStr(item.provider, 64) ?? "unknown";
    const model =
      item.model === null || item.model === undefined
        ? null
        : safeStr(item.model, SHORT_FIELD_LIMIT);
    const parentId =
      item.parent_thread_id === null || item.parent_thread_id === undefined
        ? null
        : isValidT3Id(item.parent_thread_id)
          ? item.parent_thread_id
          : null;
    const cwd = item.cwd === null || item.cwd === undefined ? null : safeStr(item.cwd, PATH_LIMIT);
    const updatedAt =
      alignOptionalIso(item.updated_at, receivedAt, sentAt, clockOffsetMs) ?? observedAt;
    const runningSince = alignOptionalIso(item.running_since, receivedAt, sentAt, clockOffsetMs);
    const waitingSince = alignOptionalIso(item.waiting_since, receivedAt, sentAt, clockOffsetMs);
    rawTimesByThread[item.thread_id] = {
      running_since: rawOptionalIso(item.running_since),
      updated_at: rawOptionalIso(item.updated_at),
      waiting_since: rawOptionalIso(item.waiting_since),
    };
    const title = typeof item.title === "string" ? truncate(item.title, TITLE_LIMIT) : "";
    threads.push({
      cwd,
      link: sanitizeT3Link(item.link),
      machine_id: machineId,
      model,
      parent_thread_id: parentId,
      project_id: item.project_id,
      provider,
      repo: parseOptionalRepo(item.repo),
      running_since: runningSince,
      settled: Boolean(item.settled),
      state: item.state as T3ThreadState,
      thread_id: item.thread_id,
      title,
      updated_at: updatedAt,
      waiting_since: waitingSince,
    });
  }

  const receivedMs = Date.parse(receivedAt);
  const observedMs = Date.parse(observedAt);
  const expired =
    Number.isFinite(receivedMs) &&
    Number.isFinite(observedMs) &&
    observedMs < receivedMs - PERF.sessionRetentionDays * 24 * 60 * 60 * 1000;

  return {
    expired,
    ...(postOrder ? { postOrder } : {}),
    rawTimesByThread,
    source: {
      machine_id: machineId,
      observed_at: observedAt,
      projects,
      status: status as T3SourceStatus,
    },
    threads,
  };
}

export function t3ThreadSemantic(thread: T3ThreadRow, rawTimes?: T3RawTimes): string {
  return JSON.stringify({
    ...thread,
    running_since: rawTimes
      ? rawTimes.running_since
      : thread.running_since
        ? thread.running_since.slice(0, 19)
        : null,
    updated_at: rawTimes ? (rawTimes.updated_at ?? "") : thread.updated_at.slice(0, 19),
    waiting_since: rawTimes
      ? rawTimes.waiting_since
      : thread.waiting_since
        ? thread.waiting_since.slice(0, 19)
        : null,
  });
}

export function t3Semantic(
  source: T3SourceRow,
  threads: T3ThreadRow[],
  rawTimesByThread?: Record<string, T3RawTimes>,
): string {
  const sortedThreads = [...threads]
    .sort((a, b) => a.thread_id.localeCompare(b.thread_id))
    .map((t) => t3ThreadSemantic(t, rawTimesByThread?.[t.thread_id]));
  return JSON.stringify({
    source: { ...source, observed_at: "" },
    threads: sortedThreads,
  });
}
