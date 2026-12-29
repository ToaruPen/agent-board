import type {
  MachineRow,
  PullRequestRow,
  RunRow,
  SessionRow,
  StoredEvent,
  SubagentInfo,
} from "../shared/envelope.js";
import { TITLE_LIMIT } from "../shared/limits.js";
import { PERF } from "../shared/perf.js";
import { type ProjectRef, resolveProjects } from "../shared/project.js";
import { type QueueSourceRow, queueHealth } from "../shared/queue.js";
import {
  type AgentState,
  type BoardSummary,
  type JoinedAgents,
  joinThreads,
  lastActivityAt,
  sessionState,
  summarizeBoard,
} from "../shared/status.js";
import { type T3SourceRow, type T3ThreadRow, T3_STALE_MS } from "../shared/t3.js";
import { type Kind, LABEL, MARKER } from "./labels.js";
import { secs } from "./time.js";

export type Conn = "connecting" | "live" | "lost";
export type MachineState = "fresh" | "backlog" | "silent";

export const STALE_S = PERF.machineStaleMs / 1000;
const FAILED_RED_S = 86_400;

export const sessions = new Map<string, SessionRow>();
export const machines = new Map<string, MachineRow>();
// Server-pushed online state per machine. Machines absent here age locally.
export const serverOnline = new Map<string, boolean>();
export const events = new Map<string, StoredEvent[]>();
export const eventsFailed = new Set<string>();
export const runs = new Map<string, RunRow>();
// One row per pull request; when several machines report the same one, the newest report wins.
const pulls = new Map<string, PullRequestRow>();
export const queues = new Map<string, QueueSourceRow>();
export const t3Sources = new Map<string, T3SourceRow>();
export const t3Threads = new Map<string, T3ThreadRow>();
export const link: { conn: Conn; lostAt: string | null } = { conn: "connecting", lostAt: null };

export type Selection =
  | { kind: "history" }
  | { kind: "jobs" }
  | { kind: "overview" }
  | { id: string; kind: "session" }
  | { kind: "t3" }
  | { key: string; kind: "t3-thread" };
export const nav: { selection: Selection } = { selection: { kind: "overview" } };
export function selectedId(): string | null {
  return nav.selection.kind === "session" ? nav.selection.id : null;
}

const RUNS_KEPT = 2_000;

export function putRuns(list: RunRow[]): void {
  for (const run of list) runs.set(run.run_id, run);
  if (runs.size <= RUNS_KEPT) return;
  const oldest = [...runs.values()].sort((a, b) => a.ended_at.localeCompare(b.ended_at));
  for (const run of oldest.slice(0, runs.size - RUNS_KEPT)) runs.delete(run.run_id);
}

export function putPulls(list: PullRequestRow[]): void {
  for (const pull of list) {
    const key = `${pull.repo.toLowerCase()}#${pull.number}`;
    const known = pulls.get(key);
    if (!known || known.checked_at <= pull.checked_at) pulls.set(key, pull);
  }
}
export function pullFor(session: SessionRow): PullRequestRow | null {
  const slug = session.repo?.slug?.toLowerCase();
  const branch = session.repo?.branch;
  // Pull requests are read from github.com only.
  if (!slug || !branch || (session.repo?.host ?? "github.com") !== "github.com") return null;
  let found: PullRequestRow | null = null;
  for (const pull of pulls.values()) {
    if (pull.repo.toLowerCase() !== slug || pull.branch !== branch) continue;
    if (!found || pull.number > found.number) found = pull;
  }
  return found;
}

export function machineSilent(m: MachineRow, now: number): boolean {
  const online = serverOnline.get(m.machine_id);
  if (online !== undefined) return !online;
  return secs(now, m.last_heartbeat_at) > STALE_S;
}
export function machineState(m: MachineRow, now: number): MachineState {
  if (machineSilent(m, now)) return "silent";
  return m.spool_depth > 0 ? "backlog" : "fresh";
}
export function online(session: SessionRow, now: number): boolean {
  return machineOnline(session.machine_id, now);
}
export function stateOf(session: SessionRow, now: number): AgentState {
  return sessionState(session, online(session, now), now);
}
export function boardSummary(now: number): BoardSummary {
  return summarizeBoard(
    sessions.values(),
    machines.values(),
    now,
    (m) => !machineSilent(m, now),
    freshThreads(now),
  );
}

export function machineOnline(machineId: string, now: number): boolean {
  const machine = machines.get(machineId);
  return machine !== undefined && !machineSilent(machine, now);
}

// What was known when a snapshot was asked for.
export interface KnownSources {
  machines: Map<string, MachineRow>;
  queues: Map<string, QueueSourceRow>;
  t3: Map<string, T3SourceRow>;
}
export function knownSources(): KnownSources {
  return { machines: new Map(machines), queues: new Map(queues), t3: new Map(t3Sources) };
}
// The rows of an answer that nothing newer replaced since it was asked for.
export function currentMachines(list: MachineRow[], before: KnownSources): MachineRow[] {
  return list.filter(
    ({ machine_id }) => machines.get(machine_id) === before.machines.get(machine_id),
  );
}
// A snapshot holds every source there is, so one that is missing from it is gone. A row that came
// over the socket after the snapshot was asked for is newer and stays.
export function replaceSources(
  queueList: QueueSourceRow[],
  sources: T3SourceRow[],
  threads: T3ThreadRow[],
  before: KnownSources = knownSources(),
): void {
  const listed = new Set(queueList.map((queue) => `${queue.machine_id} ${queue.source_id}`));
  for (const [key, queue] of queues) {
    if (!listed.has(key) && before.queues.get(key) === queue) queues.delete(key);
  }
  const reporting = new Set(sources.map((source) => source.machine_id));
  for (const [id, source] of t3Sources) {
    if (!reporting.has(id) && before.t3.get(id) === source) t3Sources.delete(id);
  }
  for (const [key, thread] of t3Threads) {
    if (!t3Sources.has(thread.machine_id)) t3Threads.delete(key);
  }
  // Two states can carry the same time. The one that came after the snapshot was asked for wins.
  const older = <T extends { observed_at: string }>(row: T, now?: T, then?: T) =>
    now !== undefined && now !== then && now.observed_at >= row.observed_at;
  putQueues(
    queueList.filter((queue) => {
      const key = `${queue.machine_id} ${queue.source_id}`;
      return !older(queue, queues.get(key), before.queues.get(key));
    }),
  );
  putT3(
    sources.filter(
      (source) =>
        !older(source, t3Sources.get(source.machine_id), before.t3.get(source.machine_id)),
    ),
    threads,
  );
}
export type SeenQueue = Pick<QueueSourceRow, "machine_id" | "observed_at" | "source_id">;
export type SeenT3 = Pick<T3SourceRow, "machine_id" | "observed_at">;
// The machine looked again and found everything as it was.
export function putObserved(queueList: SeenQueue[], t3List: SeenT3[]): void {
  for (const seen of queueList) {
    const key = `${seen.machine_id} ${seen.source_id}`;
    const queue = queues.get(key);
    if (queue) queues.set(key, { ...queue, observed_at: seen.observed_at });
  }
  for (const seen of t3List) {
    const source = t3Sources.get(seen.machine_id);
    if (source) t3Sources.set(seen.machine_id, { ...source, observed_at: seen.observed_at });
  }
}

export function putQueues(list: QueueSourceRow[]): void {
  for (const queue of list) {
    const key = `${queue.machine_id} ${queue.source_id}`;
    const known = queues.get(key);
    if (!known || known.observed_at <= queue.observed_at) queues.set(key, queue);
  }
}

export interface QueueTotals {
  running: number;
  waiting: number;
}

// Only queues that were read a moment ago count. Null when there is none.
export function queueTotals(now: number, machineId?: string): QueueTotals | null {
  let totals: QueueTotals | null = null;
  for (const source of queues.values()) {
    if (machineId !== undefined && source.machine_id !== machineId) continue;
    const health = queueHealth(source, machineOnline(source.machine_id, now), now);
    if (health !== "busy" && health !== "empty") continue;
    totals ??= { running: 0, waiting: 0 };
    for (const lane of source.lanes) {
      totals.running += lane.running;
      totals.waiting += lane.waiting;
    }
  }
  return totals;
}

export function totalsPhrase(totals: QueueTotals): string {
  if (!totals.running && !totals.waiting) return "ジョブなし";
  return `実行 ${totals.running} · 待ち ${totals.waiting}`;
}

export function t3Key(machineId: string, threadId: string): string {
  return `t3:${machineId}:${threadId}`;
}
// Each source row comes with all threads of its machine, so what is missing is gone.
export function putT3(sources: T3SourceRow[], threads: T3ThreadRow[]): void {
  const taken = new Set<string>();
  for (const source of sources) {
    const known = t3Sources.get(source.machine_id);
    if (known && known.observed_at > source.observed_at) continue;
    taken.add(source.machine_id);
    t3Sources.set(source.machine_id, source);
    for (const [key, thread] of t3Threads) {
      if (thread.machine_id === source.machine_id) t3Threads.delete(key);
    }
  }
  for (const thread of threads) {
    if (!taken.has(thread.machine_id)) continue;
    t3Threads.set(t3Key(thread.machine_id, thread.thread_id), thread);
  }
}
export function t3Fresh(machineId: string, now: number): boolean {
  const source = t3Sources.get(machineId);
  return (
    source?.status === "ok" &&
    machineOnline(machineId, now) &&
    now - Date.parse(source.observed_at) <= T3_STALE_MS
  );
}
function freshThreads(now: number): T3ThreadRow[] {
  return [...t3Threads.values()].filter((thread) => t3Fresh(thread.machine_id, now));
}
export function joined(now: number): JoinedAgents {
  return joinThreads(sessions.values(), freshThreads(now), now);
}
// The rows as the hooks told them, for sessions shown with a question only T3 Code knows about.
const told = new Map<string, { row: SessionRow; shown: SessionRow }>();
// Every view reads `sessions`, so such a question is put there before each paint.
export function showThreadWaits(now: number): void {
  for (const [id, { row, shown }] of told) if (sessions.get(id) === shown) sessions.set(id, row);
  told.clear();
  for (const shown of joined(now).sessions) {
    const row = sessions.get(shown.session_id);
    if (!row || row === shown) continue;
    told.set(row.session_id, { row, shown });
    sessions.set(row.session_id, shown);
  }
}
export function t3ProjectName(thread: T3ThreadRow): string {
  if (thread.repo) return thread.repo.name;
  const known = t3Sources
    .get(thread.machine_id)
    ?.projects.find((project) => project.project_id === thread.project_id);
  return known?.name ?? "プロジェクト不明";
}

let resolver: ReturnType<typeof resolveProjects> | null = null;
export function forgetProjects(): void {
  resolver = null;
}
export function projectOf(row: Pick<SessionRow, "cwd" | "repo">): ProjectRef {
  resolver ??= resolveProjects([...sessions.values(), ...runs.values()]);
  return resolver(row);
}
export function projectName(row: Pick<SessionRow, "cwd" | "repo">): string {
  return projectOf(row).name || "作業ディレクトリ不明";
}

// The machine the viewer sits at. Only the viewer knows, so it is kept per browser.
const LOCAL_KEY = "agent-board.local-machines";
export const localMachines = new Set<string>();
try {
  const saved: unknown = JSON.parse(localStorage.getItem(LOCAL_KEY) ?? "[]");
  if (Array.isArray(saved)) for (const id of saved) localMachines.add(String(id));
} catch {
  localMachines.clear();
}
export function toggleLocal(machineId: string): void {
  if (!localMachines.delete(machineId)) localMachines.add(machineId);
  try {
    localStorage.setItem(LOCAL_KEY, JSON.stringify([...localMachines]));
  } catch {
    // The choice still holds until the page is reloaded.
    return;
  }
}

export interface View {
  // A duration that reads together with the label, such as "作業中 12分".
  age: { at: string; strong: boolean; suffix: string };
  att: boolean;
  dim: boolean;
  kind: Kind;
  lab: string;
  label: string;
  mk: string;
  unconf: boolean;
}

function kindOf(s: SessionRow, state: AgentState, now: number): Kind {
  if (state === "failed") {
    return secs(now, s.last_event_at) > FAILED_RED_S ? "failed-old" : "failed";
  }
  if (state === "working") return "running";
  if (state !== "unconfirmed" && state !== "waiting") return state;
  if (s.attention !== "none") return s.attention;
  return s.activity;
}

function ageOf(s: SessionRow, kind: Kind, att: boolean, unconf: boolean): View["age"] {
  const seen = lastActivityAt(s);
  if (unconf) return { at: seen, strong: false, suffix: "前の報告" };
  if (att) return { at: s.attention_evidence?.at ?? seen, strong: true, suffix: "" };
  if (kind === "running") {
    return s.run
      ? {
          at: s.run.started_at,
          strong: false,
          suffix: s.run.start_basis === "observed" ? "以上" : "",
        }
      : { at: seen, strong: false, suffix: "前に更新" };
  }
  if (kind === "quiet") return { at: seen, strong: true, suffix: "" };
  if (kind === "idle") return { at: seen, strong: false, suffix: "" };
  return { at: seen, strong: false, suffix: "前" };
}

export function view(s: SessionRow, now: number): View {
  const state = stateOf(s, now);
  const kind = kindOf(s, state, now);
  const unconf = state === "unconfirmed";
  const att = s.lifecycle === "active" && s.attention !== "none";
  const dim = unconf || kind === "ended" || kind === "failed-old" || kind === "stale";
  const tone = att ? " lab-amber" : kind === "failed" ? " lab-red" : dim ? " lab-muted" : "";
  return {
    age: ageOf(s, kind, att, unconf),
    att,
    dim,
    kind,
    lab: `lab${tone}`,
    label: (unconf ? "未確認・" : "") + LABEL[kind],
    mk: unconf ? (att ? "mk mk-att-unk" : "mk mk-unk") : `mk ${MARKER[kind]}`,
    unconf,
  };
}

// In start order, so rows hold still while the agents take turns reporting.
export function runningAgents(s: SessionRow): SubagentInfo[] {
  return s.subagents
    .filter((agent) => agent.status === "running")
    .sort((a, b) => (a.started_at ?? "").localeCompare(b.started_at ?? ""));
}

export function waitAt(s: SessionRow): string {
  return s.attention_evidence ? s.attention_evidence.at : s.last_event_at;
}
export function clipped(text: string, limit: number): boolean {
  return text.length >= limit;
}
export function shown(text: string, limit: number): string {
  return clipped(text, limit) ? `${text}…` : text;
}
export function titleOf(s: Pick<SessionRow, "title">): string {
  return s.title ? shown(s.title, TITLE_LIMIT) : "タイトルなし";
}
// The whole request, when the title only holds its start.
export function requestOf(s: SessionRow): string {
  const text = s.run ? s.run.prompt : s.last_prompt;
  const cut = clipped(s.title, TITLE_LIMIT) && text.length > s.title.length;
  return cut && text.startsWith(s.title) ? text : "";
}
// The instruction of the current turn, when it says something the title does not.
export function instructionOf(s: SessionRow): string {
  // A run without a prompt was seen late. The last known prompt then belongs to an older run.
  const text = s.run ? s.run.prompt : s.last_prompt;
  return !s.title || text === s.title || requestOf(s) ? "" : text;
}

export function currentRun(s: SessionRow, now: number): RunRow | null {
  if (!s.run || s.lifecycle !== "active") return null;
  const live = stateOf(s, now);
  const known = live === "working" || live === "waiting";
  return {
    ...s.run,
    cli: s.cli,
    cwd: s.cwd,
    ended_at: known ? new Date(now).toISOString() : lastActivityAt(s),
    machine_id: s.machine_id,
    outcome: "unknown",
    repo: s.repo,
    session_id: s.session_id,
    title: s.title,
  };
}
