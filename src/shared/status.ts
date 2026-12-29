import type { MachineRow, SessionRow, SubagentInfo } from "./envelope.js";
import { PERF } from "./perf.js";
import type { T3ThreadRow } from "./t3.js";

// What the board can honestly say about a session right now.
// working: running with a recent event. quiet: running, but nothing arrived for a while.
// waiting: a person has to act. stale: active on paper, silent for so long it is likely gone.
// unconfirmed: the machine is offline, so the last state cannot be checked.
export type AgentState =
  | "ended"
  | "failed"
  | "idle"
  | "quiet"
  | "stale"
  | "unconfirmed"
  | "unknown"
  | "waiting"
  | "working";

export const QUIET_MS = 300_000;
export const STALE_MS = 86_400_000;

export interface MachineLoad {
  machine_id: string;
  online: boolean;
  // Working main agents, subagents and T3 Code threads that no hook reports.
  working: number;
}

export interface BoardSummary {
  idle: number;
  machines: MachineLoad[];
  quiet: number;
  stale: number;
  unconfirmed: number;
  unknown: number;
  waiting: number;
  // Distinct agents with recent evidence of work. Background tasks are never included.
  working: number;
  working_main: number;
  working_subagents: number;
  // Running T3 Code threads that no hook session stands for.
  working_threads: number;
}

export function machineOnlineAt(machine: MachineRow, nowMs: number): boolean {
  return nowMs - Date.parse(machine.last_heartbeat_at) < PERF.machineStaleMs;
}

// Newest activity of the session, including its subagents. A main agent that waits for its
// subagents is not silent.
export function lastActivityAt(session: SessionRow): string {
  let latest = session.last_event_at;
  for (const agent of session.subagents) {
    if (agent.last_event_at && agent.last_event_at > latest) latest = agent.last_event_at;
  }
  return latest;
}

export function sessionState(session: SessionRow, online: boolean, nowMs: number): AgentState {
  if (session.lifecycle !== "active") return session.lifecycle;
  if (!online) return "unconfirmed";
  const silentMs = nowMs - Date.parse(lastActivityAt(session));
  // A wait can legitimately last over a weekend, so it never fades into "stale".
  if (session.attention !== "none") return "waiting";
  if (silentMs > STALE_MS) return "stale";
  if (session.activity !== "running") return session.activity;
  return silentMs > QUIET_MS ? "quiet" : "working";
}

// What a subagent waits for a person to do. Null when it does not wait. Several can wait at once;
// rows from before `waiters` name only one.
export function subagentWait(
  session: SessionRow,
  agent: SubagentInfo,
): { at: string; kind: Exclude<SessionRow["attention"], "none"> } | null {
  if (session.attention === "none") return null;
  if (session.waiters) {
    return session.waiters.find((waiter) => waiter.agent_id === agent.agent_id) ?? null;
  }
  const evidence = session.attention_evidence;
  return evidence?.agent_id === agent.agent_id
    ? { at: evidence.at, kind: session.attention }
    : null;
}

export function subagentWorking(
  session: SessionRow,
  agent: SubagentInfo,
  online: boolean,
  nowMs: number,
): boolean {
  if (session.lifecycle !== "active" || !online || agent.status !== "running") return false;
  if (subagentWait(session, agent)) return false;
  const seen = agent.last_event_at ?? agent.started_at ?? session.last_event_at;
  return nowMs - Date.parse(seen) <= QUIET_MS;
}

// Stands in the evidence of a wait that only the T3 Code thread list reported.
// Whether instructions belong to a T3 Code thread. A session started by another one only inherits
// the thread id of its parent.
export function inT3Thread(
  session: Pick<SessionRow, "parent_session_id" | "t3_thread_id" | "t3_thread_id_invalid">,
): boolean {
  return Boolean(
    (session.t3_thread_id || session.t3_thread_id_invalid) && !session.parent_session_id,
  );
}

export const T3_WAIT_EVENT = "T3Thread";

const PROVIDER_CLI: [RegExp, SessionRow["cli"]][] = [
  [/claude/i, "claude-code"],
  [/codex/i, "codex"],
];

// Of several sessions that name one thread, the one at work speaks for it, else the newest.
function speaker(named: SessionRow[]): SessionRow | undefined {
  const busy = (row: SessionRow) => Number(row.activity === "running" || row.attention !== "none");
  return named
    .filter((session) => session.lifecycle === "active")
    .sort((a, b) => busy(b) - busy(a) || lastActivityAt(b).localeCompare(lastActivityAt(a)))[0];
}

// A question T3 Code shows in its own window reaches no hook. The session waits when its main agent
// was last heard before the question. News from a subagent is no answer.
function askedInThread(session: SessionRow, thread: T3ThreadRow): SessionRow | null {
  const at = thread.waiting_since;
  if (thread.state !== "waiting" || at === null || session.last_event_at >= at) return null;
  // The thread list does not say who asks. A wait the hooks reported is most likely the same one.
  if (session.attention !== "none") return null;
  const wait = { agent_id: null, at, event_name: T3_WAIT_EVENT, tool_name: null };
  return {
    ...session,
    attention: "needs_input",
    attention_evidence: wait,
    waiters: [{ ...wait, kind: "needs_input" }],
  };
}

function mainWaits(session: SessionRow): boolean {
  if (session.attention === "none") return false;
  if (session.waiters) return session.waiters.some((waiter) => waiter.agent_id === null);
  return !session.attention_evidence?.agent_id;
}

// A run the thread began after the main agent rested, or while the session has been silent for a
// day, is news that no hook reported.
function ranWithoutHooks(session: SessionRow, thread: T3ThreadRow, nowMs: number): boolean {
  if (thread.state !== "running" || mainWaits(session)) return false;
  if (nowMs - Date.parse(lastActivityAt(session)) > STALE_MS) return true;
  if (session.activity === "running") return false;
  return thread.running_since !== null && thread.running_since > session.last_event_at;
}

function mayBeThread(session: SessionRow, thread: T3ThreadRow, nowMs: number): boolean {
  if (session.machine_id !== thread.machine_id || session.t3_thread_id) return false;
  if (session.lifecycle !== "active" || session.activity === "idle") return false;
  if (nowMs - Date.parse(lastActivityAt(session)) > STALE_MS) return false;
  const cli = PROVIDER_CLI.find(([pattern]) => pattern.test(thread.provider))?.[1];
  return thread.cwd !== null && session.cwd === thread.cwd && session.cli === cli;
}

// Its subagents still report through the hooks, so the row stays and takes over the new run.
function runningInThread(session: SessionRow, thread: T3ThreadRow): SessionRow {
  const run = {
    prompt: "",
    run_id: `t3:${thread.thread_id}`,
    start_basis: "observed" as const,
    started_at: thread.running_since ?? thread.updated_at,
    subagents_started: 0,
    tool_pulses: 0,
    turn_id: null,
    waits: [],
  };
  return { ...session, activity: "running", run };
}

export interface JoinedAgents {
  // Sessions as they stand once the threads are known. One that its thread has left behind is gone.
  sessions: SessionRow[];
  // Threads at work or waiting for a person that no session stands for.
  threads: T3ThreadRow[];
}

// One agent can be known from hooks and from T3 Code. Hooks are faster and more precise, so a
// session that names the thread stands for it, and takes over a question only T3 Code knows about.
// A session that cannot name its thread, but runs the same CLI in the same folder, stands for one
// such thread and no more. The caller passes only threads of machines whose last report is fresh.
export function joinThreads(
  sessions: Iterable<SessionRow>,
  threads: Iterable<T3ThreadRow>,
  nowMs: number,
): JoinedAgents {
  const rows = new Map([...sessions].map((session) => [session.session_id, session]));
  const unnamed = new Set([...rows.values()].filter((session) => !session.t3_thread_id));
  const alone = [...threads].filter((thread) => {
    if (thread.state !== "running" && thread.state !== "waiting") return false;
    const named = [...rows.values()].filter(
      (session) =>
        session.machine_id === thread.machine_id && session.t3_thread_id === thread.thread_id,
    );
    const since = thread.state === "waiting" ? thread.waiting_since : thread.running_since;
    let stand = speaker(named);
    if (!stand) {
      // The thread list can be a moment behind a session that just ended.
      if (since && named.some((session) => lastActivityAt(session) >= since)) return false;
      stand = [...unnamed].find((session) => mayBeThread(session, thread, nowMs));
      if (!stand) return true;
      unnamed.delete(stand);
    }
    if (named.includes(stand) && ranWithoutHooks(stand, thread, nowMs)) {
      const row = stand;
      const helped =
        row.attention !== "none" ||
        row.subagents.some((agent) => subagentWorking(row, agent, true, nowMs));
      if (helped) {
        rows.set(row.session_id, runningInThread(row, thread));
        return false;
      }
      rows.delete(row.session_id);
      return true;
    }
    const asked = askedInThread(stand, thread);
    if (asked) rows.set(asked.session_id, asked);
    return false;
  });
  return { sessions: [...rows.values()], threads: alone };
}

export function summarizeBoard(
  sessions: Iterable<SessionRow>,
  machines: Iterable<MachineRow>,
  nowMs: number,
  isOnline: (machine: MachineRow) => boolean = (machine) => machineOnlineAt(machine, nowMs),
  // Threads of machines whose last thread report is fresh.
  threads: Iterable<T3ThreadRow> = [],
): BoardSummary {
  const joined = joinThreads(sessions, threads, nowMs);
  const loads = new Map<string, MachineLoad>();
  for (const machine of machines) {
    loads.set(machine.machine_id, {
      machine_id: machine.machine_id,
      online: isOnline(machine),
      working: 0,
    });
  }
  const summary: BoardSummary = {
    idle: 0,
    machines: [],
    quiet: 0,
    stale: 0,
    unconfirmed: 0,
    unknown: 0,
    waiting: 0,
    working: 0,
    working_main: 0,
    working_subagents: 0,
    working_threads: 0,
  };
  for (const session of joined.sessions) {
    const load = loads.get(session.machine_id);
    const online = load?.online ?? false;
    const state = sessionState(session, online, nowMs);
    if (state === "ended" || state === "failed") continue;
    let working = 0;
    if (state === "working") {
      summary.working_main += 1;
      working += 1;
    } else {
      summary[state] += 1;
    }
    for (const agent of session.subagents) {
      if (!subagentWorking(session, agent, online, nowMs)) continue;
      summary.working_subagents += 1;
      working += 1;
    }
    if (load) load.working += working;
  }
  for (const thread of joined.threads) {
    const load = loads.get(thread.machine_id);
    if (!load?.online) continue;
    if (thread.state === "waiting") {
      summary.waiting += 1;
      continue;
    }
    summary.working_threads += 1;
    load.working += 1;
  }
  summary.working = summary.working_main + summary.working_subagents + summary.working_threads;
  summary.machines = [...loads.values()];
  return summary;
}
