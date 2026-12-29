import type {
  Attention,
  AttentionEvidence,
  BackgroundTask,
  EventEnvelope,
  RepoRef,
  RunOutcome,
  RunRow,
  RunStartBasis,
  RunState,
  RunWait,
  SessionRow,
  SessionWaiter,
  SubagentInfo,
  WaitKind,
} from "./envelope.js";
import {
  ID_LIMIT,
  MAX_RUNNING_SUBAGENTS,
  MAX_RUN_WAITS,
  MAX_STOPPED_SUBAGENTS,
  MAX_WAITERS,
  MESSAGE_LIMIT,
  PROMPT_LIMIT,
  TITLE_LIMIT,
  truncate,
} from "./limits.js";
import { PERF } from "./perf.js";
import { STALE_MS, lastActivityAt } from "./status.js";

export const NORMALIZER_VERSION = 2;

const STATE_CHANGING = new Set([
  "Elicitation",
  "ElicitationResult",
  "Interrupt",
  "Notification",
  "PermissionDenied",
  "PermissionRequest",
  "SessionEnd",
  "SessionStart",
  "Stop",
  "StopFailure",
  "SubagentStart",
  "SubagentStop",
  "UserPromptSubmit",
]);

const INPUT_WAIT_TOOLS = new Set(["AskUserQuestion", "ExitPlanMode", "request_user_input"]);

export function isStateChanging(eventName: string): boolean {
  return STATE_CHANGING.has(eventName);
}

export function isInputWaitTool(toolName: string | undefined): boolean {
  return typeof toolName === "string" && INPUT_WAIT_TOOLS.has(toolName);
}

export interface PostOrder {
  seq: number;
  stream: string;
}

export function parsePostOrder(body: Record<string, unknown>): PostOrder | undefined {
  const stream = body.stream;
  const seq = body.seq;
  if (
    typeof stream !== "string" ||
    stream.length === 0 ||
    stream.length > ID_LIMIT ||
    /[\r\n\0]/.test(stream)
  ) {
    return undefined;
  }
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) {
    return undefined;
  }
  return { seq, stream };
}

export interface ApplyEventOptions {
  clockEpoch?: number;
  clockOffsetMs?: number;
  // The offset before the clock was last set back.
  earlierOffsetMs?: number;
  hasSequence?: boolean;
  retentionDays?: number;
  sentAt?: string;
}

export type EventDropReason = "clock_skew" | "expired" | "foreign_machine";

// A clock that goes back less than this counts as jitter.
export const CLOCK_STEP_BACK_TOLERANCE_MS = 1_000;

export const MAX_SENT_AT_SKEW_MS = 24 * 60 * 60 * 1000;

export function isSentAtSkewed(sentAt: string | undefined, receivedAt: string): boolean {
  if (typeof sentAt !== "string") return false;
  const sentMs = Date.parse(sentAt);
  const receivedMs = Date.parse(receivedAt);
  if (!Number.isFinite(sentMs) || !Number.isFinite(receivedMs)) return false;
  return Math.abs(receivedMs - sentMs) > MAX_SENT_AT_SKEW_MS;
}

export interface ApplyEventOutcome {
  closedRun: RunRow | null;
  dropReason?: EventDropReason;
  ignored: boolean;
  row: SessionRow;
}

export function alignClockTime(
  occurredAt: string,
  receivedAt: string,
  sentAt?: string,
  clockOffsetMs?: number,
): string | null {
  const receivedMs = Date.parse(receivedAt);
  const occurredMs = Date.parse(occurredAt);
  if (!Number.isFinite(receivedMs) || !Number.isFinite(occurredMs)) return null;
  if (isSentAtSkewed(sentAt, receivedAt)) return null;
  let alignedMs = occurredMs;
  if (clockOffsetMs !== undefined && Number.isFinite(clockOffsetMs)) {
    alignedMs = occurredMs + clockOffsetMs;
  } else if (typeof sentAt === "string") {
    const sentMs = Date.parse(sentAt);
    if (Number.isFinite(sentMs)) {
      alignedMs = occurredMs + (receivedMs - sentMs);
    }
  }
  if (!Number.isFinite(alignedMs)) return null;
  if (alignedMs > receivedMs) alignedMs = receivedMs;
  return new Date(alignedMs).toISOString();
}

export function alignEventTime(
  occurredAt: string,
  receivedAt: string,
  sentAt?: string,
  retentionDays: number = PERF.eventRetentionDays,
  clockOffsetMs?: number,
): string | null {
  const receivedMs = Date.parse(receivedAt);
  if (!Number.isFinite(receivedMs)) return receivedAt;
  const occurredMs = Date.parse(occurredAt);
  if (!Number.isFinite(occurredMs)) return receivedAt;
  const aligned = alignClockTime(occurredAt, receivedAt, sentAt, clockOffsetMs);
  if (aligned === null) return null;
  const alignedMs = Date.parse(aligned);
  const retentionCutoffMs = receivedMs - retentionDays * 24 * 60 * 60 * 1000;
  if (!Number.isFinite(alignedMs) || alignedMs < retentionCutoffMs) {
    return null;
  }
  return aligned;
}

function maxIso(a: string | null | undefined, b: string): string {
  if (!a) return b;
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (!Number.isFinite(aMs)) return b;
  if (!Number.isFinite(bMs)) return a;
  return bMs > aMs ? b : a;
}

function minIso(a: string, b: string): string {
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (!Number.isFinite(aMs)) return b;
  if (!Number.isFinite(bMs)) return a;
  return bMs < aMs ? b : a;
}

interface StaleClockContext {
  epoch: number;
  hasSequence: boolean;
  sentAt?: string | undefined;
}

function isStaleByClock(
  occurredAt: string,
  lastObservedAt: string | null | undefined,
  lastEpoch: number | undefined,
  ctx: StaleClockContext,
): boolean {
  if (!lastObservedAt) return false;
  // Times read before and after the clock was set back do not compare.
  if (ctx.hasSequence && ctx.epoch !== (lastEpoch ?? 0)) return ctx.epoch < (lastEpoch ?? 0);
  const occurredMs = Date.parse(occurredAt);
  const lastMs = Date.parse(lastObservedAt);
  if (!Number.isFinite(occurredMs) || !Number.isFinite(lastMs)) return false;
  if (occurredMs >= lastMs) return false;
  if (ctx.hasSequence) return true;
  // Legacy senders without daemon sequence numbers: infer a backwards clock step when the
  // current send clock (sent_at) is earlier than the previously applied raw occurred_at.
  if (typeof ctx.sentAt === "string") {
    const sentMs = Date.parse(ctx.sentAt);
    if (Number.isFinite(sentMs) && sentMs < lastMs) return false;
  }
  return true;
}

// Moves the time an agent was last heard to this event. Callers have ruled out older events.
function heardAt(
  agent: SubagentInfo | undefined,
  occurredAt: string | undefined,
  ctx: StaleClockContext,
): Pick<SubagentInfo, "clock_epoch" | "observed_at"> {
  if (occurredAt === undefined || !Number.isFinite(Date.parse(occurredAt))) {
    return { observed_at: agent?.observed_at ?? null };
  }
  return { ...(ctx.epoch > 0 ? { clock_epoch: ctx.epoch } : {}), observed_at: occurredAt };
}

// A report can carry events from before the clock was set back. They lie after its own send time.
function readBeforeStep(occurredAt: string, options: ApplyEventOptions): boolean {
  if (!options.hasSequence || !options.clockEpoch || options.sentAt === undefined) return false;
  return Date.parse(occurredAt) > Date.parse(options.sentAt) + CLOCK_STEP_BACK_TOLERANCE_MS;
}

function makeRunId(sessionId: string, eventId: string): string {
  return `${sessionId}:${eventId}`;
}

function cloneRepo(repo: RepoRef | null | undefined): RepoRef | null {
  return repo ? { ...repo } : null;
}

function cloneWaits(waits: RunWait[] | undefined): RunWait[] {
  return Array.isArray(waits) ? waits.map((wait) => ({ ...wait })) : [];
}

function cloneRunState(run: RunState | null | undefined): RunState | null {
  if (!run) return null;
  return {
    prompt: run.prompt,
    run_id: run.run_id,
    start_basis: run.start_basis,
    started_at: run.started_at,
    subagents_started: run.subagents_started,
    tool_pulses: run.tool_pulses,
    turn_id: run.turn_id,
    waits: cloneWaits(run.waits),
  };
}

function cloneRunRow(run: RunRow | null | undefined): RunRow | null {
  if (!run) return null;
  return {
    cli: run.cli,
    cwd: run.cwd,
    ended_at: run.ended_at,
    machine_id: run.machine_id,
    outcome: run.outcome,
    prompt: run.prompt,
    repo: cloneRepo(run.repo),
    run_id: run.run_id,
    session_id: run.session_id,
    start_basis: run.start_basis,
    started_at: run.started_at,
    subagents_started: run.subagents_started,
    title: run.title,
    tool_pulses: run.tool_pulses,
    turn_id: run.turn_id,
    waits: cloneWaits(run.waits),
  };
}

function hydrateSubagent(raw: Partial<SubagentInfo>): SubagentInfo {
  const info: SubagentInfo = {
    agent_id: raw.agent_id ?? "unknown",
    agent_type: raw.agent_type ?? "unknown",
    last_event_at: raw.last_event_at ?? null,
    last_tool: raw.last_tool ?? null,
    started_at: raw.started_at ?? null,
    status: raw.status === "stopped" ? "stopped" : "running",
    stop_basis: raw.stop_basis ?? null,
    stopped_at: raw.stopped_at ?? null,
  };
  if (raw.observed_at !== undefined) info.observed_at = raw.observed_at;
  if (raw.clock_epoch) info.clock_epoch = raw.clock_epoch;
  return info;
}

const VALID_WAIT_KINDS = new Set<WaitKind>(["elicitation", "needs_approval", "needs_input"]);

function normalizeWaiters(waiters: SessionWaiter[]): SessionWaiter[] {
  const byActor = new Map<string | null, SessionWaiter>();
  for (const w of waiters) {
    if (!VALID_WAIT_KINDS.has(w.kind)) continue;
    const actor = w.agent_id ?? null;
    byActor.set(actor, {
      agent_id: actor,
      at: w.at,
      event_name: w.event_name,
      kind: w.kind,
      tool_name: w.tool_name ?? null,
    });
  }
  const sorted = [...byActor.values()].sort((a, b) => {
    const aMs = Date.parse(a.at);
    const bMs = Date.parse(b.at);
    if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) return aMs - bMs;
    return a.at.localeCompare(b.at);
  });
  return sorted.length > MAX_WAITERS ? sorted.slice(-MAX_WAITERS) : sorted;
}

function evidenceFromWaiter(waiter: SessionWaiter): AttentionEvidence {
  return {
    agent_id: waiter.agent_id,
    at: waiter.at,
    event_name: waiter.event_name,
    tool_name: waiter.tool_name,
  };
}

function syncAttentionFromWaiters(row: SessionRow): void {
  const normalized = normalizeWaiters(row.waiters ?? []);
  row.waiters = normalized;
  const oldest = normalized[0];
  if (oldest) {
    row.attention = oldest.kind;
    row.attention_evidence = evidenceFromWaiter(oldest);
  } else {
    row.attention = "none";
    row.attention_evidence = null;
  }
}

export function hydrateSessionRow(raw: Partial<SessionRow>): SessionRow {
  const subagents = Array.isArray(raw.subagents) ? raw.subagents.map(hydrateSubagent) : [];
  const backgroundTasks: BackgroundTask[] = Array.isArray(raw.background_tasks)
    ? raw.background_tasks.map((task) => ({ count: task.count, type: task.type }))
    : [];
  const lastEventAt = raw.last_event_at ?? "";
  const lifecycle = raw.lifecycle ?? "active";
  const activity = raw.activity ?? "unknown";
  const runSyncedAt = raw.run_synced_at ?? null;
  const runSynced = runSyncedAt !== null && runSyncedAt === lastEventAt && lastEventAt.length > 0;
  // If an older Worker modified this row after run_synced_at (or wrote a row without run_synced_at),
  // the stored run state is stale/untrusted: treat it as unknown (null) rather than inventing durations.
  const runTrusted = raw.run != null && runSynced && lifecycle === "active" && activity !== "idle";
  // Similarly, if an older Worker mutated this row (run_synced_at present but mismatched) or cleared
  // attention to "none", derive waiters from attention/evidence instead of trusting stale waiters.
  const rawAttention = raw.attention ?? "none";
  const oldWorkerMutated = raw.run_synced_at !== undefined && !runSynced;
  let waiters: SessionWaiter[] = [];
  if (rawAttention === "none") {
    waiters = [];
  } else if (Array.isArray(raw.waiters) && !oldWorkerMutated) {
    waiters = normalizeWaiters(raw.waiters);
  } else if (VALID_WAIT_KINDS.has(rawAttention as WaitKind)) {
    const ev = raw.attention_evidence;
    waiters = [
      {
        agent_id: ev?.agent_id ?? null,
        at: ev?.at ?? lastEventAt,
        event_name: ev?.event_name ?? "",
        kind: rawAttention as WaitKind,
        tool_name: ev?.tool_name ?? null,
      },
    ];
  }
  const oldest = waiters[0];
  const attention: Attention = oldest ? oldest.kind : "none";
  const evidence: AttentionEvidence | null = oldest ? evidenceFromWaiter(oldest) : null;
  return {
    activity,
    attention,
    attention_evidence: evidence,
    background_tasks: backgroundTasks,
    board_seq: raw.board_seq ?? 0,
    cli: raw.cli ?? "claude-code",
    ...(typeof raw.clock_epoch === "number" && raw.clock_epoch > 0
      ? { clock_epoch: raw.clock_epoch }
      : {}),
    cwd: raw.cwd ?? "",
    dropped_tool_events: raw.dropped_tool_events ?? 0,
    last_event_at: lastEventAt,
    last_message: raw.last_message ?? "",
    last_prompt: raw.last_prompt ?? "",
    last_run: cloneRunRow(raw.last_run),
    last_tool: raw.last_tool ?? null,
    last_tool_phase: raw.last_tool_phase ?? null,
    lifecycle,
    machine_id: raw.machine_id ?? "",
    model: raw.model ?? null,
    observed_at: raw.observed_at ?? null,
    parent_session_id: raw.parent_session_id ?? null,
    repo: cloneRepo(raw.repo),
    run: runTrusted ? cloneRunState(raw.run) : null,
    run_synced_at: runSyncedAt,
    session_id: raw.session_id ?? "",
    subagent_count: subagents.filter((agent) => agent.status === "running").length,
    subagents,
    ...(raw.subagents_cleared_at ? { subagents_cleared_at: raw.subagents_cleared_at } : {}),
    ...(raw.subagents_cleared_epoch
      ? { subagents_cleared_epoch: raw.subagents_cleared_epoch }
      : {}),
    t3_thread_id: raw.t3_thread_id ?? null,
    ...(raw.t3_thread_id_invalid ? { t3_thread_id_invalid: true } : {}),
    title: raw.title ?? "",
    tool_pulses: raw.tool_pulses ?? 0,
    waiters,
  };
}

function blank(machineId: string, envelope: EventEnvelope, alignedAt: string): SessionRow {
  return {
    activity: "unknown",
    attention: "none",
    attention_evidence: null,
    background_tasks: [],
    board_seq: 0,
    cli: envelope.cli,
    cwd: "",
    dropped_tool_events: 0,
    last_event_at: alignedAt,
    last_message: "",
    last_prompt: "",
    last_run: null,
    last_tool: null,
    last_tool_phase: null,
    lifecycle: "active",
    machine_id: machineId,
    model: null,
    observed_at: null,
    parent_session_id: null,
    repo: null,
    run: null,
    run_synced_at: alignedAt,
    session_id: envelope.session_id,
    subagent_count: 0,
    subagents: [],
    t3_thread_id: null,
    title: "",
    tool_pulses: 0,
    waiters: [],
  };
}

function isElicitationClearNotification(notificationType: string | undefined): boolean {
  const kind = (notificationType ?? "").toLowerCase();
  return kind === "elicitation_complete" || kind === "elicitation_response";
}

function attentionForNotification(envelope: EventEnvelope): Attention {
  const kind = (envelope.notification_type ?? "").toLowerCase();
  if (isElicitationClearNotification(kind)) return "none";
  if (kind.includes("permission")) return "needs_approval";
  if (kind.includes("elicitation")) return "elicitation";
  if (kind.includes("needs_input") || kind.includes("input")) return "needs_input";
  return "none";
}

function closeOpenWaits(run: RunState | null, until: string): void {
  if (!run) return;
  for (const wait of run.waits) {
    if (wait.until === null) {
      wait.until = maxIso(wait.at, until);
    }
  }
}

function syncRunWait(row: SessionRow, alignedAt: string): void {
  if (!row.run) return;
  if (row.attention === "none") {
    closeOpenWaits(row.run, alignedAt);
    return;
  }
  const openWait = row.run.waits.find((wait) => wait.until === null);
  if (openWait) {
    if (openWait.kind === row.attention) return;
    openWait.until = maxIso(openWait.at, alignedAt);
  }
  row.run.waits.push({ at: alignedAt, kind: row.attention, until: null });
  if (row.run.waits.length > MAX_RUN_WAITS) {
    row.run.waits = row.run.waits.slice(-MAX_RUN_WAITS);
  }
}

function raiseAttention(
  row: SessionRow,
  kind: WaitKind,
  evidence: AttentionEvidence,
  alignedAt: string,
): void {
  const actorId = evidence.agent_id ?? null;
  const rest = (row.waiters ?? []).filter((w) => w.agent_id !== actorId);
  rest.push({
    agent_id: actorId,
    at: evidence.at,
    event_name: evidence.event_name,
    kind,
    tool_name: evidence.tool_name ?? null,
  });
  row.waiters = rest;
  syncAttentionFromWaiters(row);
  syncRunWait(row, alignedAt);
}

function clearAttention(
  row: SessionRow,
  alignedAt: string,
  actorId: string | null,
  forceAll: boolean,
  onlyKind?: WaitKind,
): void {
  const existing = row.waiters ?? [];
  if (existing.length === 0 && row.attention === "none") return;
  if (forceAll) {
    row.waiters = [];
  } else {
    const next = existing.filter(
      (w) => !(w.agent_id === actorId && (!onlyKind || w.kind === onlyKind)),
    );
    if (next.length === existing.length) return;
    row.waiters = next;
  }
  syncAttentionFromWaiters(row);
  syncRunWait(row, alignedAt);
}

function clearElicitation(row: SessionRow, alignedAt: string, actorId: string | null): void {
  clearAttention(row, alignedAt, actorId, false, "elicitation");
}

function openRun(
  sessionId: string,
  eventId: string,
  basis: RunStartBasis,
  startedAt: string,
  prompt: string,
  turnId: string | null,
): RunState {
  return {
    prompt,
    run_id: makeRunId(sessionId, eventId),
    start_basis: basis,
    started_at: startedAt,
    subagents_started: 0,
    tool_pulses: 0,
    turn_id: turnId,
    waits: [],
  };
}

function closeRun(row: SessionRow, outcome: RunOutcome, endedAt: string): RunRow | null {
  if (!row.run) return null;
  const safeEnd = maxIso(row.run.started_at, endedAt);
  closeOpenWaits(row.run, safeEnd);
  const finished: RunRow = {
    cli: row.cli,
    cwd: row.cwd,
    ended_at: safeEnd,
    machine_id: row.machine_id,
    outcome,
    prompt: row.run.prompt,
    repo: cloneRepo(row.repo),
    run_id: row.run.run_id,
    session_id: row.session_id,
    start_basis: row.run.start_basis,
    started_at: row.run.started_at,
    subagents_started: row.run.subagents_started,
    title: row.title,
    tool_pulses: row.run.tool_pulses,
    turn_id: row.run.turn_id,
    waits: cloneWaits(row.run.waits),
  };
  row.last_run = finished;
  row.run = null;
  return finished;
}

function ensureRunForTool(
  row: SessionRow,
  envelope: EventEnvelope,
  alignedAt: string,
  prevLastActivity: string,
): RunRow | null {
  let closed: RunRow | null = null;
  if (row.run) {
    if (envelope.turn_id && row.run.turn_id && envelope.turn_id !== row.run.turn_id) {
      closed = closeRun(row, "unknown", prevLastActivity);
      row.run = openRun(
        row.session_id,
        envelope.event_id,
        "observed",
        alignedAt,
        "",
        envelope.turn_id,
      );
    } else if (envelope.turn_id && !row.run.turn_id) {
      row.run.turn_id = envelope.turn_id;
    }
  } else {
    row.run = openRun(
      row.session_id,
      envelope.event_id,
      "observed",
      alignedAt,
      "",
      envelope.turn_id ?? null,
    );
  }
  return closed;
}

function trimSubagents(subagents: SubagentInfo[]): SubagentInfo[] {
  const running = subagents
    .filter((agent) => agent.status === "running")
    .sort((a, b) =>
      (b.last_event_at ?? b.started_at ?? "").localeCompare(a.last_event_at ?? a.started_at ?? ""),
    )
    .slice(0, MAX_RUNNING_SUBAGENTS);
  const stopped = subagents
    .filter((agent) => agent.status === "stopped")
    .sort((a, b) =>
      (b.stopped_at ?? b.last_event_at ?? b.started_at ?? "").localeCompare(
        a.stopped_at ?? a.last_event_at ?? a.started_at ?? "",
      ),
    )
    .slice(0, MAX_STOPPED_SUBAGENTS);
  return [...running, ...stopped];
}

function upsertSubagent(row: SessionRow, updated: SubagentInfo): void {
  const rest = row.subagents.filter((agent) => agent.agent_id !== updated.agent_id);
  row.subagents = trimSubagents([updated, ...rest]);
  row.subagent_count = row.subagents.filter((agent) => agent.status === "running").length;
}

function observedAtOrBefore(
  agent: SubagentInfo | undefined,
  alignedEventAt: string | null | undefined,
  stopOccurredAt: string,
  stopAlignedAt: string,
  ctx: StaleClockContext,
): boolean {
  const observedAt = agent?.observed_at;
  const agentEpoch = agent?.clock_epoch ?? 0;
  if (observedAt && ctx.hasSequence && agentEpoch !== ctx.epoch) return agentEpoch < ctx.epoch;
  const stopOccurredMs = Date.parse(stopOccurredAt);
  if (observedAt && Number.isFinite(stopOccurredMs)) {
    const obsMs = Date.parse(observedAt);
    if (Number.isFinite(obsMs)) return obsMs <= stopOccurredMs;
  }
  const stopAlignedMs = Date.parse(stopAlignedAt);
  if (alignedEventAt && Number.isFinite(stopAlignedMs)) {
    const alignedMs = Date.parse(alignedEventAt);
    if (Number.isFinite(alignedMs)) return alignedMs <= stopAlignedMs;
  }
  return true;
}

function clearAttentionOnStop(
  row: SessionRow,
  alignedAt: string,
  stopOccurredAt: string,
  ctx: StaleClockContext,
): void {
  const existing = row.waiters ?? [];
  if (existing.length === 0 && row.attention === "none") return;
  const next = existing.filter((w) => {
    if (w.agent_id === null) return false;
    const sub = row.subagents.find((agent) => agent.agent_id === w.agent_id);
    return !observedAtOrBefore(sub, sub?.last_event_at ?? w.at, stopOccurredAt, alignedAt, ctx);
  });
  if (next.length === existing.length) return;
  row.waiters = next;
  syncAttentionFromWaiters(row);
  syncRunWait(row, alignedAt);
}

function stopRunningSubagentsInferred(
  row: SessionRow,
  alignedAt: string,
  occurredAt: string,
  ctx: StaleClockContext,
  onlyAtOrBefore = false,
): void {
  let changed = false;
  const next = row.subagents.map((agent) => {
    if (agent.status !== "running") return agent;
    if (
      onlyAtOrBefore &&
      !observedAtOrBefore(agent, agent.last_event_at, occurredAt, alignedAt, ctx)
    ) {
      return agent;
    }
    changed = true;
    return {
      ...agent,
      last_event_at: maxIso(agent.last_event_at, alignedAt),
      ...(isStaleByClock(occurredAt, agent.observed_at, agent.clock_epoch, ctx)
        ? {}
        : heardAt(agent, occurredAt, ctx)),
      status: "stopped" as const,
      stop_basis: "inferred" as const,
      stopped_at: alignedAt,
    };
  });
  if (changed) {
    row.subagents = trimSubagents(next);
    row.subagent_count = row.subagents.filter((agent) => agent.status === "running").length;
  }
}

function applySubagentLifecycle(
  row: SessionRow,
  envelope: EventEnvelope,
  alignedAt: string,
  staleCtx: StaleClockContext,
): ApplyEventOutcome {
  if (envelope.event_name === "SubagentStart") {
    const agentId = envelope.agent_id ?? `sub-${envelope.session_id}-${row.subagents.length + 1}`;
    const existing = row.subagents.find((agent) => agent.agent_id === agentId);
    if (
      existing &&
      isStaleByClock(envelope.occurred_at, existing.observed_at, existing.clock_epoch, staleCtx)
    ) {
      const patched: SubagentInfo = {
        ...existing,
        agent_type:
          existing.agent_type === "unknown" && envelope.agent_type
            ? envelope.agent_type
            : existing.agent_type,
        started_at: existing.started_at ?? alignedAt,
      };
      upsertSubagent(row, patched);
      return { closedRun: null, ignored: true, row };
    }
    if (
      isStaleByClock(
        envelope.occurred_at,
        row.subagents_cleared_at,
        row.subagents_cleared_epoch,
        staleCtx,
      )
    ) {
      return { closedRun: null, ignored: true, row };
    }
    if (
      !existing &&
      row.lifecycle !== "active" &&
      isStaleByClock(envelope.occurred_at, row.observed_at, row.clock_epoch, staleCtx)
    ) {
      return { closedRun: null, ignored: true, row };
    }
    const info: SubagentInfo = {
      agent_id: agentId,
      agent_type: envelope.agent_type ?? existing?.agent_type ?? "unknown",
      last_event_at: maxIso(existing?.last_event_at, alignedAt),
      last_tool: existing?.last_tool ?? null,
      ...heardAt(existing, envelope.occurred_at, staleCtx),
      started_at: alignedAt,
      status: "running",
      stop_basis: null,
      stopped_at: null,
    };
    if (!existing && row.run) row.run.subagents_started += 1;
    upsertSubagent(row, info);
    clearAttention(row, alignedAt, agentId, false);
    return { closedRun: null, ignored: false, row };
  }

  // SubagentStop
  const explicitId = envelope.agent_id;
  if (explicitId) {
    const existing = row.subagents.find((agent) => agent.agent_id === explicitId);
    if (
      existing &&
      isStaleByClock(envelope.occurred_at, existing.observed_at, existing.clock_epoch, staleCtx)
    ) {
      return { closedRun: null, ignored: true, row };
    }
    if (
      isStaleByClock(
        envelope.occurred_at,
        row.subagents_cleared_at,
        row.subagents_cleared_epoch,
        staleCtx,
      )
    ) {
      return { closedRun: null, ignored: true, row };
    }
    if (
      !existing &&
      row.lifecycle !== "active" &&
      isStaleByClock(envelope.occurred_at, row.observed_at, row.clock_epoch, staleCtx)
    ) {
      return { closedRun: null, ignored: true, row };
    }
    const stopped: SubagentInfo = {
      agent_id: explicitId,
      agent_type: existing?.agent_type ?? envelope.agent_type ?? "unknown",
      last_event_at: maxIso(existing?.last_event_at, alignedAt),
      last_tool: existing?.last_tool ?? null,
      ...heardAt(existing, envelope.occurred_at, staleCtx),
      started_at: existing?.started_at ?? null,
      status: "stopped",
      stop_basis: "event",
      stopped_at: alignedAt,
    };
    upsertSubagent(row, stopped);
    clearAttention(row, alignedAt, explicitId, false);
    return { closedRun: null, ignored: false, row };
  }

  // Codex SubagentStop without agent_id: stop the first running subagent (matching agent_type if given).
  if (
    isStaleByClock(
      envelope.occurred_at,
      row.subagents_cleared_at,
      row.subagents_cleared_epoch,
      staleCtx,
    )
  ) {
    return { closedRun: null, ignored: true, row };
  }
  const target =
    row.subagents.find(
      (agent) =>
        agent.status === "running" &&
        (!envelope.agent_type || agent.agent_type === envelope.agent_type),
    ) ?? row.subagents.find((agent) => agent.status === "running");
  if (target) {
    if (isStaleByClock(envelope.occurred_at, target.observed_at, target.clock_epoch, staleCtx)) {
      return { closedRun: null, ignored: true, row };
    }
    const stopped: SubagentInfo = {
      ...target,
      last_event_at: maxIso(target.last_event_at, alignedAt),
      ...heardAt(target, envelope.occurred_at, staleCtx),
      status: "stopped",
      stop_basis: "event",
      stopped_at: alignedAt,
    };
    upsertSubagent(row, stopped);
    clearAttention(row, alignedAt, target.agent_id, false);
  }
  return { closedRun: null, ignored: false, row };
}

function applySubagentEvent(
  row: SessionRow,
  envelope: EventEnvelope,
  alignedAt: string,
  staleCtx: StaleClockContext,
): ApplyEventOutcome {
  const agentId = envelope.agent_id as string;
  const existing = row.subagents.find((agent) => agent.agent_id === agentId);
  if (
    existing &&
    isStaleByClock(envelope.occurred_at, existing.observed_at, existing.clock_epoch, staleCtx)
  ) {
    return { closedRun: null, ignored: true, row };
  }
  if (
    isStaleByClock(
      envelope.occurred_at,
      row.subagents_cleared_at,
      row.subagents_cleared_epoch,
      staleCtx,
    )
  ) {
    return { closedRun: null, ignored: true, row };
  }
  if (
    !existing &&
    row.lifecycle !== "active" &&
    isStaleByClock(envelope.occurred_at, row.observed_at, row.clock_epoch, staleCtx)
  ) {
    return { closedRun: null, ignored: true, row };
  }
  const sub: SubagentInfo = existing
    ? {
        ...existing,
        agent_type:
          existing.agent_type === "unknown" && envelope.agent_type
            ? envelope.agent_type
            : existing.agent_type,
        last_event_at: maxIso(existing.last_event_at, alignedAt),
        ...heardAt(existing, envelope.occurred_at, staleCtx),
      }
    : {
        agent_id: agentId,
        agent_type: envelope.agent_type ?? "unknown",
        last_event_at: alignedAt,
        last_tool: null,
        ...heardAt(undefined, envelope.occurred_at, staleCtx),
        started_at: alignedAt,
        status: "running",
        stop_basis: null,
        stopped_at: null,
      };
  if (!existing && row.run) row.run.subagents_started += 1;

  switch (envelope.event_name) {
    case "PreToolUse": {
      sub.status = "running";
      sub.stopped_at = null;
      sub.stop_basis = null;
      if (envelope.tool_name) sub.last_tool = envelope.tool_name;
      const pulses = envelope.pulse_count ?? 1;
      row.tool_pulses += pulses;
      if (row.run) row.run.tool_pulses += pulses;
      if (isInputWaitTool(envelope.tool_name)) {
        raiseAttention(
          row,
          "needs_input",
          {
            agent_id: agentId,
            at: alignedAt,
            event_name: envelope.event_name,
            tool_name: envelope.tool_name ?? null,
          },
          alignedAt,
        );
      } else {
        clearAttention(row, alignedAt, agentId, false);
      }
      break;
    }
    case "PostToolUse":
    case "PostToolUseFailure": {
      sub.status = "running";
      sub.stopped_at = null;
      sub.stop_basis = null;
      if (envelope.tool_name) sub.last_tool = envelope.tool_name;
      const pulses = envelope.pulse_count ?? 1;
      row.tool_pulses += pulses;
      if (row.run) row.run.tool_pulses += pulses;
      clearAttention(row, alignedAt, agentId, false);
      break;
    }
    case "PermissionRequest":
      raiseAttention(
        row,
        "needs_approval",
        {
          agent_id: agentId,
          at: alignedAt,
          event_name: envelope.event_name,
          tool_name: envelope.tool_name ?? null,
        },
        alignedAt,
      );
      break;
    case "PermissionDenied":
      // Finished denial by the auto-mode classifier; nobody waits.
      break;
    case "Elicitation":
      raiseAttention(
        row,
        "elicitation",
        {
          agent_id: agentId,
          at: alignedAt,
          event_name: envelope.event_name,
          tool_name: envelope.tool_name ?? null,
        },
        alignedAt,
      );
      break;
    case "ElicitationResult":
      clearElicitation(row, alignedAt, agentId);
      break;
    case "Notification":
      if (isElicitationClearNotification(envelope.notification_type)) {
        clearElicitation(row, alignedAt, agentId);
      } else {
        const attention = attentionForNotification(envelope);
        if (attention !== "none") {
          raiseAttention(
            row,
            attention,
            {
              agent_id: agentId,
              at: alignedAt,
              event_name: envelope.event_name,
              tool_name: envelope.tool_name ?? null,
            },
            alignedAt,
          );
        }
      }
      break;
    case "Stop":
    case "StopFailure":
    case "Interrupt":
      sub.status = "stopped";
      sub.stopped_at = alignedAt;
      sub.stop_basis = "event";
      clearAttention(row, alignedAt, agentId, false);
      break;
    default:
      break;
  }

  upsertSubagent(row, sub);
  return { closedRun: null, ignored: false, row };
}

function canCorrectObservedRun(
  row: SessionRow,
  envelope: EventEnvelope,
  alignedAt: string,
): boolean {
  if (envelope.event_name !== "UserPromptSubmit") return false;
  if (row.run === null || row.run.start_basis !== "observed") return false;
  if (envelope.turn_id && row.run.turn_id && envelope.turn_id !== row.run.turn_id) {
    return false;
  }
  if (envelope.turn_id && row.last_run?.turn_id && envelope.turn_id === row.last_run.turn_id) {
    return false;
  }
  const exactTurnMatch = Boolean(
    envelope.turn_id && row.run.turn_id && envelope.turn_id === row.run.turn_id,
  );
  const alignedMs = Date.parse(alignedAt);
  const runStartMs = Date.parse(row.run.started_at);
  if (!Number.isFinite(alignedMs) || !Number.isFinite(runStartMs)) return false;
  if (row.last_run !== null) {
    const prevEndMs = Date.parse(row.last_run.ended_at);
    if (!Number.isFinite(prevEndMs)) return false;
    if (exactTurnMatch ? alignedMs < prevEndMs : alignedMs <= prevEndMs) return false;
  }
  if (!exactTurnMatch && alignedMs > runStartMs) return false;
  return true;
}

export function applyEventDetailed(
  prev: SessionRow | null,
  envelope: EventEnvelope,
  receivedAt: string,
  machineId: string,
  options: ApplyEventOptions = {},
): ApplyEventOutcome {
  if (isSentAtSkewed(options.sentAt, receivedAt)) {
    return {
      closedRun: null,
      dropReason: "clock_skew",
      ignored: true,
      row: prev ? hydrateSessionRow(prev) : blank(machineId, envelope, envelope.occurred_at),
    };
  }
  const earlier = readBeforeStep(envelope.occurred_at, options);
  const alignedAt = alignEventTime(
    envelope.occurred_at,
    receivedAt,
    options.sentAt,
    options.retentionDays,
    earlier ? (options.earlierOffsetMs ?? options.clockOffsetMs) : options.clockOffsetMs,
  );
  if (alignedAt === null) {
    return {
      closedRun: null,
      dropReason: "expired",
      ignored: true,
      row: prev ? hydrateSessionRow(prev) : blank(machineId, envelope, envelope.occurred_at),
    };
  }
  // A machine that never reported the end must not keep the session forever, and an ended/failed
  // session may only be taken over by another machine with an event strictly newer than its last
  // activity.
  if (prev && prev.machine_id !== machineId) {
    const alignedMs = Date.parse(alignedAt);
    const prevLastMs = Date.parse(lastActivityAt(prev));
    const blocked =
      !Number.isFinite(alignedMs) ||
      !Number.isFinite(prevLastMs) ||
      (prev.lifecycle === "active" ? alignedMs - prevLastMs <= STALE_MS : alignedMs <= prevLastMs);
    if (blocked) {
      return {
        closedRun: null,
        dropReason: "foreign_machine",
        ignored: true,
        row: hydrateSessionRow(prev),
      };
    }
  }
  const takeover = prev !== null && prev.machine_id !== machineId;
  const row: SessionRow =
    prev && !takeover ? hydrateSessionRow(prev) : blank(machineId, envelope, alignedAt);
  const prevLastActivity = prev && !takeover ? lastActivityAt(row) : alignedAt;
  row.machine_id = machineId;
  row.cli = envelope.cli;

  const hasSequence = Boolean(options.hasSequence);
  const epoch = (options.clockEpoch ?? row.clock_epoch ?? 0) - (earlier ? 1 : 0);
  const staleCtx: StaleClockContext = { epoch, hasSequence, sentAt: options.sentAt };

  if (envelope.event_name === "SubagentStart" || envelope.event_name === "SubagentStop") {
    return applySubagentLifecycle(row, envelope, alignedAt, staleCtx);
  }
  if (envelope.agent_id) {
    return applySubagentEvent(row, envelope, alignedAt, staleCtx);
  }

  // Main-agent ordering guard.
  if (isStaleByClock(envelope.occurred_at, row.observed_at, row.clock_epoch, staleCtx)) {
    // Exception 1: an older first prompt may fill an empty title.
    if (envelope.prompt && !row.title) {
      row.title = truncate(envelope.prompt, TITLE_LIMIT);
      if (!row.last_prompt) row.last_prompt = truncate(envelope.prompt, PROMPT_LIMIT);
    }
    // Exception 2: an older prompt may correct an "observed" run start when unambiguous.
    if (canCorrectObservedRun(row, envelope, alignedAt) && row.run !== null) {
      row.run = {
        ...row.run,
        prompt: envelope.prompt ? truncate(envelope.prompt, PROMPT_LIMIT) : row.run.prompt,
        run_id: makeRunId(row.session_id, envelope.event_id),
        start_basis: "prompt",
        started_at: minIso(row.run.started_at, alignedAt),
        turn_id: envelope.turn_id ?? row.run.turn_id,
      };
    }
    return { closedRun: null, ignored: true, row };
  }

  const prevRun = row.run;
  const prevActivity = row.activity;
  const prevHadBackgroundSubagents = row.background_tasks.some(
    (task) => task.type === "subagent" && task.count > 0,
  );

  row.last_event_at = maxIso(row.last_event_at, alignedAt);
  row.run_synced_at = row.last_event_at;
  if (Number.isFinite(Date.parse(envelope.occurred_at))) {
    row.observed_at = envelope.occurred_at;
    if (epoch > 0) row.clock_epoch = epoch;
  }
  if (envelope.dropped_tool_events) row.dropped_tool_events += envelope.dropped_tool_events;
  if (envelope.cwd) row.cwd = envelope.cwd;
  if (envelope.model) row.model = envelope.model;
  if (envelope.repo) row.repo = cloneRepo(envelope.repo);
  if (envelope.event_name === "SessionStart") {
    // A resumed session can run somewhere else now.
    row.parent_session_id = null;
    row.t3_thread_id = null;
    if (row.t3_thread_id_invalid) row.t3_thread_id_invalid = false;
  }
  if (envelope.parent_session_id) row.parent_session_id = envelope.parent_session_id;
  if (envelope.t3_thread_id) {
    row.t3_thread_id = envelope.t3_thread_id;
    if (row.t3_thread_id_invalid) row.t3_thread_id_invalid = false;
  } else if (envelope.t3_thread_id_invalid) {
    row.t3_thread_id = null;
    row.t3_thread_id_invalid = true;
  }
  if (envelope.last_assistant_message) {
    row.last_message = truncate(envelope.last_assistant_message, MESSAGE_LIMIT);
  }
  if (envelope.prompt) {
    row.last_prompt = truncate(envelope.prompt, PROMPT_LIMIT);
    if (!row.title) row.title = truncate(envelope.prompt, TITLE_LIMIT);
  }
  if (envelope.background_tasks !== undefined) {
    row.background_tasks = envelope.background_tasks
      .filter((task) => task.count > 0)
      .map((task) => ({ count: task.count, type: task.type }));
  }

  let closedRun: RunRow | null = null;
  switch (envelope.event_name) {
    case "SessionStart":
      row.lifecycle = "active";
      if (envelope.source === "compact") {
        // Context compaction does not end an open run or clear active waits.
        if (!row.run && row.activity === "unknown") row.activity = "idle";
      } else {
        if (row.run) {
          closedRun = closeRun(row, "unknown", prevLastActivity);
        }
        row.background_tasks = row.background_tasks.filter((task) => task.type !== "subagent");
        clearAttention(row, alignedAt, null, true);
        row.activity = "idle";
      }
      break;
    case "UserPromptSubmit": {
      row.lifecycle = "active";
      row.activity = "running";
      const sameTurn =
        row.run !== null &&
        envelope.turn_id !== undefined &&
        row.run.turn_id !== null &&
        row.run.turn_id === envelope.turn_id;
      if (sameTurn && row.run) {
        clearAttention(row, alignedAt, null, true);
        if (row.run.start_basis === "observed") {
          row.run.start_basis = "prompt";
          row.run.started_at = minIso(row.run.started_at, alignedAt);
          row.run.run_id = makeRunId(row.session_id, envelope.event_id);
        }
        if (envelope.prompt && !row.run.prompt) {
          row.run.prompt = truncate(envelope.prompt, PROMPT_LIMIT);
        }
      } else {
        const keepSubagentWaits =
          prevRun === null &&
          prevActivity === "idle" &&
          prevHadBackgroundSubagents &&
          (row.last_run === null || row.last_run.outcome === "completed");
        if (row.run) {
          closedRun = closeRun(row, "unknown", prevLastActivity);
        }
        clearAttention(row, alignedAt, null, !keepSubagentWaits);
        // A tool the last turn never finished does not run in this one.
        row.last_tool_phase = null;
        row.run = openRun(
          row.session_id,
          envelope.event_id,
          "prompt",
          alignedAt,
          truncate(envelope.prompt ?? "", PROMPT_LIMIT),
          envelope.turn_id ?? null,
        );
      }
      break;
    }
    case "PreToolUse": {
      row.activity = "running";
      row.last_tool = envelope.tool_name ?? row.last_tool;
      row.last_tool_phase = "started";
      closedRun = ensureRunForTool(row, envelope, alignedAt, prevLastActivity);
      const pulses = envelope.pulse_count ?? 1;
      row.tool_pulses += pulses;
      if (row.run) row.run.tool_pulses += pulses;
      if (isInputWaitTool(envelope.tool_name)) {
        raiseAttention(
          row,
          "needs_input",
          {
            agent_id: null,
            at: alignedAt,
            event_name: envelope.event_name,
            tool_name: envelope.tool_name ?? null,
          },
          alignedAt,
        );
      } else {
        clearAttention(row, alignedAt, null, false);
      }
      break;
    }
    case "PostToolUse":
    case "PostToolUseFailure": {
      row.activity = "running";
      row.last_tool = envelope.tool_name ?? row.last_tool;
      row.last_tool_phase = "finished";
      closedRun = ensureRunForTool(row, envelope, alignedAt, prevLastActivity);
      const pulses = envelope.pulse_count ?? 1;
      row.tool_pulses += pulses;
      if (row.run) row.run.tool_pulses += pulses;
      clearAttention(row, alignedAt, null, false);
      break;
    }
    case "PermissionRequest":
      raiseAttention(
        row,
        "needs_approval",
        {
          agent_id: null,
          at: alignedAt,
          event_name: envelope.event_name,
          tool_name: envelope.tool_name ?? null,
        },
        alignedAt,
      );
      break;
    case "PermissionDenied":
      // Finished denial by the auto-mode classifier; nobody waits.
      break;
    case "Elicitation":
      raiseAttention(
        row,
        "elicitation",
        {
          agent_id: null,
          at: alignedAt,
          event_name: envelope.event_name,
          tool_name: envelope.tool_name ?? null,
        },
        alignedAt,
      );
      break;
    case "ElicitationResult":
      clearElicitation(row, alignedAt, null);
      break;
    case "Notification":
      if (isElicitationClearNotification(envelope.notification_type)) {
        clearElicitation(row, alignedAt, null);
      } else {
        const attention = attentionForNotification(envelope);
        if (attention !== "none") {
          raiseAttention(
            row,
            attention,
            {
              agent_id: null,
              at: alignedAt,
              event_name: envelope.event_name,
              tool_name: envelope.tool_name ?? null,
            },
            alignedAt,
          );
        }
      }
      break;
    case "Stop": {
      row.activity = "idle";
      if (row.run) closedRun = closeRun(row, "completed", alignedAt);
      const subagentTasks =
        envelope.background_tasks !== undefined
          ? envelope.background_tasks
              .filter((task) => task.type === "subagent")
              .reduce((sum, task) => sum + task.count, 0)
          : null;
      if (subagentTasks !== null && subagentTasks > 0) {
        // Continuing subagents keep their own waits until their own answer, activity, stop, or session end.
        clearAttention(row, alignedAt, null, false);
      } else {
        clearAttentionOnStop(row, alignedAt, envelope.occurred_at, staleCtx);
        if (subagentTasks === 0) {
          stopRunningSubagentsInferred(row, alignedAt, envelope.occurred_at, staleCtx, true);
          if (
            Number.isFinite(Date.parse(envelope.occurred_at)) &&
            !isStaleByClock(
              envelope.occurred_at,
              row.subagents_cleared_at,
              row.subagents_cleared_epoch,
              staleCtx,
            )
          ) {
            row.subagents_cleared_at = envelope.occurred_at;
            if (staleCtx.epoch > 0) row.subagents_cleared_epoch = staleCtx.epoch;
          }
        } else {
          row.background_tasks = row.background_tasks.filter((task) => task.type !== "subagent");
        }
      }
      break;
    }
    case "StopFailure":
      row.lifecycle = "failed";
      row.activity = "idle";
      row.background_tasks = row.background_tasks.filter((task) => task.type !== "subagent");
      clearAttention(row, alignedAt, null, true);
      if (row.run) closedRun = closeRun(row, "failed", alignedAt);
      break;
    case "Interrupt":
      row.activity = "idle";
      row.background_tasks = row.background_tasks.filter((task) => task.type !== "subagent");
      clearAttention(row, alignedAt, null, true);
      if (row.run) closedRun = closeRun(row, "interrupted", alignedAt);
      break;
    case "SessionEnd":
      row.lifecycle = "ended";
      row.activity = "idle";
      row.background_tasks = [];
      clearAttention(row, alignedAt, null, true);
      stopRunningSubagentsInferred(row, alignedAt, envelope.occurred_at, staleCtx);
      if (row.run) closedRun = closeRun(row, "session_ended", alignedAt);
      break;
    default:
      break;
  }

  row.subagent_count = row.subagents.filter((agent) => agent.status === "running").length;
  return { closedRun, ignored: false, row };
}

export function applyEvent(
  prev: SessionRow | null,
  envelope: EventEnvelope,
  receivedAt: string,
  machineId: string,
  options: ApplyEventOptions = {},
): SessionRow {
  return applyEventDetailed(prev, envelope, receivedAt, machineId, options).row;
}
