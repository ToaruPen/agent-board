import { PERF } from "../shared/perf.js";
import { type ProjectRef, resolveProjects } from "../shared/project.js";
import {
  type AgentState,
  joinThreads,
  machineOnlineAt,
  sessionState,
  subagentWorking,
  summarizeBoard,
} from "../shared/status.js";
import { type T3ThreadState, T3_STALE_MS } from "../shared/t3.js";
import type { BoardService } from "./store.js";

const AGENT_STATES: readonly AgentState[] = [
  "ended",
  "failed",
  "idle",
  "quiet",
  "stale",
  "unconfirmed",
  "unknown",
  "waiting",
  "working",
];

const TOOLS = [
  {
    description:
      "Get a read-only summary of the live board: working agent counts (main, subagents, and unlinked T3 Code threads), waiting rows, per-machine load, and per-project breakdown. Both projects and waiting include hook-reported sessions (source 'session') and unlinked running or waiting T3 Code threads (source 't3') from online machines whose T3 poll is fresh (within 180 seconds, polled roughly every 60 seconds). Inferred/caveated fields: 'quiet' (running with no event for 5 minutes), 'stale' (active with no event for 24 hours), 'unconfirmed' (machine heartbeat older than 120 seconds), project grouping with basis 'path' (guessed from cwd or T3 project name when repository metadata is absent), subagent stops with stop_basis 'inferred', and T3 waiting_since/running_since as first-observed lower bounds.",
    inputSchema: {
      properties: {},
      type: "object",
    },
    name: "get_board_summary",
  },
  {
    description:
      "List current agent sessions with bounded pagination and optional machine_id, state, and project filters. Inferred fields: 'quiet', 'stale', and 'unconfirmed' states are inferred from event silence and machine heartbeat age; project matching falls back to path-based inference when repository metadata is absent.",
    inputSchema: {
      properties: {
        limit: { maximum: PERF.mcpMaxLimit, minimum: 1, type: "number" },
        machine_id: { type: "string" },
        offset: { minimum: 0, type: "number" },
        project: { type: "string" },
        state: { enum: AGENT_STATES, type: "string" },
      },
      type: "object",
    },
    name: "list_sessions",
  },
  {
    description:
      "Get one agent session by id. Inferred fields on the row: open runs with start_basis 'observed' missed their opening prompt, and subagents with stop_basis 'inferred' ended without an explicit SubagentStop event.",
    inputSchema: {
      properties: { session_id: { type: "string" } },
      required: ["session_id"],
      type: "object",
    },
    name: "get_session",
  },
  {
    description: "Get recent stored events for one session with a hard limit.",
    inputSchema: {
      properties: {
        limit: { maximum: PERF.recentEventsMaxLimit, minimum: 1, type: "number" },
        session_id: { type: "string" },
      },
      required: ["session_id"],
      type: "object",
    },
    name: "get_recent_events",
  },
  {
    description:
      "List finished agent runs, newest ended_at first, with optional since ISO timestamp, session_id filter, and bounded limit. Inferred fields: runs with start_basis 'observed' missed their opening prompt (started_at is a lower bound), and runs with outcome 'unknown' closed without an observed Stop, Interrupt, or SessionEnd (ended_at is the last recorded activity).",
    inputSchema: {
      properties: {
        limit: { maximum: PERF.runsMaxLimit, minimum: 1, type: "number" },
        session_id: { type: "string" },
        since: { type: "string" },
      },
      type: "object",
    },
    name: "list_runs",
  },
  {
    description:
      "Get read-only machine job queue snapshots, wait-time statistics, and observation coverage across machines. Inferred/caveated fields: slots are queue reservations (not CPU usage), dead tickets are excluded via read-only OS open-file checks, short jobs finishing between polls are missed (reflected in coverage), enqueued_basis 'first_seen' is a lower bound, and ended_at is null when a job ended during a polling gap.",
    inputSchema: {
      properties: {
        hours: { enum: [24, 168, 720], type: "number" },
      },
      type: "object",
    },
    name: "get_machine_queues",
  },
  {
    description:
      "List T3 Code projects and threads reported by machines with t3_enabled, with optional machine_id, project_id, state, and limit filters. Inferred/caveated fields: polled roughly every 60 seconds (stale after 180 seconds), running_since and waiting_since are first-observed lower bounds, list omits delegated child threads unless linked from hook sessions, and message texts are never included.",
    inputSchema: {
      properties: {
        limit: { maximum: PERF.t3MaxThreadsPerMachine, minimum: 1, type: "number" },
        machine_id: { type: "string" },
        project_id: { type: "string" },
        state: { enum: ["failed", "idle", "running", "unknown", "waiting"], type: "string" },
      },
      type: "object",
    },
    name: "list_t3_threads",
  },
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isAgentState(value: unknown): value is AgentState {
  return typeof value === "string" && (AGENT_STATES as readonly string[]).includes(value);
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    status,
  });
}

function result(id: unknown, value: unknown): Response {
  return json({ id, jsonrpc: "2.0", result: value });
}

function error(id: unknown, code: number, message: string): Response {
  return json({ error: { code, message }, id, jsonrpc: "2.0" });
}

function bounded(value: unknown, fallback: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(value)));
}

function toolResult(value: unknown): Record<string, unknown> {
  return {
    content: [{ text: JSON.stringify(value), type: "text" }],
    structuredContent: isRecord(value) ? value : { value },
  };
}

interface ProjectBreakdown extends ProjectRef {
  idle: number;
  quiet: number;
  sessions: number;
  stale: number;
  threads: number;
  unconfirmed: number;
  unknown: number;
  waiting: number;
  working: number;
  working_main: number;
  working_subagents: number;
  working_threads: number;
}

// Threads of online machines whose last report is fresh. Older ones say nothing about now.
function readThreads(service: BoardService, onlineByMachine: Map<string, boolean>, nowMs: number) {
  const t3 = service.listT3();
  const freshT3Machines = new Set(
    t3.sources
      .filter(
        (src) =>
          src.status === "ok" &&
          (onlineByMachine.get(src.machine_id) ?? false) &&
          nowMs - Date.parse(src.observed_at) <= T3_STALE_MS,
      )
      .map((src) => src.machine_id),
  );
  const freshThreads = t3.threads.filter((thread) => freshT3Machines.has(thread.machine_id));
  return { freshThreads, t3 };
}

function buildBoardSummary(service: BoardService, nowMs: number): Record<string, unknown> {
  const sessions = service.listBoardSessions();
  const machines = service.listMachines();
  const onlineByMachine = new Map<string, boolean>();
  for (const machine of machines) {
    onlineByMachine.set(machine.machine_id, machineOnlineAt(machine, nowMs));
  }
  const { freshThreads, t3 } = readThreads(service, onlineByMachine, nowMs);
  const summary = summarizeBoard(sessions, machines, nowMs, undefined, freshThreads);
  const { sessions: joined, threads: t3Only } = joinThreads(sessions, freshThreads, nowMs);
  const t3ProjectNames = new Map<string, string>();
  for (const src of t3.sources) {
    for (const proj of src.projects) {
      t3ProjectNames.set(`${src.machine_id}\0${proj.project_id}`, proj.name);
    }
  }
  const projectOf = resolveProjects([
    ...sessions,
    ...t3Only.map((thread) => ({ cwd: thread.cwd ?? "", repo: thread.repo })),
  ]);
  const projects = new Map<string, ProjectBreakdown>();
  const waiting: Array<Record<string, unknown>> = [];

  const getBucket = (proj: ProjectRef): ProjectBreakdown => {
    const key = proj.key || "(unknown)";
    let bucket = projects.get(key);
    if (!bucket) {
      bucket = {
        basis: proj.basis,
        idle: 0,
        key: proj.key,
        name: proj.name,
        quiet: 0,
        sessions: 0,
        stale: 0,
        threads: 0,
        unconfirmed: 0,
        unknown: 0,
        waiting: 0,
        working: 0,
        working_main: 0,
        working_subagents: 0,
        working_threads: 0,
      };
      projects.set(key, bucket);
    } else if (bucket.basis === "path" && proj.basis === "git") {
      bucket.basis = "git";
    }
    return bucket;
  };

  for (const session of joined) {
    const online = onlineByMachine.get(session.machine_id) ?? false;
    const state = sessionState(session, online, nowMs);
    if (state === "ended" || state === "failed") continue;
    const proj = projectOf(session);
    const bucket = getBucket(proj);
    bucket.sessions += 1;
    if (state === "working") {
      bucket.working_main += 1;
    } else {
      bucket[state] += 1;
    }
    for (const agent of session.subagents) {
      if (subagentWorking(session, agent, online, nowMs)) {
        bucket.working_subagents += 1;
      }
    }
    bucket.working = bucket.working_main + bucket.working_subagents + bucket.working_threads;
    if (state === "waiting") {
      waiting.push({
        attention: session.attention,
        attention_evidence: session.attention_evidence,
        cli: session.cli,
        last_event_at: session.last_event_at,
        machine_id: session.machine_id,
        project: proj,
        session_id: session.session_id,
        source: "session",
        title: session.title,
      });
    }
  }

  for (const thread of t3Only) {
    let proj = projectOf({ cwd: thread.cwd ?? "", repo: thread.repo });
    if (!proj.key) {
      const t3Name = t3ProjectNames.get(`${thread.machine_id}\0${thread.project_id}`);
      if (t3Name) {
        proj = projectOf({ cwd: `/${t3Name}`, repo: null });
      }
    }
    const bucket = getBucket(proj);
    bucket.threads += 1;
    if (thread.state === "waiting") {
      bucket.waiting += 1;
      waiting.push({
        attention: "needs_input",
        link: thread.link,
        machine_id: thread.machine_id,
        project: proj,
        provider: thread.provider,
        source: "t3",
        thread_id: thread.thread_id,
        title: thread.title,
        updated_at: thread.updated_at,
        waiting_since: thread.waiting_since,
      });
    } else {
      bucket.working_threads += 1;
    }
    bucket.working = bucket.working_main + bucket.working_subagents + bucket.working_threads;
  }

  return {
    ...summary,
    projects: [...projects.values()].sort(
      (a, b) => b.working - a.working || b.waiting - a.waiting || a.key.localeCompare(b.key),
    ),
    server_time: new Date(nowMs).toISOString(),
    waiting,
  };
}

export async function handleMcpRequest(request: Request, service: BoardService): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return error(null, -32700, "parse error");
  }
  if (!isRecord(body) || typeof body.method !== "string") {
    return error(null, -32600, "invalid request");
  }
  const id = body.id ?? null;
  if (body.method === "notifications/initialized" || body.method === "notifications/cancelled") {
    return new Response(null, { status: 202 });
  }
  if (body.method === "initialize") {
    return result(id, {
      capabilities: { tools: {} },
      protocolVersion:
        isRecord(body.params) && typeof body.params.protocolVersion === "string"
          ? body.params.protocolVersion
          : "2025-03-26",
      serverInfo: { name: "agent-board", version: "0.2.0" },
    });
  }
  if (body.method === "ping") return result(id, {});
  if (body.method === "tools/list") return result(id, { tools: TOOLS });
  if (body.method !== "tools/call") return error(id, -32601, "method not found");
  const params = isRecord(body.params) ? body.params : {};
  const args = isRecord(params.arguments) ? params.arguments : {};
  const name = params.name;
  try {
    if (name === "get_board_summary") {
      return result(id, toolResult(buildBoardSummary(service, Date.now())));
    }
    if (name === "list_sessions") {
      const limit = bounded(args.limit, PERF.mcpDefaultLimit, PERF.mcpMaxLimit);
      const offset = typeof args.offset === "number" ? Math.max(0, Math.floor(args.offset)) : 0;
      const machine = typeof args.machine_id === "string" ? args.machine_id : undefined;
      const stateFilter = args.state !== undefined ? args.state : undefined;
      if (stateFilter !== undefined && !isAgentState(stateFilter)) {
        return error(id, -32602, "invalid state filter");
      }
      const projectFilter =
        typeof args.project === "string" && args.project.trim().length > 0
          ? args.project.trim().toLowerCase()
          : undefined;
      if (!stateFilter && !projectFilter) {
        return result(id, toolResult({ sessions: service.listSessions(machine, limit, offset) }));
      }
      const nowMs = Date.now();
      const all = service.listSessions(machine, PERF.sessionsGlobalCap, 0);
      const machines = service.listMachines();
      const onlineByMachine = new Map<string, boolean>();
      for (const m of machines) onlineByMachine.set(m.machine_id, machineOnlineAt(m, nowMs));
      const projectOf = resolveProjects(all);
      const { freshThreads } = readThreads(service, onlineByMachine, nowMs);
      const joined = joinThreads(all, freshThreads, nowMs).sessions;
      // A state filter counts as the summary does. Without one, every session is listed.
      const filtered = (stateFilter ? joined : all).filter((session) => {
        if (stateFilter) {
          const online = onlineByMachine.get(session.machine_id) ?? false;
          if (sessionState(session, online, nowMs) !== stateFilter) return false;
        }
        if (projectFilter) {
          const proj = projectOf(session);
          if (proj.key !== projectFilter && proj.name.toLowerCase() !== projectFilter) {
            return false;
          }
        }
        return true;
      });
      return result(id, toolResult({ sessions: filtered.slice(offset, offset + limit) }));
    }
    if (name === "get_session") {
      if (typeof args.session_id !== "string") return error(id, -32602, "session_id is required");
      const session = service.getSession(args.session_id);
      if (!session) return result(id, toolResult({ found: false, session: null }));
      return result(id, toolResult({ found: true, session }));
    }
    if (name === "get_recent_events") {
      if (typeof args.session_id !== "string") return error(id, -32602, "session_id is required");
      const limit = bounded(args.limit, PERF.recentEventsDefaultLimit, PERF.recentEventsMaxLimit);
      return result(id, toolResult({ events: service.recentEvents(args.session_id, limit) }));
    }
    if (name === "list_runs") {
      const limit = bounded(args.limit, PERF.runsDefaultLimit, PERF.runsMaxLimit);
      const sessionId = typeof args.session_id === "string" ? args.session_id : undefined;
      const since = typeof args.since === "string" ? args.since : undefined;
      return result(
        id,
        toolResult(
          service.listRuns({
            limit,
            ...(sessionId ? { sessionId } : {}),
            ...(since ? { since } : {}),
          }),
        ),
      );
    }
    if (name === "get_machine_queues") {
      const hours = args.hours === 168 || args.hours === 720 ? args.hours : 24;
      return result(
        id,
        toolResult({
          queues: service.listQueueSources(),
          stats: service.queueStats(hours),
        }),
      );
    }
    if (name === "list_t3_threads") {
      const limit = bounded(args.limit, PERF.mcpDefaultLimit, PERF.t3MaxThreadsPerMachine);
      const machineId = typeof args.machine_id === "string" ? args.machine_id : undefined;
      const projectId = typeof args.project_id === "string" ? args.project_id : undefined;
      const stateFilter =
        args.state === "failed" ||
        args.state === "idle" ||
        args.state === "running" ||
        args.state === "unknown" ||
        args.state === "waiting"
          ? (args.state as T3ThreadState)
          : undefined;
      const { sources, threads } = service.listT3();
      const filteredSources = machineId
        ? sources.filter((s) => s.machine_id === machineId)
        : sources;
      const filteredThreads = threads
        .filter((thread) => {
          if (machineId && thread.machine_id !== machineId) return false;
          if (projectId && thread.project_id !== projectId) return false;
          if (stateFilter && thread.state !== stateFilter) return false;
          return true;
        })
        .slice(0, limit);
      return result(id, toolResult({ sources: filteredSources, threads: filteredThreads }));
    }
  } catch (caught) {
    return error(id, -32603, caught instanceof Error ? caught.message : "internal error");
  }
  return error(id, -32602, "unknown tool");
}
