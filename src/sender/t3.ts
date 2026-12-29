import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import type {
  CommandResult,
  T3SendPendingCommand,
  T3StartPendingCommand,
} from "../shared/dialogue.js";
import type { EventEnvelope, RepoRef } from "../shared/envelope.js";
import { MESSAGE_LIMIT, TITLE_LIMIT, truncate } from "../shared/limits.js";
import { log } from "../shared/logger.js";
import type { PostOrder } from "../shared/normalizer.js";
import { PERF } from "../shared/perf.js";
import { isValidT3Id, sanitizeT3Link } from "../shared/t3-wire.js";
import type { T3ProjectRow, T3SourceRow, T3ThreadRow, T3ThreadState } from "../shared/t3.js";
import { type SenderConfig, endpointRefuses, loadToken } from "./config.js";
import { readRepoRef } from "./repo.js";

export interface T3CliResult {
  code: number | null;
  enoent?: boolean;
  stderr: string;
  stdout: string;
  timedOut: boolean;
}

export type T3CliRunner = (
  bin: string,
  args: string[],
  options: { stdin?: string; timeoutMs: number },
) => Promise<T3CliResult>;

const MAX_CAPTURE_BYTES = 4_194_304;
const SESSION_RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_TRACKED_RUNS = 64;
const MAX_KNOWN_CWDS = 32;
const MAX_KNOWN_THREAD_IDS = 64;
// How long a thread that `list` leaves out keeps its last known state while other threads take the
// `show` calls.
const UNSEEN_KEPT_MS = 15 * 60 * 1000;
const UNSUPPORTED_BACKOFF_MS = 15 * 60 * 1000;
// How long an instruction may stay unconfirmed: the daemon stopped between spawning the CLI and
// reading its answer, or T3 Code has not shown the promised run yet.
const UNCONFIRMED_MS = 5 * 60 * 1000;
// A record outlives its result: a Worker that lost track may offer the instruction again. It gives
// up on an instruction long before this, so it is safe to forget then.
const RECORD_KEPT_MS = 7 * 24 * 60 * 60 * 1000;
// Pre-CLI "running" report timeout and wall-clock cutoff (below Worker's 120 s accept block).
const PRE_CLI_REPORT_TIMEOUT_MS = 60_000;
const PRE_CLI_WALL_LIMIT_MS = 100_000;

const defaultT3Runner: T3CliRunner = (bin, args, options) =>
  new Promise((resolve) => {
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    let settled = false;
    const child = spawn(bin, args, {
      stdio: [options.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });
    if (options.stdin !== undefined && child.stdin) {
      child.stdin.end(options.stdin, "utf8");
    }
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, options.timeoutMs);
    const finish = (result: T3CliResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      if (outBytes < MAX_CAPTURE_BYTES) {
        outChunks.push(chunk.subarray(0, MAX_CAPTURE_BYTES - outBytes));
        outBytes += chunk.byteLength;
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (errBytes < MAX_CAPTURE_BYTES) {
        errChunks.push(chunk.subarray(0, MAX_CAPTURE_BYTES - errBytes));
        errBytes += chunk.byteLength;
      }
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      finish({
        code: null,
        enoent: error.code === "ENOENT",
        stderr: String(error),
        stdout: "",
        timedOut,
      });
    });
    child.once("close", (code) => {
      finish({
        code,
        stderr: Buffer.concat(errChunks).toString("utf8"),
        stdout: Buffer.concat(outChunks).toString("utf8"),
        timedOut,
      });
    });
  });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

const ACTIVE_STATUSES = new Set(["pending", "preparing", "queued", "running", "starting"]);
const IDLE_STATUSES = new Set([
  "canceled",
  "cancelled",
  "completed",
  "done",
  "idle",
  "interrupted",
  "rolled_back",
  "stopped",
]);

function classifyT3State(raw: Record<string, unknown>): T3ThreadState {
  const status = typeof raw.status === "string" ? raw.status.toLowerCase() : "";
  const pending = raw.pendingRequestCount;
  if (raw.waitingForInput === true || (typeof pending === "number" && pending > 0)) {
    return "waiting";
  }
  if (status === "waiting" || status === "waiting_for_input") {
    // T3 Code also says "waiting" while a subagent or a pull request watch is due. Only the
    // fields above tell whether a person is asked.
    const told = typeof raw.waitingForInput === "boolean" || typeof pending === "number";
    if (!told) return "waiting";
    if (str(raw.activeRunId) !== null) return "running";
    // `list` does not name the active run.
    const background =
      Array.isArray(raw.pendingBackgroundTasks) && raw.pendingBackgroundTasks.length;
    return typeof pending === "number" || background ? "idle" : "running";
  }
  if (ACTIVE_STATUSES.has(status) || str(raw.activeRunId) !== null) {
    return "running";
  }
  if (status === "error" || status === "failed") return "failed";
  if (IDLE_STATUSES.has(status)) return "idle";
  return "unknown";
}

function ageMs(from: string, to: string): number {
  return Date.parse(to) - Date.parse(from);
}

function isActive(state: T3ThreadState): boolean {
  return state === "running" || state === "waiting";
}

// Null when the answer does not tell, as in `list`.
function askedOf(raw: Record<string, unknown>): T3Asked | null {
  if (typeof raw.pendingRequestCount !== "number") return null;
  const ids = Array.isArray(raw.pendingQuestionRequestIds) ? raw.pendingQuestionRequestIds : [];
  const questions = ids.filter((id): id is string => str(id) !== null);
  return { others: Math.max(0, raw.pendingRequestCount - questions.length), questions };
}

// Whether something the thread waited for is settled, so that what it waits for now came later or
// was left over. News from the agent before this moment then answers nothing that is still open.
function askedAnew(before: T3Asked | null, now: T3Asked): boolean {
  if (!before) return true;
  return now.others < before.others || before.questions.some((id) => !now.questions.includes(id));
}

function replyOutcome(replies: Record<string, unknown>[]): CommandResult {
  const reply = (str(replies.at(-1)?.text) ?? "").trim();
  return reply
    ? { reply: truncate(reply, MESSAGE_LIMIT), status: "answered" }
    : { reason: "empty_reply", status: "failed" };
}

function projectNameForPath(path: string, readRepo: (cwd: string) => RepoRef | undefined): string {
  const repo = readRepo(path);
  if (repo?.name) return truncate(repo.name, TITLE_LIMIT);
  const base = basename(path.replace(/[\\/]+$/, ""));
  return truncate(base || path, TITLE_LIMIT);
}

// Enough to find the last message of a run even when later runs follow it.
const REPLY_MESSAGES = 200;

interface TrackedT3Run {
  // The CLI confirmed the instruction. Without it nobody knows whether T3 Code got it.
  accepted: boolean;
  // The Worker has been told that T3 Code accepted this instruction (and its thread_id for start).
  acceptanceReported?: boolean;
  kind: "t3_send" | "t3_start";
  message_id: string;
  // The final result, kept until the Worker takes it so a lost report never causes a resend.
  outcome?: CommandResult;
  project_id?: string;
  // The run this instruction started. Null when T3 Code did not name a new one.
  run_id: string | null;
  // The Worker answered the final result.
  settled?: boolean;
  started_at: string;
  thread_id: string | null;
}

// What a thread waits for. Only `show` tells it.
interface T3Asked {
  others: number;
  questions: string[];
}

// What is remembered of a thread at work or waiting, so that its times start only once.
interface T3Memory {
  asked: T3Asked | null;
  // A new run never inherits the start of an older one.
  run: string | null;
  running_since: string;
  // When `show` last told about this run.
  shown_at: string | null;
  waiting_since: string | null;
}

// One answer of the CLI about a thread. `at` is when the answer came: an event before it cannot
// end a run or answer a question that is still open in it.
interface T3Sighting {
  at: string;
  raw: Record<string, unknown>;
  shown: boolean;
}

// The last known state of a thread that only `show` reaches.
interface T3Unlisted {
  at: number;
  project: T3ProjectRow;
  row: T3ThreadRow;
}

interface PersistedT3State {
  hookThreads: Record<string, number>;
  memory: Record<string, T3Memory>;
  projects: T3ProjectRow[];
  recentCwds: Record<string, number>;
  unlisted: Record<string, T3Unlisted>;
}

function t3StatePath(config: SenderConfig): string {
  return join(config.home, "t3-state.json");
}

const emptyT3State = (): PersistedT3State => ({
  hookThreads: {},
  memory: {},
  projects: [],
  recentCwds: {},
  unlisted: {},
});

function loadT3State(config: SenderConfig): PersistedT3State {
  const path = t3StatePath(config);
  if (!existsSync(path)) return emptyT3State();
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isRecord(parsed)) return emptyT3State();
    return {
      hookThreads: isRecord(parsed.hookThreads)
        ? (parsed.hookThreads as Record<string, number>)
        : {},
      memory: isRecord(parsed.memory) ? (parsed.memory as Record<string, T3Memory>) : {},
      projects: Array.isArray(parsed.projects)
        ? (parsed.projects as T3ProjectRow[]).slice(0, PERF.t3MaxProjects)
        : [],
      recentCwds: isRecord(parsed.recentCwds) ? (parsed.recentCwds as Record<string, number>) : {},
      unlisted: isRecord(parsed.unlisted) ? (parsed.unlisted as Record<string, T3Unlisted>) : {},
    };
  } catch {
    return emptyT3State();
  }
}

function isTrackedRun(value: unknown): value is TrackedT3Run {
  return (
    isRecord(value) &&
    typeof value.message_id === "string" &&
    typeof value.accepted === "boolean" &&
    typeof value.started_at === "string" &&
    (value.kind === "t3_send" || value.kind === "t3_start")
  );
}

// One file per instruction. The file is created before the CLI runs and creating it can succeed
// only once, so two daemons on one home, or a restart, never send an instruction twice. A record
// nobody can read still proves that its instruction was handed over.
class RunLedger {
  private readonly dir: string;

  constructor(home: string) {
    this.dir = join(home, "t3-runs");
  }

  private pathOf(messageId: string): string {
    return join(this.dir, `${createHash("sha256").update(messageId).digest("hex")}.json`);
  }

  claim(run: TrackedT3Run): "full" | "ok" | "taken" | "unwritable" {
    const path = this.pathOf(run.message_id);
    try {
      mkdirSync(this.dir, { mode: 0o700, recursive: true });
      if (existsSync(path)) return "taken";
      if (this.open(Date.now()).length >= MAX_TRACKED_RUNS) return "full";
      writeFileSync(path, JSON.stringify(run), { flag: "wx", mode: 0o600 });
      return "ok";
    } catch (error) {
      if (isRecord(error) && error.code === "EEXIST" && existsSync(path)) return "taken";
      log("warn", "t3 instruction record failed", { error: String(error) });
      return "unwritable";
    }
  }

  // "broken" when a record exists that cannot be read.
  read(messageId: string): TrackedT3Run | "broken" | null {
    const path = this.pathOf(messageId);
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      return isTrackedRun(parsed) ? parsed : "broken";
    } catch (error) {
      const absent = isRecord(error) && (error.code === "ENOENT" || error.code === "ENOTDIR");
      return absent ? null : "broken";
    }
  }

  open(nowMs: number): TrackedT3Run[] {
    let names: string[];
    try {
      names = readdirSync(this.dir).filter((name) => name.endsWith(".json"));
    } catch {
      return [];
    }
    const runs: TrackedT3Run[] = [];
    for (const name of names) {
      const path = join(this.dir, name);
      try {
        const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
        if (isTrackedRun(parsed) && !parsed.settled) {
          runs.push(parsed);
          continue;
        }
      } catch {
        // Kept like a settled one.
      }
      try {
        if (nowMs - statSync(path).mtimeMs > RECORD_KEPT_MS) rmSync(path, { force: true });
      } catch {
        // Another daemon removed it meanwhile.
      }
    }
    return runs.sort((a, b) => a.started_at.localeCompare(b.started_at));
  }

  save(run: TrackedT3Run): void {
    const path = this.pathOf(run.message_id);
    try {
      writeFileSync(`${path}.${process.pid}.tmp`, JSON.stringify(run), { mode: 0o600 });
      renameSync(`${path}.${process.pid}.tmp`, path);
    } catch (error) {
      log("warn", "t3 instruction record failed", { error: String(error) });
    }
  }
}

type ReportResultOutcome = "ok" | "refused" | "retry" | boolean;

function reportSettled(outcome: ReportResultOutcome): boolean {
  return outcome !== false && outcome !== "retry";
}

export interface T3ManagerOptions {
  fetchFn?: typeof fetch;
  nextPostOrder?: () => PostOrder;
  now?: () => number;
  readRepo?: (cwd: string) => RepoRef | undefined;
  // Resolves to false/"retry" when the Worker did not take the result and it must be sent again.
  // "refused" indicates a definitive 4xx refusal before the CLI starts.
  reportResult?: (
    messageId: string,
    result: CommandResult,
    options?: { timeoutMs?: number },
  ) => Promise<ReportResultOutcome>;
  runner?: T3CliRunner;
  timeoutMs?: number;
}

export class T3Manager {
  private readonly config: SenderConfig;
  private readonly fetchFn: typeof fetch;
  private readonly nextPostOrder: () => PostOrder;
  private readonly now: () => number;
  private readonly readRepo: (cwd: string) => RepoRef | undefined;
  private readonly reportResultFn: (
    messageId: string,
    result: CommandResult,
    options?: { timeoutMs?: number },
  ) => Promise<ReportResultOutcome>;
  private readonly runner: T3CliRunner;
  private readonly timeoutMs: number;
  private readonly state: PersistedT3State;
  private readonly recentCwds: Map<string, number>;
  private readonly knownHookThreads: Map<string, number>;
  private readonly ledger: RunLedger;
  // What the last `show` of a thread told, for the polls whose budget does not reach it.
  private readonly shown = new Map<
    string,
    { at: number; cwd: string | null; repo: RepoRef | null }
  >();
  private readonly unlisted: Map<string, T3Unlisted>;
  private backoffUntilMs = 0;
  private loggedUnsupported = false;
  private pollAgain = false;
  private polling = false;

  constructor(config: SenderConfig, options: T3ManagerOptions = {}) {
    this.config = config;
    this.fetchFn = options.fetchFn ?? fetch;
    if (options.nextPostOrder) {
      this.nextPostOrder = options.nextPostOrder;
    } else {
      const stream = randomUUID();
      let seq = 0;
      this.nextPostOrder = () => {
        seq += 1;
        return { seq, stream };
      };
    }
    this.now = options.now ?? (() => Date.now());
    this.readRepo = options.readRepo ?? readRepoRef;
    this.reportResultFn = options.reportResult ?? (async () => true);
    this.runner = options.runner ?? defaultT3Runner;
    this.timeoutMs = options.timeoutMs ?? PERF.t3ExecTimeoutMs;
    this.state = loadT3State(config);
    this.ledger = new RunLedger(config.home);
    this.recentCwds = new Map(Object.entries(this.state.recentCwds).sort(([, a], [, b]) => a - b));
    this.knownHookThreads = new Map(
      Object.entries(this.state.hookThreads).sort(([, a], [, b]) => a - b),
    );
    this.unlisted = new Map(Object.entries(this.state.unlisted));
  }

  private persistState(): void {
    try {
      this.state.projects = this.state.projects.slice(0, PERF.t3MaxProjects);
      this.state.recentCwds = Object.fromEntries(this.recentCwds);
      this.state.hookThreads = Object.fromEntries(this.knownHookThreads);
      this.state.unlisted = Object.fromEntries(this.unlisted);
      const path = t3StatePath(this.config);
      // It holds thread titles.
      writeFileSync(`${path}.${process.pid}.tmp`, JSON.stringify(this.state), { mode: 0o600 });
      renameSync(`${path}.${process.pid}.tmp`, path);
    } catch (error) {
      log("warn", "t3 state write failed", { error: String(error) });
    }
  }

  observeEnvelope(envelope: EventEnvelope, nowMs = Date.now()): void {
    if (envelope.cwd && !envelope.agent_id) {
      this.recentCwds.delete(envelope.cwd);
      this.recentCwds.set(envelope.cwd, nowMs);
      if (this.recentCwds.size > MAX_KNOWN_CWDS) {
        const oldest = this.recentCwds.keys().next().value;
        if (oldest !== undefined) this.recentCwds.delete(oldest);
      }
    }
    if (envelope.t3_thread_id && isValidT3Id(envelope.t3_thread_id)) {
      const isNew = !this.knownHookThreads.delete(envelope.t3_thread_id);
      this.knownHookThreads.set(envelope.t3_thread_id, nowMs);
      if (this.knownHookThreads.size > MAX_KNOWN_THREAD_IDS) {
        const oldest = this.knownHookThreads.keys().next().value;
        if (oldest !== undefined) this.knownHookThreads.delete(oldest);
      }
      // `list` may never tell of it, so a restart must not lose it.
      if (isNew && this.config.t3Enabled) this.persistState();
    }
  }

  private candidateProjectPaths(nowMs: number): string[] {
    const cutoff = nowMs - SESSION_RETENTION_MS;
    const seen = new Set<string>();
    const paths: string[] = [];
    for (const p of this.config.t3Projects) {
      if (!seen.has(p)) {
        seen.add(p);
        paths.push(p);
      }
    }
    const recent = [...this.recentCwds.entries()]
      .filter(([cwd, seenAt]) => {
        if (seenAt < cutoff) {
          this.recentCwds.delete(cwd);
          return false;
        }
        return true;
      })
      .sort((a, b) => b[1] - a[1]);
    for (const [cwd] of recent) {
      if (!seen.has(cwd)) {
        seen.add(cwd);
        paths.push(cwd);
      }
      if (paths.length >= PERF.t3MaxProjects) break;
    }
    return paths.slice(0, PERF.t3MaxProjects);
  }

  // Called once per poll and thread, with the best answer of that poll.
  private updateTimes(row: T3ThreadRow, { at, raw, shown }: T3Sighting): void {
    row.running_since = null;
    row.waiting_since = null;
    const before = this.state.memory[row.thread_id];
    // `list` alone cannot tell a run that goes on next to background work from one that ended.
    const unclear = !shown && row.state === "idle" && raw.status === "waiting";
    if (unclear && before?.shown_at && ageMs(before.shown_at, at) <= UNSEEN_KEPT_MS) {
      row.state = "running";
    }
    if (!isActive(row.state)) {
      delete this.state.memory[row.thread_id];
      return;
    }
    const run = str(raw.activeRunId) ?? str(raw.latestRunId);
    // `list` names the latest run, which may still be queued behind the active one.
    const known = before && (!shown || !run || !before.run || before.run === run) ? before : null;
    const asked = askedOf(raw);
    const sameWait = known?.waiting_since && !(asked && askedAnew(known.asked, asked));
    row.running_since = known?.running_since ?? at;
    if (row.state === "waiting") row.waiting_since = sameWait ? known.waiting_since : at;
    this.state.memory[row.thread_id] = {
      asked: row.state === "waiting" ? (asked ?? known?.asked ?? null) : null,
      run: known?.run && !shown ? known.run : run,
      running_since: row.running_since,
      shown_at: shown ? at : (known?.shown_at ?? null),
      waiting_since: row.waiting_since,
    };
  }

  // Keeps the report within what the Worker takes. Threads at work and threads that owe a reply
  // stay, then the most recently used ones.
  private reportable(threads: T3ThreadRow[], owed: Set<string>): T3ThreadRow[] {
    const urgent = (thread: T3ThreadRow) => isActive(thread.state) || owed.has(thread.thread_id);
    const ordered = [...threads].sort(
      (a, b) =>
        Number(urgent(b)) - Number(urgent(a)) ||
        Date.parse(b.updated_at) - Date.parse(a.updated_at),
    );
    // The rest of the body is the source with its few projects.
    let room = PERF.t3MaxPostBytes - 16_384;
    return ordered.slice(0, PERF.t3MaxThreadsPerMachine).filter((thread) => {
      room -= Buffer.byteLength(JSON.stringify(thread)) + 1;
      return room >= 0;
    });
  }

  private async postReport(
    source: T3SourceRow,
    threads: T3ThreadRow[],
    nowMs: number,
    explicitNow: boolean,
  ): Promise<boolean> {
    if (nowMs < this.backoffUntilMs) return false;
    try {
      const token = loadToken(this.config);
      const sentAt = explicitNow
        ? new Date(nowMs).toISOString()
        : new Date(this.now()).toISOString();
      const order = this.nextPostOrder();
      const response = await this.fetchFn(`${this.config.endpoint}/api/ingest/t3`, {
        body: JSON.stringify({
          sent_at: sentAt,
          seq: order.seq,
          source,
          stream: order.stream,
          threads,
        }),
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        method: "POST",
        redirect: "manual",
      });
      if (response.ok) {
        this.loggedUnsupported = false;
        return true;
      }
      if (endpointRefuses(response.status)) {
        if (!this.loggedUnsupported) {
          log("warn", "the board does not take t3 reports; backing off", {
            status: response.status,
          });
          this.loggedUnsupported = true;
        }
        this.backoffUntilMs = nowMs + UNSUPPORTED_BACKOFF_MS;
        return false;
      }
      log("warn", "t3 report rejected", { status: response.status });
      return false;
    } catch (error) {
      log("warn", "t3 report failed", { error: String(error) });
      return false;
    }
  }

  async pollOnce(
    nowMsArg?: number,
  ): Promise<{ posted: boolean; source: T3SourceRow; threads: T3ThreadRow[] }> {
    const explicitNow = nowMsArg !== undefined;
    const nowMs = nowMsArg ?? this.now();
    const nowIso = new Date(nowMs).toISOString();
    const clockIso = () => (explicitNow ? nowIso : new Date(this.now()).toISOString());
    if (!this.config.t3Enabled) {
      const disabledSource: T3SourceRow = {
        machine_id: this.config.machineId,
        observed_at: nowIso,
        projects: [],
        status: "disabled",
      };
      return { posted: false, source: disabledSource, threads: [] };
    }
    if (this.polling) {
      this.pollAgain = true;
      return {
        posted: false,
        source: {
          machine_id: this.config.machineId,
          observed_at: nowIso,
          projects: this.state.projects,
          status: "ok",
        },
        threads: [],
      };
    }
    this.polling = true;
    try {
      // Fix the set of tracked instructions before any CLI call starts, so a `show` response
      // started before a concurrent instruction was accepted can never settle it.
      const trackedAtStart = this.ledger.open(nowMs);
      const trackedIdsAtStart = new Set(trackedAtStart.map((run) => run.message_id));
      const eligibleForShow = new Set(
        trackedAtStart.filter((run) => run.accepted).map((run) => run.message_id),
      );
      const paths = this.candidateProjectPaths(nowMs);
      const projectsById = new Map<string, T3ProjectRow>();
      const threadsById = new Map<string, T3ThreadRow>();
      const sightings = new Map<string, T3Sighting>();
      let unavailable = false;
      let anySuccess = false;

      for (const projectPath of paths) {
        const res = await this.runner(
          this.config.t3Bin,
          ["thread", "list", "--project", projectPath, "--json"],
          { timeoutMs: this.timeoutMs },
        );
        if (res.enoent) {
          unavailable = true;
          break;
        }
        // A folder outside T3 Code fails too, so only a broken answer spoils the whole report.
        if (res.timedOut) unavailable = true;
        if (res.code !== 0) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(res.stdout);
        } catch {
          unavailable = true;
          continue;
        }
        const items = Array.isArray(parsed)
          ? parsed
          : isRecord(parsed) && Array.isArray(parsed.threads)
            ? parsed.threads
            : null;
        // An answer of an unknown shape is not an empty list.
        if (!items) {
          unavailable = true;
          continue;
        }
        const answeredIso = clockIso();
        const fallbackProjectName = projectNameForPath(projectPath, this.readRepo);
        const pathRepo = this.readRepo(projectPath) ?? null;
        let validEntries = 0;

        for (const item of items) {
          if (!isRecord(item)) continue;
          const threadId = str(item.threadId);
          const projectId = str(item.projectId);
          if (!threadId || !projectId || !isValidT3Id(threadId) || !isValidT3Id(projectId)) {
            continue;
          }
          validEntries += 1;
          if (!projectsById.has(projectId)) {
            projectsById.set(projectId, { name: fallbackProjectName, project_id: projectId });
          }
          if (threadsById.has(threadId)) continue;
          const state = classifyT3State(item);
          sightings.set(threadId, { at: answeredIso, raw: item, shown: false });
          const last = this.shown.get(threadId);
          threadsById.set(threadId, {
            cwd: last?.cwd ?? null,
            link: sanitizeT3Link(item.link),
            machine_id: this.config.machineId,
            model: str(item.model),
            parent_thread_id: isValidT3Id(item.parentThreadId) ? item.parentThreadId : null,
            project_id: projectId,
            provider: str(item.providerInstanceId) ?? "unknown",
            repo: last?.repo ?? pathRepo,
            running_since: null,
            settled: Boolean(item.settled),
            state,
            thread_id: threadId,
            title: truncate(str(item.title) ?? "", TITLE_LIMIT),
            updated_at: str(item.updatedAt) ?? nowIso,
            waiting_since: null,
          });
        }
        // A non-empty list without a single valid thread entry is malformed, not an empty list.
        if (items.length > 0 && validEntries === 0) {
          unavailable = true;
          continue;
        }
        anySuccess = true;
      }

      // Bounded `show` calls: running/waiting threads, tracked command runs, and unreturned hook t3_thread_ids.
      const showQueue: string[] = [];
      const queuedShow = new Set<string>();
      // The threads looked at longest ago go first, so a long list gets its turn too.
      const pushShows = (ids: Iterable<string>, limit: number = PERF.t3MaxShowsPerPoll) => {
        const waiting = [...new Set(ids)]
          .filter((tid) => isValidT3Id(tid) && !queuedShow.has(tid))
          .sort((a, b) => (this.shown.get(a)?.at ?? 0) - (this.shown.get(b)?.at ?? 0));
        for (const tid of waiting) {
          if (showQueue.length >= limit) return;
          queuedShow.add(tid);
          showQueue.push(tid);
        }
      };

      // Priority 1: threads that owe a reply, leaving a third of the calls for the others.
      const owed = new Set<string>();
      for (const run of trackedAtStart) if (run.thread_id) owed.add(run.thread_id);
      const firstShare = Math.ceil((PERF.t3MaxShowsPerPoll * 2) / 3);
      pushShows(owed, firstShare);
      // Priority 2: threads only the hooks named and nobody has looked at yet.
      const hookCutoff = nowMs - SESSION_RETENTION_MS;
      for (const [tid, seenAt] of [...this.knownHookThreads.entries()]) {
        if (seenAt < hookCutoff) this.knownHookThreads.delete(tid);
      }
      const listed = new Set(threadsById.keys());
      const hookOnly = [...this.knownHookThreads.keys()].filter((tid) => !listed.has(tid));
      pushShows(
        hookOnly.filter((tid) => !this.shown.has(tid) && !this.unlisted.has(tid)),
        firstShare,
      );
      // Priority 3: running or waiting threads, leaving two calls for the news of others.
      for (const [tid, last] of this.unlisted) {
        if (threadsById.has(tid) || nowMs - last.at > UNSEEN_KEPT_MS) this.unlisted.delete(tid);
      }
      const active = [...threadsById.values(), ...[...this.unlisted.values()].map((l) => l.row)]
        .filter(
          (thread) =>
            isActive(thread.state) ||
            // Only `show` tells whether a run goes on next to the background work.
            sightings.get(thread.thread_id)?.raw.status === "waiting",
        )
        .map((thread) => thread.thread_id);
      pushShows(active, PERF.t3MaxShowsPerPoll - 2);
      // Priority 4: the other threads that list leaves out, such as delegated ones.
      pushShows(hookOnly);
      pushShows(active);
      pushShows(owed);

      const showResults = new Map<string, Record<string, unknown>>();
      if (!unavailable) {
        for (const tid of showQueue) {
          const msgLimit = owed.has(tid) ? String(REPLY_MESSAGES) : "1";
          this.shown.set(tid, { cwd: null, repo: null, ...this.shown.get(tid), at: nowMs });
          const res = await this.runner(
            this.config.t3Bin,
            ["thread", "show", "--messages", msgLimit, "--json", tid],
            { timeoutMs: this.timeoutMs },
          );
          if (res.enoent) {
            unavailable = true;
            break;
          }
          if (res.code !== 0) {
            // T3 Code answered that it cannot show this thread any more.
            if (!res.timedOut) this.unlisted.delete(tid);
            continue;
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(res.stdout);
          } catch {
            continue;
          }
          const rawThread = isRecord(parsed) && isRecord(parsed.thread) ? parsed.thread : null;
          if (!isRecord(parsed) || !rawThread) continue;
          anySuccess = true;
          showResults.set(tid, parsed);

          const projectId = str(rawThread.projectId);
          if (!projectId || !isValidT3Id(projectId)) continue;
          const worktreePath = str(rawThread.worktreePath);
          const repo = worktreePath ? (this.readRepo(worktreePath) ?? null) : null;
          this.shown.set(tid, { at: nowMs, cwd: worktreePath, repo });
          if (!projectsById.has(projectId)) {
            const pName = worktreePath
              ? projectNameForPath(worktreePath, this.readRepo)
              : projectId;
            projectsById.set(projectId, { name: pName, project_id: projectId });
          }
          const state = classifyT3State(rawThread);
          sightings.set(tid, { at: clockIso(), raw: rawThread, shown: true });
          const existing = threadsById.get(tid);
          const row: T3ThreadRow = {
            cwd: worktreePath,
            link: sanitizeT3Link(rawThread.link) ?? existing?.link ?? null,
            machine_id: this.config.machineId,
            model: str(rawThread.model) ?? existing?.model ?? null,
            parent_thread_id: isValidT3Id(rawThread.parentThreadId)
              ? rawThread.parentThreadId
              : (existing?.parent_thread_id ?? null),
            project_id: projectId,
            provider: str(rawThread.providerInstanceId) ?? existing?.provider ?? "unknown",
            repo: repo ?? existing?.repo ?? null,
            running_since: null,
            settled: Boolean(rawThread.settled),
            state,
            thread_id: tid,
            title: truncate(str(rawThread.title) ?? existing?.title ?? "", TITLE_LIMIT),
            updated_at: str(rawThread.updatedAt) ?? existing?.updated_at ?? nowIso,
            waiting_since: null,
          };
          threadsById.set(tid, row);
          const project = projectsById.get(projectId);
          if (!listed.has(tid) && project) this.unlisted.set(tid, { at: nowMs, project, row });
        }
      }
      for (const [tid, sighting] of sightings) {
        const row = threadsById.get(tid);
        if (row) this.updateTimes(row, sighting);
      }
      // A thread that got no look this time did not end.
      for (const [tid, last] of this.unlisted) {
        if (threadsById.has(tid)) continue;
        threadsById.set(tid, last.row);
        if (!projectsById.has(last.project.project_id)) {
          projectsById.set(last.project.project_id, last.project);
        }
      }

      // Check completion of tracked command runs using the fetched `show` results.
      await this.resolveTrackedRuns(showResults, nowMs, trackedIdsAtStart, eligibleForShow);

      // Forget threads that disappeared. A failed look tells nothing about them.
      for (const tid of Object.keys(this.state.memory)) {
        if (!unavailable && !threadsById.has(tid)) delete this.state.memory[tid];
      }
      for (const tid of this.shown.keys()) {
        if (!threadsById.has(tid) && !owed.has(tid) && !this.knownHookThreads.has(tid)) {
          this.shown.delete(tid);
        }
      }

      const projects = [...projectsById.values()].slice(0, PERF.t3MaxProjects);
      if (projects.length > 0) this.state.projects = projects;
      this.persistState();

      const source: T3SourceRow = {
        machine_id: this.config.machineId,
        observed_at: nowIso,
        projects: projects.length > 0 ? projects : this.state.projects,
        status: unavailable
          ? "unavailable"
          : paths.length === 0 || anySuccess
            ? "ok"
            : "unavailable",
      };
      const threads = this.reportable([...threadsById.values()], owed);
      const posted = await this.postReport(source, threads, nowMs, explicitNow);
      return { posted, source, threads };
    } finally {
      this.polling = false;
      if (this.pollAgain) {
        this.pollAgain = false;
        void this.pollOnce();
      }
    }
  }

  // Records the final result first, so neither a failed report nor a restart loses or repeats it.
  private async finish(tracked: TrackedT3Run, result: CommandResult): Promise<void> {
    const outcome =
      tracked.kind === "t3_start" && tracked.thread_id
        ? { ...result, thread_id: tracked.thread_id }
        : result;
    tracked.outcome = outcome;
    this.ledger.save(tracked);
    if (reportSettled(await this.reportResultFn(tracked.message_id, outcome))) {
      tracked.settled = true;
      this.ledger.save(tracked);
    }
  }

  // Null while the run has not ended.
  private outcomeOf(
    tracked: TrackedT3Run,
    show: Record<string, unknown> | undefined,
    nowMs: number,
  ): CommandResult | null {
    const ageMs = nowMs - Date.parse(tracked.started_at);
    if (!tracked.accepted) {
      return ageMs >= UNCONFIRMED_MS ? { reason: "delivery_unknown", status: "failed" } : null;
    }
    const pending: CommandResult | null =
      ageMs >= PERF.t3ReplyTimeoutMs ? { reason: "timeout", status: "failed" } : null;
    if (!show) return pending;
    const rawThread = isRecord(show.thread) ? show.thread : {};
    const activeRunId = str(rawThread.activeRunId);
    const latestRunId = str(rawThread.latestRunId);
    // A thread that has had one run can only mean that one. Otherwise a reply without a known run
    // could belong to anybody.
    if (!tracked.run_id && tracked.kind === "t3_start" && rawThread.runCount === 1) {
      tracked.run_id = latestRunId;
    }
    if (!tracked.run_id) return { reason: "reply_not_found", status: "failed" };

    // The instruction started this run, so all the agent said in it came after the instruction.
    const replies = (Array.isArray(show.messages) ? show.messages : [])
      .filter(isRecord)
      .filter((message) => message.role === "assistant" && str(message.runId) === tracked.run_id);

    // When a later run is current, look for the finished reply of the tracked run before judging
    // by the thread's present state.
    const anotherRunActive = activeRunId !== null && activeRunId !== tracked.run_id;
    const anotherRunLatest = latestRunId !== null && latestRunId !== tracked.run_id;
    if (anotherRunActive || (activeRunId === null && anotherRunLatest)) {
      if (replies.length > 0) return replyOutcome(replies);
    }

    const state = classifyT3State(rawThread);
    const mine =
      activeRunId === tracked.run_id ||
      (activeRunId === null && (latestRunId === null || latestRunId === tracked.run_id));
    if (state === "waiting") {
      return mine ? { reason: "waiting_for_input", status: "failed" } : pending;
    }
    if (state === "running" || state === "unknown") return pending;

    if (latestRunId !== tracked.run_id && !replies.length) {
      // Another run ended last. Never report its message as the reply to this one.
      return ageMs >= UNCONFIRMED_MS ? { reason: "reply_not_found", status: "failed" } : null;
    }
    // The error text stays on the machine: it can hold paths and credentials.
    if (latestRunId === tracked.run_id && (str(show.error) || state === "failed")) {
      return { reason: "run_failed", status: "failed" };
    }
    if (
      latestRunId === tracked.run_id &&
      /cancel|interrupt|rolled_back/i.test(str(rawThread.status) ?? "")
    ) {
      return { reason: "interrupted", status: "failed" };
    }
    return replyOutcome(replies);
  }

  private async resolveTrackedRuns(
    showResults: Map<string, Record<string, unknown>>,
    nowMs: number,
    trackedIdsAtStart: Set<string>,
    eligibleForShow: Set<string>,
  ): Promise<void> {
    for (const tracked of this.ledger.open(nowMs)) {
      if (!trackedIdsAtStart.has(tracked.message_id)) continue;
      const show =
        tracked.thread_id && eligibleForShow.has(tracked.message_id)
          ? showResults.get(tracked.thread_id)
          : undefined;
      const outcome = tracked.outcome ?? this.outcomeOf(tracked, show, nowMs);
      if (!outcome) await this.reportAcceptance(tracked);
      if (outcome) await this.finish(tracked, outcome);
    }
  }

  private async reportAcceptance(tracked: TrackedT3Run): Promise<void> {
    if (!tracked.accepted || tracked.acceptanceReported) return;
    tracked.acceptanceReported = reportSettled(
      await this.reportResultFn(tracked.message_id, {
        accepted: true,
        status: "running",
        ...(tracked.kind === "t3_start" && tracked.thread_id
          ? { thread_id: tracked.thread_id }
          : {}),
      }),
    );
    this.ledger.save(tracked);
  }

  // What a thread is doing right now. Null when T3 Code does not say.
  private async lookAt(threadId: string): Promise<{ asks: boolean; runs: unknown[] } | null> {
    const res = await this.runner(
      this.config.t3Bin,
      ["thread", "show", "--messages", "1", "--json", threadId],
      { timeoutMs: this.timeoutMs },
    );
    if (res.code !== 0) return null;
    try {
      const parsed: unknown = JSON.parse(res.stdout);
      if (!isRecord(parsed) || !isRecord(parsed.thread)) return null;
      const { activeRunId, latestRunId } = parsed.thread;
      return {
        asks: classifyT3State(parsed.thread) === "waiting",
        runs: [activeRunId, latestRunId],
      };
    } catch {
      return null;
    }
  }

  // Runs `t3 thread send|start` once. The entry is written before the spawn, so a restart in
  // between reports an unknown delivery instead of sending the instruction twice.
  private async spawnTracked(
    tracked: TrackedT3Run,
    // When the daemon asked the Worker for instructions. The machine may have slept since.
    askedMs: number,
    verb: "send" | "start",
    target: string,
    body: string,
    // A reason not to send after all.
    beforeSpawn: (() => Promise<string | null>) | null,
    // Takes the ids out of the answer, or gives the reason why this cannot be followed any further.
    adopt: (answer: Record<string, unknown>) => string | null,
  ): Promise<void> {
    const claimed = this.ledger.claim(tracked);
    // Another daemon on this home took it a moment ago and will report it.
    if (claimed === "taken") return;
    if (claimed !== "ok") {
      const reason = claimed === "full" ? "too_many_open" : "state_unwritable";
      await this.reportResultFn(tracked.message_id, { reason, status: "failed" });
      return;
    }
    const preReport = await this.reportResultFn(
      tracked.message_id,
      { status: "running" },
      { timeoutMs: PRE_CLI_REPORT_TIMEOUT_MS },
    );
    if (preReport === "refused") {
      tracked.settled = true;
      this.ledger.save(tracked);
      return;
    }
    const obstacle = beforeSpawn ? await beforeSpawn() : null;
    const late = this.now() - askedMs > PRE_CLI_WALL_LIMIT_MS;
    if (obstacle || late) {
      await this.finish(tracked, { reason: obstacle ?? "not_sent", status: "failed" });
      return;
    }
    const res = await this.runner(this.config.t3Bin, ["thread", verb, "--json", target, "-"], {
      stdin: body,
      timeoutMs: this.timeoutMs,
    });
    if (res.timedOut) {
      await this.finish(tracked, { reason: "delivery_unknown", status: "failed" });
      return;
    }
    if (res.code !== 0) {
      // What the CLI printed can hold paths and credentials, so it stays in the local log.
      log("warn", "t3 thread command failed", {
        code: res.code,
        output: truncate(res.stderr.trim() || res.stdout.trim(), 500),
        verb,
      });
      const reason = res.enoent ? "t3_not_found" : "t3_failed";
      await this.finish(tracked, { reason, status: "failed" });
      return;
    }
    let answer: unknown = null;
    try {
      answer = JSON.parse(res.stdout);
    } catch {
      // Handled below: an answer that cannot be read names nothing.
    }
    const reason = adopt(isRecord(answer) ? answer : {});
    if (reason) {
      await this.finish(tracked, { reason, status: "failed" });
      return;
    }
    tracked.accepted = true;
    this.ledger.save(tracked);
    await this.reportAcceptance(tracked);
    await this.pollOnce();
  }

  async executeCommand(
    command: T3SendPendingCommand | T3StartPendingCommand,
    askedMs = this.now(),
  ): Promise<void> {
    if (!this.config.dialogueEnabled || !this.config.t3Enabled) {
      await this.reportResultFn(command.message_id, {
        reason: this.config.t3Enabled ? "dialogue_disabled" : "t3_disabled",
        status: "failed",
      });
      return;
    }
    // Never resend a message this machine already handed to T3 Code. Offered again means the
    // Worker missed a report, so repeat that instead.
    const known = this.ledger.read(command.message_id);
    if (known === "broken") {
      await this.reportResultFn(command.message_id, {
        reason: "delivery_unknown",
        status: "failed",
      });
      return;
    }
    if (known) {
      if (known.outcome) await this.finish(known, known.outcome);
      else if (!known.settled) {
        const ok = reportSettled(
          await this.reportResultFn(command.message_id, {
            ...(known.accepted ? { accepted: true } : {}),
            status: "running",
            ...(known.kind === "t3_start" && known.thread_id ? { thread_id: known.thread_id } : {}),
          }),
        );
        if (known.accepted && ok && !known.acceptanceReported) {
          known.acceptanceReported = true;
          this.ledger.save(known);
        }
      }
      return;
    }
    const fail = (reason: string) =>
      this.reportResultFn(command.message_id, { reason, status: "failed" });
    const base = {
      accepted: false,
      message_id: command.message_id,
      run_id: null,
      started_at: new Date(askedMs).toISOString(),
    };

    if (command.kind === "t3_send") {
      if (!isValidT3Id(command.thread_id)) {
        await fail("invalid_thread_id");
        return;
      }
      const tracked: TrackedT3Run = { ...base, kind: "t3_send", thread_id: command.thread_id };
      let runsBefore: unknown[] = [];
      await this.spawnTracked(
        tracked,
        askedMs,
        "send",
        command.thread_id,
        command.body,
        async () => {
          const thread = await this.lookAt(command.thread_id);
          if (!thread) return "thread_unreadable";
          runsBefore = thread.runs;
          // The CLI would hand it over as the answer to whatever is asked now, and cannot be told
          // which question is meant. People answer in T3 Code, where they see the question.
          return thread.asks ? "question_waiting" : null;
        },
        (answer) => {
          // A question came up in the moment since.
          if (answer.delivery === "answered") return "answered_question";
          const runId = str(answer.runId);
          if (runId && !runsBefore.includes(runId)) tracked.run_id = runId;
          return null;
        },
      );
      return;
    }

    if (!isValidT3Id(command.project_id)) {
      await fail("invalid_project_id");
      return;
    }
    if (!this.state.projects.some((p) => p.project_id === command.project_id)) {
      await fail("unknown_project");
      return;
    }
    const tracked: TrackedT3Run = {
      ...base,
      kind: "t3_start",
      project_id: command.project_id,
      thread_id: null,
    };
    await this.spawnTracked(
      tracked,
      askedMs,
      "start",
      command.project_id,
      command.body,
      null,
      (answer) => {
        if (!isValidT3Id(answer.threadId)) return "delivery_unknown";
        tracked.thread_id = answer.threadId;
        tracked.run_id = str(answer.runId);
        return null;
      },
    );
  }
}
