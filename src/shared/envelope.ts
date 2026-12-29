import {
  ENVELOPE_TEXT_LIMIT,
  ID_LIMIT,
  MAX_BACKGROUND_TASKS,
  MAX_BACKGROUND_TASK_COUNT,
  PATH_LIMIT,
  SHORT_FIELD_LIMIT,
  SOURCE_LIMIT,
  T3_ID_LIMIT,
  TITLE_LIMIT,
  truncate,
} from "./limits.js";

export type CliKind = "claude-code" | "codex";

export type Lifecycle = "active" | "ended" | "failed";
export type Activity = "running" | "idle" | "unknown";
export type Attention = "none" | "needs_approval" | "needs_input" | "elicitation";

export interface AttentionEvidence {
  // The subagent that raised the wait. Absent or null means the main agent.
  agent_id?: string | null;
  at: string;
  event_name: string;
  // The tool the wait is about, when the event itself named it.
  tool_name?: string | null;
}

export interface SubagentInfo {
  agent_id: string;
  agent_type: string;
  // The machine clock epoch observed_at was read in.
  clock_epoch?: number;
  last_event_at: string | null;
  last_tool: string | null;
  // Raw occurred_at of the newest event applied to this subagent. Ordering guard only.
  observed_at?: string | null;
  started_at: string | null;
  status: "running" | "stopped";
  // "inferred": no SubagentStop arrived, the end follows from the parent's own report.
  stop_basis: "event" | "inferred" | null;
  stopped_at: string | null;
}

// Work the CLI reports as still in flight after a turn: shells, monitors and so on.
// Only the type and a count leave the machine. These are never counted as agents.
export interface BackgroundTask {
  count: number;
  type: string;
}

// Read from the .git directory on the machine. Absent when the cwd is not in a repository.
export interface RepoRef {
  branch: string | null;
  host: string | null;
  // Directory name of the main checkout, shared by all its worktrees.
  name: string;
  // "owner/name" from the origin remote, without credentials.
  slug: string | null;
  worktree: boolean;
}

export type WaitKind = Exclude<Attention, "none">;

export interface SessionWaiter {
  agent_id: string | null;
  at: string;
  event_name: string;
  kind: WaitKind;
  tool_name: string | null;
}

export interface RunWait {
  at: string;
  kind: WaitKind;
  until: string | null;
}

// "prompt": the run start was reported. "observed": the prompt was missed, so the run started
// no later than started_at and any elapsed time is a lower bound.
export type RunStartBasis = "observed" | "prompt";
// "unknown": the run was replaced or lost without a reported end; ended_at is the last activity.
export type RunOutcome = "completed" | "failed" | "interrupted" | "session_ended" | "unknown";

// The open run of a session. One run is one turn: a prompt up to its Stop.
export interface RunState {
  prompt: string;
  run_id: string;
  start_basis: RunStartBasis;
  started_at: string;
  subagents_started: number;
  tool_pulses: number;
  turn_id: string | null;
  waits: RunWait[];
}

// A finished run as kept in history.
export interface RunRow extends RunState {
  cli: CliKind;
  cwd: string;
  ended_at: string;
  machine_id: string;
  outcome: RunOutcome;
  repo: RepoRef | null;
  session_id: string;
  title: string;
}

export interface PullRequestChecks {
  failed: number;
  passed: number;
  pending: number;
}

// One pull request as one machine's gh reported it. Matches sessions by repo slug and branch.
export interface PullRequestRow {
  branch: string;
  checked_at: string;
  checks: PullRequestChecks;
  is_draft: boolean;
  issues: number[];
  machine_id: string;
  number: number;
  repo: string;
  review: "approved" | "changes_requested" | "review_required" | null;
  state: "closed" | "merged" | "open";
  title: string;
}

export interface EventEnvelope {
  agent_id?: string;
  agent_type?: string;
  background_tasks?: BackgroundTask[];
  cli: CliKind;
  cli_version: string;
  cwd?: string;
  event_id: string;
  event_name: string;
  last_assistant_message?: string;
  model?: string;
  notification_type?: string;
  occurred_at: string;
  // The session whose shell launched this CLI, read from an inherited environment variable.
  parent_session_id?: string;
  dropped_tool_events?: number;
  prompt?: string;
  pulse_count?: number;
  repo?: RepoRef;
  sender_version: string;
  session_id: string;
  // SessionStart source ("startup", "resume", "clear", "compact").
  source?: string;
  t3_thread_id?: string;
  // Explicit marker set when T3CODE_THREAD_ID was present on the machine but invalid.
  t3_thread_id_invalid?: boolean;
  tool_name?: string;
  // Codex turn_id or Claude Code prompt_id.
  turn_id?: string;
  v: 1;
}

export interface SessionRow {
  activity: Activity;
  attention: Attention;
  attention_evidence: AttentionEvidence | null;
  background_tasks: BackgroundTask[];
  board_seq: number;
  cli: CliKind;
  // The machine clock epoch observed_at was read in. A clock that is set back starts a new epoch.
  clock_epoch?: number;
  cwd: string;
  dropped_tool_events: number;
  last_event_at: string;
  last_message: string;
  last_prompt: string;
  last_run: RunRow | null;
  last_tool: string | null;
  // Whether the last tool event was a start or a finish. Null when no tool was seen.
  last_tool_phase: "finished" | "started" | null;
  lifecycle: Lifecycle;
  machine_id: string;
  model: string | null;
  // The occurred_at of the newest main-agent event applied to this row. Ordering guard only.
  observed_at: string | null;
  parent_session_id: string | null;
  repo: RepoRef | null;
  run: RunState | null;
  // The last_event_at up to which this row's run state was maintained by the current normalizer.
  run_synced_at?: string | null;
  session_id: string;
  subagent_count: number;
  subagents: SubagentInfo[];
  // Raw occurred_at of the newest Stop reporting zero subagents. Ordering guard only.
  subagents_cleared_at?: string | null;
  subagents_cleared_epoch?: number;
  t3_thread_id: string | null;
  // True when the session reported a present-but-invalid T3CODE_THREAD_ID.
  t3_thread_id_invalid?: boolean;
  title: string;
  tool_pulses: number;
  // Concurrent actors currently waiting for a person, oldest first, one entry per actor.
  waiters?: SessionWaiter[];
}

export interface StoredEvent {
  board_seq: number;
  envelope: EventEnvelope;
  machine_id: string;
  received_at: string;
}

export interface MachineRow {
  // Enabled sender capabilities (e.g. "github", "queues", "t3").
  // [] means none enabled; null or absent means the sender predates feature reporting.
  features?: string[] | null;
  last_heartbeat_at: string;
  machine_id: string;
  sender_version: string;
  spool_depth: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function str(value: unknown, maxLength?: number): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  if (maxLength !== undefined && value.length > maxLength) return undefined;
  return value;
}

function boundedText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  return truncate(value, maxLength);
}

function safeTokenStr(value: unknown, maxLength: number): string | undefined {
  const parsed = str(value, maxLength);
  if (!parsed) return undefined;
  if (/[\r\n\0]/.test(parsed)) return undefined;
  return parsed;
}

function parseRepoRef(value: unknown): RepoRef | undefined {
  if (!isRecord(value)) return undefined;
  const name = safeTokenStr(value.name, ID_LIMIT);
  if (!name || typeof value.worktree !== "boolean") return undefined;
  let branch: string | null = null;
  if (value.branch !== undefined && value.branch !== null) {
    const parsed = safeTokenStr(value.branch, ID_LIMIT);
    if (!parsed) return undefined;
    branch = parsed;
  }
  let host: string | null = null;
  if (value.host !== undefined && value.host !== null) {
    const parsed = safeTokenStr(value.host, ID_LIMIT);
    if (!parsed || /[\s@/:]/.test(parsed)) return undefined;
    host = parsed;
  }
  let slug: string | null = null;
  if (value.slug !== undefined && value.slug !== null) {
    const parsed = safeTokenStr(value.slug, ID_LIMIT);
    if (!parsed || /[\s@:]/.test(parsed) || !parsed.includes("/")) return undefined;
    slug = parsed;
  }
  return { branch, host, name, slug, worktree: value.worktree };
}

function parseBackgroundTasks(value: unknown): BackgroundTask[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_BACKGROUND_TASKS) return undefined;
  const tasks: BackgroundTask[] = [];
  for (const item of value) {
    if (!isRecord(item)) return undefined;
    const type = safeTokenStr(item.type, SOURCE_LIMIT);
    if (
      !type ||
      typeof item.count !== "number" ||
      !Number.isInteger(item.count) ||
      item.count < 0 ||
      item.count > MAX_BACKGROUND_TASK_COUNT
    ) {
      return undefined;
    }
    tasks.push({ count: item.count, type });
  }
  return tasks;
}

export function parseEnvelope(value: unknown): EventEnvelope {
  if (!isRecord(value)) throw new Error("envelope must be an object");
  if (value.v !== 1) throw new Error("envelope v must be 1");
  const cli = value.cli;
  if (cli !== "claude-code" && cli !== "codex") throw new Error("envelope cli is invalid");
  const eventId = safeTokenStr(value.event_id, ID_LIMIT);
  const sessionId = safeTokenStr(value.session_id, ID_LIMIT);
  const eventName = safeTokenStr(value.event_name, SHORT_FIELD_LIMIT);
  const occurredAt = safeTokenStr(value.occurred_at, SOURCE_LIMIT);
  if (!eventId || !sessionId || !eventName || !occurredAt) {
    throw new Error("envelope is missing a required field");
  }
  const envelope: EventEnvelope = {
    cli,
    cli_version: safeTokenStr(value.cli_version, SHORT_FIELD_LIMIT) ?? "unknown",
    event_id: eventId,
    event_name: eventName,
    occurred_at: occurredAt,
    sender_version: safeTokenStr(value.sender_version, SOURCE_LIMIT) ?? "unknown",
    session_id: sessionId,
    v: 1,
  };
  if (value.pulse_count !== undefined) {
    if (
      typeof value.pulse_count !== "number" ||
      !Number.isInteger(value.pulse_count) ||
      value.pulse_count < 1 ||
      value.pulse_count > 10_000
    ) {
      throw new Error("envelope pulse_count is invalid");
    }
    envelope.pulse_count = value.pulse_count;
  }
  if (value.dropped_tool_events !== undefined) {
    if (
      typeof value.dropped_tool_events !== "number" ||
      !Number.isInteger(value.dropped_tool_events) ||
      value.dropped_tool_events < 0 ||
      value.dropped_tool_events > 1_000_000
    ) {
      throw new Error("envelope dropped_tool_events is invalid");
    }
    envelope.dropped_tool_events = value.dropped_tool_events;
  }
  const agentId = safeTokenStr(value.agent_id, ID_LIMIT);
  if (agentId !== undefined) envelope.agent_id = agentId;
  const agentType = safeTokenStr(value.agent_type, SHORT_FIELD_LIMIT);
  if (agentType !== undefined) envelope.agent_type = agentType;
  const cwd = safeTokenStr(value.cwd, PATH_LIMIT);
  if (cwd !== undefined) envelope.cwd = cwd;
  const lastMessage = boundedText(value.last_assistant_message, ENVELOPE_TEXT_LIMIT);
  if (lastMessage !== undefined) envelope.last_assistant_message = lastMessage;
  const model = safeTokenStr(value.model, SHORT_FIELD_LIMIT);
  if (model !== undefined) envelope.model = model;
  const notificationType = safeTokenStr(value.notification_type, ID_LIMIT);
  if (notificationType !== undefined) envelope.notification_type = notificationType;
  const parentSessionId = safeTokenStr(value.parent_session_id, ID_LIMIT);
  if (parentSessionId !== undefined) envelope.parent_session_id = parentSessionId;
  const prompt = boundedText(value.prompt, ENVELOPE_TEXT_LIMIT);
  if (prompt !== undefined) envelope.prompt = prompt;
  const source = safeTokenStr(value.source, SOURCE_LIMIT);
  if (source !== undefined) envelope.source = source;
  if (value.t3_thread_id_invalid === true) {
    envelope.t3_thread_id_invalid = true;
  } else {
    const t3ThreadId = safeTokenStr(value.t3_thread_id, T3_ID_LIMIT);
    if (t3ThreadId !== undefined) {
      envelope.t3_thread_id = t3ThreadId;
    } else if (typeof value.t3_thread_id === "string" && value.t3_thread_id.length > 0) {
      envelope.t3_thread_id_invalid = true;
    }
  }
  const toolName = safeTokenStr(value.tool_name, ID_LIMIT);
  if (toolName !== undefined) envelope.tool_name = toolName;
  const turnId = safeTokenStr(value.turn_id, ID_LIMIT);
  if (turnId !== undefined) envelope.turn_id = turnId;
  const repo = parseRepoRef(value.repo);
  if (repo !== undefined) envelope.repo = repo;
  const backgroundTasks = parseBackgroundTasks(value.background_tasks);
  if (backgroundTasks !== undefined) envelope.background_tasks = backgroundTasks;
  return envelope;
}

const REPO_SLUG_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const BRANCH_RE = /^[^\s\r\n\0]+$/;

export function parsePullRequestReport(
  value: unknown,
  machineId: string,
  nowIso: string,
): PullRequestRow {
  if (!isRecord(value)) throw new Error("pull request must be an object");
  if ("url" in value && value.url !== undefined) {
    throw new Error("pull request url is not accepted");
  }
  const repo = safeTokenStr(value.repo, ID_LIMIT);
  if (!repo || !REPO_SLUG_RE.test(repo)) throw new Error("pull request repo is invalid");
  const branch = safeTokenStr(value.branch, ID_LIMIT);
  if (!branch || !BRANCH_RE.test(branch) || branch.includes("://")) {
    throw new Error("pull request branch is invalid");
  }
  const num = value.number;
  if (typeof num !== "number" || !Number.isInteger(num) || num < 1 || num > 10_000_000) {
    throw new Error("pull request number is invalid");
  }
  const state = value.state;
  if (state !== "open" && state !== "closed" && state !== "merged") {
    throw new Error("pull request state is invalid");
  }
  if (typeof value.is_draft !== "boolean") {
    throw new Error("pull request is_draft must be a boolean");
  }
  const title = typeof value.title === "string" ? truncate(value.title, TITLE_LIMIT) : "";
  const review = value.review ?? null;
  if (
    review !== null &&
    review !== "approved" &&
    review !== "changes_requested" &&
    review !== "review_required"
  ) {
    throw new Error("pull request review is invalid");
  }
  if (!isRecord(value.checks)) throw new Error("pull request checks must be an object");
  const failed = value.checks.failed;
  const passed = value.checks.passed;
  const pending = value.checks.pending;
  if (
    typeof failed !== "number" ||
    !Number.isInteger(failed) ||
    failed < 0 ||
    failed > 10_000 ||
    typeof passed !== "number" ||
    !Number.isInteger(passed) ||
    passed < 0 ||
    passed > 10_000 ||
    typeof pending !== "number" ||
    !Number.isInteger(pending) ||
    pending < 0 ||
    pending > 10_000
  ) {
    throw new Error("pull request checks are invalid");
  }
  const issues: number[] = [];
  if (Array.isArray(value.issues)) {
    const seen = new Set<number>();
    for (const item of value.issues) {
      if (typeof item === "number" && Number.isInteger(item) && item > 0 && item <= 10_000_000) {
        if (!seen.has(item)) {
          seen.add(item);
          issues.push(item);
          if (issues.length >= 20) break;
        }
      }
    }
  }
  let checkedAt = nowIso;
  if (typeof value.checked_at === "string") {
    const parsedMs = Date.parse(value.checked_at);
    const nowMs = Date.parse(nowIso);
    if (Number.isFinite(parsedMs) && Number.isFinite(nowMs)) {
      checkedAt = new Date(Math.min(parsedMs, nowMs)).toISOString();
    }
  }
  return {
    branch,
    checked_at: checkedAt,
    checks: { failed, passed, pending },
    is_draft: value.is_draft,
    issues,
    machine_id: machineId,
    number: num,
    repo,
    review,
    state,
    title,
  };
}
