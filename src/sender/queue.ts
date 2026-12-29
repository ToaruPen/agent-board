import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  type Stats,
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { cpus, homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { log } from "../shared/logger.js";
import type { PostOrder } from "../shared/normalizer.js";
import { PERF } from "../shared/perf.js";
import { type QueueObservedInterval, queueSnapshotSemantic } from "../shared/queue-wire.js";
import {
  type EnqueuedBasis,
  type JobKind,
  type QueueJob,
  type QueueJobRow,
  type QueueLane,
  type QueueSnapshot,
  inQueueOrder,
} from "../shared/queue.js";
import {
  type QueueAdapterConfig,
  type SenderConfig,
  endpointRefuses,
  loadToken,
} from "./config.js";

const SHORT_SLOTS = 3;
const DEFAULT_RESERVED_OTHERS = 4;
const TICKET_NAME_RE = /^\d+$/;
const SAFE_WORKTREE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_TICKET_BYTES = 16_384;
const DEFAULT_DEAD_MIN_AGE_MS = 15_000;
const DEFAULT_DEAD_CHECK_INTERVAL_MS = 30_000;
const UNSUPPORTED_BACKOFF_MS = 15 * 60 * 1000;
const MAX_PENDING_RECORDS = 500;
const MAX_PENDING_INTERVALS = 200;
const MAX_SEEN_JOBS = 500;
const DEFAULT_MAX_POST_BYTES = PERF.queueMaxPostBytes - 1_024;
const MAX_POSTS_PER_POLL = 32;

export interface PersistedFirstSeen {
  firstSeenMs: number;
  ino: number;
  path: string;
}

export interface TicketIdentity {
  ino: number;
  path: string;
}

// Returns the set of ticket paths currently held open/locked by a live process,
// or null if liveness could not be determined (fail-open: assume alive).
export type TicketLivenessChecker = (tickets: TicketIdentity[]) => Promise<Set<string> | null>;

const WHAT_ALLOWLIST: ReadonlyArray<[RegExp, JobKind, string]> = [
  [/\bcargo\s+(?:[+\w-]+\s+)?(?:test|nextest)\b/i, "test", "cargo test"],
  [/\bcargo\s+(?:[+\w-]+\s+)?clippy\b/i, "check", "cargo clippy"],
  [/\bcargo\s+(?:[+\w-]+\s+)?check\b/i, "check", "cargo check"],
  [/\bcargo\s+(?:[+\w-]+\s+)?build\b/i, "build", "cargo build"],
  [/\bcargo\s+(?:[+\w-]+\s+)?bench\b/i, "test", "cargo bench"],
  [/\bcargo\s+(?:[+\w-]+\s+)?doc\b/i, "build", "cargo doc"],
  [/\b(?:pytest|unittest|python(?:3)?\b.*\btest|uv\s+run\b.*\bpytest)\b/i, "test", "Python tests"],
  [/\b(?:ruff|mypy|pyright|flake8|biome|eslint|typecheck|lint)\b/i, "check", "Lint check"],
  [/\b(?:npm|pnpm|yarn|bun|vitest|jest|playwright)\b.*\btest\b/i, "test", "JS tests"],
  [/\b(?:npm|pnpm|yarn|bun|vite|esbuild|tsc)\b.*\bbuild\b/i, "build", "JS build"],
  [/\b(?:capture|screenshot|render|record|video|ffmpeg)\b/i, "capture", "Capture"],
  [/\b(?:review|audit|smoke|verify)\b/i, "review", "Review check"],
  [/\b(?:test|tests|spec)\b/i, "test", "Tests"],
  [/\b(?:build|compile)\b/i, "build", "Build"],
  [/\bcheck\b/i, "check", "Check"],
];

export function classifyJobWhat(rawWhat: unknown): { kind: JobKind; label: string } {
  if (typeof rawWhat !== "string" || !rawWhat.trim()) {
    return { kind: "other", label: "Queued job" };
  }
  for (const [pattern, kind, label] of WHAT_ALLOWLIST) {
    if (pattern.test(rawWhat)) return { kind, label };
  }
  return { kind: "other", label: "Queued job" };
}

export function sanitizeWorktree(rawWho: unknown): string | null {
  if (typeof rawWho !== "string") return null;
  const trimmed = rawWho.trim();
  if (!trimmed || trimmed === "?" || trimmed.length > 128) return null;
  if (!SAFE_WORKTREE_RE.test(trimmed) || trimmed.includes("..")) return null;
  return trimmed;
}

function hashJobId(
  sourceId: string,
  lane: string,
  ticketName: string,
  ino: number,
  birthMs: number,
): string {
  return createHash("sha256")
    .update(`${sourceId}\0${lane}\0${ticketName}\0${ino}\0${Math.floor(birthMs)}`)
    .digest("hex")
    .slice(0, 24);
}

export type LsofRunner = (
  paths: string[],
) => Promise<{ code: number | null; stdout: string } | null>;

const defaultLsofRunner: LsofRunner = (paths) =>
  new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const child = spawn("lsof", ["-F", "i", "--", ...paths], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      if (!settled) {
        settled = true;
        resolve(null);
      }
    }, 3_000);
    child.stdout.on("data", (chunk: Buffer) => {
      if (bytes < 262_144) {
        chunks.push(chunk.subarray(0, 262_144 - bytes));
        bytes += chunk.byteLength;
      }
    });
    child.once("error", () => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve(null);
      }
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolve({ code, stdout: Buffer.concat(chunks).toString("utf8") });
    });
  });

// Includes a private file held open by this process as a positive control so a failed lsof
// returning exit code 1 is treated as "unknown" (null) rather than "every ticket is dead".
export function createDarwinLsofChecker(
  runLsof: LsofRunner = defaultLsofRunner,
): TicketLivenessChecker {
  return async (tickets) => {
    if (!tickets.length) return new Set();
    const controlPath = join(tmpdir(), `agent-board-lsof-${randomBytes(8).toString("hex")}`);
    let fd: number;
    let controlIno: number;
    try {
      fd = openSync(controlPath, "wx+");
      controlIno = fstatSync(fd).ino;
    } catch {
      return null;
    }
    try {
      const outcome = await runLsof([controlPath, ...tickets.map((t) => t.path)]);
      if (!outcome || (outcome.code !== 0 && outcome.code !== 1)) return null;
      const open = new Set<number>();
      for (const line of outcome.stdout.split("\n")) {
        if (line.startsWith("i")) open.add(Number(line.slice(1)));
      }
      if (!open.has(controlIno)) return null;
      return new Set(tickets.filter((t) => open.has(t.ino)).map((t) => t.path));
    } finally {
      try {
        closeSync(fd);
      } catch {
        // Already closed.
      }
      rmSync(controlPath, { force: true });
    }
  };
}

const darwinLsofChecker = createDarwinLsofChecker();

// Read-only liveness check that NEVER takes a flock (taking a lock would break places.py enter()).
// Linux: reads /proc/locks by inode. macOS: asks lsof, and
// matches by inode because lsof prints resolved paths, which differ behind a symlink.
export const defaultTicketLivenessChecker: TicketLivenessChecker = async (tickets) => {
  if (!tickets.length) return new Set();
  if (process.platform === "linux") {
    try {
      const locksText = readFileSync("/proc/locks", "utf8");
      const lockedInodes = new Set<number>();
      for (const line of locksText.split("\n")) {
        const parts = line.trim().split(/\s+/);
        const inodeField = parts[5];
        if (!inodeField) continue;
        const colon = inodeField.lastIndexOf(":");
        const ino = Number(colon >= 0 ? inodeField.slice(colon + 1) : inodeField);
        if (Number.isFinite(ino) && ino > 0) lockedInodes.add(ino);
      }
      const alive = new Set<string>();
      for (const ticket of tickets) {
        if (lockedInodes.has(ticket.ino)) alive.add(ticket.path);
      }
      return alive;
    } catch {
      return null;
    }
  }
  if (process.platform === "darwin") {
    return darwinLsofChecker(tickets);
  }
  return null;
};

export interface QueueAdapter {
  readonly adapterName: string;
  readonly sourceId: string;
  exportFirstSeen?(): PersistedFirstSeen[];
  importFirstSeen?(entries: PersistedFirstSeen[]): void;
  // The jobs last seen before a restart, for tickets that cannot be read at the moment.
  importJobs?(jobs: QueueJob[]): void;
  // Every job, uncapped: the history would take a job left out here for one that ended.
  read(nowMs: number): Promise<QueueSnapshot>;
}

interface ParsedTicket {
  cores: number;
  first: boolean;
  started: number | null;
  what: string;
  who: string;
}

interface CachedFile {
  ino: number;
  mtimeMs: number;
  parsed: ParsedTicket;
  size: number;
}

export interface GocchaPlacesOptions {
  coresFile?: string;
  cpuCount?: () => number;
  deadCheckIntervalMs?: number;
  deadMinAgeMs?: number;
  livenessChecker?: TicketLivenessChecker;
  queueDir?: string;
  sourceId?: string;
  statFn?: (path: string) => Stats;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseTicketJson(text: string): ParsedTicket | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  const coresRaw = Number(raw.cores);
  if (!Number.isFinite(coresRaw) || coresRaw <= 0) return null;
  const startedRaw = raw.started;
  const started =
    typeof startedRaw === "number" && Number.isFinite(startedRaw) && startedRaw > 0
      ? startedRaw
      : null;
  return {
    cores: Math.max(1, Math.min(10_000, Math.floor(coresRaw))),
    first: Boolean(raw.first),
    started,
    what: typeof raw.what === "string" ? raw.what : "",
    who: typeof raw.who === "string" ? raw.who : "",
  };
}

export class GocchaPlacesAdapter implements QueueAdapter {
  readonly adapterName = "goccha-places";
  readonly sourceId: string;
  private readonly coresFile: string;
  private readonly queueDir: string;
  private readonly cpuCount: () => number;
  private readonly livenessChecker: TicketLivenessChecker;
  private readonly statFn: (path: string) => Stats;
  private readonly deadMinAgeMs: number;
  private readonly deadCheckIntervalMs: number;
  private readonly fileCache = new Map<string, CachedFile>();
  private readonly firstSeenByFile = new Map<string, PersistedFirstSeen>();
  private readonly lastGoodJob = new Map<string, QueueJob>();
  private readonly deadJobs = new Map<string, number>(); // job_id -> mtimeMs when confirmed dead
  private lastDeadCheckMs = 0;

  importFirstSeen(entries: PersistedFirstSeen[]): void {
    for (const entry of entries) {
      if (
        typeof entry.path === "string" &&
        Number.isFinite(entry.ino) &&
        Number.isFinite(entry.firstSeenMs)
      ) {
        const key = `${entry.path}\0${entry.ino}`;
        if (!this.firstSeenByFile.has(key)) {
          this.firstSeenByFile.set(key, {
            firstSeenMs: entry.firstSeenMs,
            ino: entry.ino,
            path: entry.path,
          });
        }
      }
    }
  }

  importJobs(jobs: QueueJob[]): void {
    for (const job of jobs) this.lastGoodJob.set(job.job_id, job);
  }

  exportFirstSeen(): PersistedFirstSeen[] {
    return [...this.firstSeenByFile.values()].sort(
      (a, b) => a.path.localeCompare(b.path) || a.ino - b.ino,
    );
  }

  constructor(options: GocchaPlacesOptions = {}) {
    const home = homedir();
    this.sourceId = options.sourceId ?? "goccha-places";
    this.coresFile = options.coresFile ?? join(home, ".config", "goccha-v2", "queue-cores");
    this.queueDir = options.queueDir ?? join(home, ".cache", "goccha-v2", "queue");
    this.cpuCount = options.cpuCount ?? (() => Math.max(1, cpus().length));
    this.livenessChecker = options.livenessChecker ?? defaultTicketLivenessChecker;
    this.statFn = options.statFn ?? statSync;
    this.deadMinAgeMs = options.deadMinAgeMs ?? DEFAULT_DEAD_MIN_AGE_MS;
    this.deadCheckIntervalMs = options.deadCheckIntervalMs ?? DEFAULT_DEAD_CHECK_INTERVAL_MS;
  }

  private readSharedCores(): {
    cores: number | null;
    status: "ok" | "unconfigured" | "unreadable";
  } {
    try {
      const text = readFileSync(this.coresFile, "utf8").trim();
      if (/^\d+$/.test(text)) {
        return { cores: Math.max(1, Number(text)), status: "ok" };
      }
      return {
        cores: Math.max(1, this.cpuCount() - DEFAULT_RESERVED_OTHERS),
        status: "ok",
      };
    } catch (caught) {
      const code = (caught as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return { cores: null, status: "unconfigured" };
      return { cores: null, status: "unreadable" };
    }
  }

  async read(nowMs = Date.now()): Promise<QueueSnapshot> {
    const observedAt = new Date(nowMs).toISOString();
    const withoutJobs = (status: "unconfigured" | "unreadable"): QueueSnapshot => ({
      adapter: this.adapterName,
      jobs: [],
      lanes: [],
      observed_at: observedAt,
      source_id: this.sourceId,
      status,
      truncated: false,
    });
    const coreInfo = this.readSharedCores();
    if (coreInfo.status === "unreadable") {
      return withoutJobs("unreadable");
    }

    // Verify queueDir accessibility: missing dir means no jobs yet, EACCES/ENOTDIR means "unreadable".
    let queueDirExists = true;
    try {
      const dirStat = this.statFn(this.queueDir);
      if (!dirStat.isDirectory()) {
        return withoutJobs("unreadable");
      }
    } catch (caught) {
      const code = (caught as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        queueDirExists = false;
      } else {
        return withoutJobs("unreadable");
      }
    }

    if (!queueDirExists && coreInfo.status === "unconfigured") {
      return withoutJobs("unconfigured");
    }

    // Without queue-cores, places.py still queues jobs that pass `elsewhere`, with short=SHORT and long=cpuCount.
    const laneTotals: Array<[string, number]> = [
      ["short", SHORT_SLOTS],
      [
        "long",
        coreInfo.cores === null
          ? Math.max(1, this.cpuCount())
          : Math.max(1, coreInfo.cores - SHORT_SLOTS),
      ],
    ];

    interface ScannedTicket {
      ageMs: number;
      ino: number;
      job: QueueJob;
      mtimeMs: number;
      path: string;
    }

    const scanned: ScannedTicket[] = [];
    const seenPaths = new Set<string>();
    const seenFileKeys = new Set<string>();
    const seenJobIds = new Set<string>();

    if (queueDirExists) {
      for (const [laneName] of laneTotals) {
        const lanePath = join(this.queueDir, laneName);
        let entries: string[];
        try {
          entries = readdirSync(lanePath)
            .filter((name) => TICKET_NAME_RE.test(name))
            .sort();
        } catch (caught) {
          const code = (caught as NodeJS.ErrnoException).code;
          if (code === "ENOENT") continue;
          return withoutJobs("unreadable");
        }

        for (const name of entries) {
          const ticketPath = join(lanePath, name);
          let st: Stats;
          try {
            st = this.statFn(ticketPath);
            if (!st.isFile()) continue;
            if (st.size > MAX_TICKET_BYTES) return withoutJobs("unreadable");
          } catch (caught) {
            // Only a missing file says that the job is over.
            if ((caught as NodeJS.ErrnoException).code === "ENOENT") continue;
            return withoutJobs("unreadable");
          }
          seenPaths.add(ticketPath);

          const hasBirth = Number.isFinite(st.birthtimeMs) && st.birthtimeMs > 0;
          const fileKey = `${ticketPath}\0${st.ino}`;
          seenFileKeys.add(fileKey);
          let idStamp: number;
          if (hasBirth) {
            idStamp = st.birthtimeMs;
          } else {
            const remembered = this.firstSeenByFile.get(fileKey);
            if (remembered) {
              idStamp = remembered.firstSeenMs;
            } else {
              idStamp = nowMs;
              this.firstSeenByFile.set(fileKey, {
                firstSeenMs: idStamp,
                ino: st.ino,
                path: ticketPath,
              });
            }
          }
          let jobId = hashJobId(this.sourceId, laneName, name, st.ino, idStamp);

          // Skip previously confirmed dead tickets whose mtime hasn't changed.
          if (this.deadJobs.get(jobId) === st.mtimeMs) {
            seenJobIds.add(jobId);
            continue;
          }

          let parsed: ParsedTicket | null = null;
          const cached = this.fileCache.get(ticketPath);
          if (
            cached &&
            cached.ino === st.ino &&
            cached.mtimeMs === st.mtimeMs &&
            cached.size === st.size
          ) {
            parsed = cached.parsed;
          } else {
            try {
              const text = readFileSync(ticketPath, "utf8");
              parsed = parseTicketJson(text);
              if (parsed) {
                this.fileCache.set(ticketPath, {
                  ino: st.ino,
                  mtimeMs: st.mtimeMs,
                  parsed,
                  size: st.size,
                });
              }
            } catch (caught) {
              if ((caught as NodeJS.ErrnoException).code === "ENOENT") continue;
              return withoutJobs("unreadable");
            }
          }

          if (!parsed) {
            // Partially written JSON: preserve previous observation if we had one.
            seenJobIds.add(jobId);
            const prev = this.lastGoodJob.get(jobId);
            if (prev) {
              const ageMs = Math.max(0, nowMs - Date.parse(prev.enqueued_at));
              scanned.push({
                ageMs,
                ino: st.ino,
                job: prev,
                mtimeMs: st.mtimeMs,
                path: ticketPath,
              });
            }
            continue;
          }

          // On filesystems without creation time, if a running ticket was replaced between polls on
          // the same path and inode by a waiting ticket, mint a fresh firstSeen stamp.
          if (!hasBirth && parsed.started === null && this.lastGoodJob.get(jobId)?.started_at) {
            idStamp = nowMs > idStamp ? nowMs : idStamp + 1;
            this.firstSeenByFile.set(fileKey, {
              firstSeenMs: idStamp,
              ino: st.ino,
              path: ticketPath,
            });
            jobId = hashJobId(this.sourceId, laneName, name, st.ino, idStamp);
          }
          seenJobIds.add(jobId);

          const enqueuedAtMs = hasBirth ? st.birthtimeMs : idStamp;
          const enqueuedBasis: EnqueuedBasis = hasBirth ? "file_time" : "first_seen";

          const startedAtMs = parsed.started !== null ? Math.round(parsed.started * 1000) : null;
          // Clamp enqueued_at <= started_at when filesystem birthtime rounds slightly after started.
          const effectiveEnqueueMs =
            startedAtMs !== null && enqueuedAtMs > startedAtMs ? startedAtMs : enqueuedAtMs;
          const { kind, label } = classifyJobWhat(parsed.what);
          const job: QueueJob = {
            enqueued_at: new Date(effectiveEnqueueMs).toISOString(),
            enqueued_basis: enqueuedBasis,
            job_id: jobId,
            kind,
            label,
            lane: laneName,
            priority: parsed.first,
            slots: parsed.cores,
            started_at: startedAtMs !== null ? new Date(startedAtMs).toISOString() : null,
            worktree: sanitizeWorktree(parsed.who),
          };
          this.lastGoodJob.set(jobId, job);
          scanned.push({
            ageMs: Math.max(0, nowMs - effectiveEnqueueMs),
            ino: st.ino,
            job,
            mtimeMs: st.mtimeMs,
            path: ticketPath,
          });
        }
      }
    }

    // Prune caches for vanished files.
    for (const path of [...this.fileCache.keys()]) {
      if (!seenPaths.has(path)) this.fileCache.delete(path);
    }
    for (const key of [...this.firstSeenByFile.keys()]) {
      if (!seenFileKeys.has(key)) this.firstSeenByFile.delete(key);
    }
    for (const id of [...this.lastGoodJob.keys()]) {
      if (!seenJobIds.has(id)) {
        this.lastGoodJob.delete(id);
        this.deadJobs.delete(id);
      }
    }

    // Occasional read-only dead-ticket check for tickets that have been around a while.
    const candidates = scanned.filter((item) => item.ageMs >= this.deadMinAgeMs);
    if (
      candidates.length > 0 &&
      (this.lastDeadCheckMs === 0 || nowMs - this.lastDeadCheckMs >= this.deadCheckIntervalMs)
    ) {
      this.lastDeadCheckMs = nowMs;
      const alivePaths = await this.livenessChecker(
        candidates.map((item) => ({ ino: item.ino, path: item.path })),
      );
      if (alivePaths !== null) {
        for (const item of candidates) {
          if (!alivePaths.has(item.path)) {
            this.deadJobs.set(item.job.job_id, item.mtimeMs);
          }
        }
      }
    }

    const liveJobs = scanned
      .filter((item) => this.deadJobs.get(item.job.job_id) !== item.mtimeMs)
      .map((item) => item.job);

    if (coreInfo.status === "unconfigured" && liveJobs.length === 0) {
      return withoutJobs("unconfigured");
    }

    // Compute lane summaries over ALL live jobs before truncating the jobs list.
    const lanes: QueueLane[] = laneTotals.map(([laneId, totalSlots]) => {
      let reservedSlots = 0;
      let running = 0;
      let waiting = 0;
      for (const job of liveJobs) {
        if (job.lane !== laneId) continue;
        if (job.started_at !== null) {
          running += 1;
          reservedSlots += job.slots;
        } else {
          waiting += 1;
        }
      }
      return {
        id: laneId,
        reserved_slots: reservedSlots,
        running,
        total_slots: totalSlots,
        waiting,
      };
    });

    return {
      adapter: this.adapterName,
      jobs: inQueueOrder(liveJobs),
      lanes,
      observed_at: observedAt,
      source_id: this.sourceId,
      status: "ok",
      truncated: false,
    };
  }
}

interface PersistedQueueState {
  firstSeenBySource: Record<string, PersistedFirstSeen[]>;
  lastAttemptMsBySource: Record<string, number>;
  lastOkMsBySource: Record<string, number>;
  pendingIntervals: QueueObservedInterval[];
  pendingRecords: QueueJobRow[];
  seenBySource: Record<string, Record<string, QueueJob>>;
}

export interface QueueMonitorOptions {
  activePollMs?: number;
  adapters?: QueueAdapter[];
  fetchFn?: typeof fetch;
  gapThresholdMs?: number;
  idlePollMs?: number;
  keepaliveMs?: number;
  maxPostBytes?: number;
  nextPostOrder?: () => PostOrder;
  unsupportedBackoffMs?: number;
}

export function createQueueAdapters(configs: QueueAdapterConfig[]): QueueAdapter[] {
  const adapters: QueueAdapter[] = [];
  for (const cfg of configs) {
    if (cfg.adapter === "goccha-places") {
      adapters.push(
        new GocchaPlacesAdapter({
          ...(cfg.coresFile ? { coresFile: cfg.coresFile } : {}),
          ...(cfg.queueDir ? { queueDir: cfg.queueDir } : {}),
          ...(cfg.id ? { sourceId: cfg.id } : {}),
        }),
      );
    }
  }
  return adapters;
}

function queueStatePath(config: SenderConfig): string {
  return join(config.home, "queue-state.json");
}

function emptyQueueState(): PersistedQueueState {
  return {
    firstSeenBySource: {},
    lastAttemptMsBySource: {},
    lastOkMsBySource: {},
    pendingIntervals: [],
    pendingRecords: [],
    seenBySource: {},
  };
}

function loadQueueState(config: SenderConfig): PersistedQueueState {
  const path = queueStatePath(config);
  if (!existsSync(path)) return emptyQueueState();
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isRecord(parsed)) return emptyQueueState();
    const attempts = isRecord(parsed.lastAttemptMsBySource)
      ? (parsed.lastAttemptMsBySource as Record<string, number>)
      : isRecord(parsed.lastPollMsBySource)
        ? (parsed.lastPollMsBySource as Record<string, number>)
        : {};
    const firstSeenBySource: Record<string, PersistedFirstSeen[]> = {};
    if (isRecord(parsed.firstSeenBySource)) {
      for (const [sid, list] of Object.entries(parsed.firstSeenBySource)) {
        if (!Array.isArray(list)) continue;
        firstSeenBySource[sid] = list
          .filter(
            (item): item is PersistedFirstSeen =>
              isRecord(item) &&
              typeof item.path === "string" &&
              typeof item.ino === "number" &&
              Number.isFinite(item.ino) &&
              typeof item.firstSeenMs === "number" &&
              Number.isFinite(item.firstSeenMs),
          )
          .slice(-MAX_SEEN_JOBS);
      }
    }
    return {
      firstSeenBySource,
      lastAttemptMsBySource: attempts,
      lastOkMsBySource: isRecord(parsed.lastOkMsBySource)
        ? (parsed.lastOkMsBySource as Record<string, number>)
        : {},
      pendingIntervals: Array.isArray(parsed.pendingIntervals)
        ? (parsed.pendingIntervals as QueueObservedInterval[]).slice(-MAX_PENDING_INTERVALS)
        : [],
      pendingRecords: Array.isArray(parsed.pendingRecords)
        ? (parsed.pendingRecords as QueueJobRow[]).slice(-MAX_PENDING_RECORDS)
        : [],
      seenBySource: isRecord(parsed.seenBySource)
        ? (parsed.seenBySource as Record<string, Record<string, QueueJob>>)
        : {},
    };
  } catch {
    return emptyQueueState();
  }
}

const ESTIMATE_POST_ORDER: PostOrder = {
  seq: 999_999_999,
  stream: "00000000-0000-0000-0000-000000000000",
};

function encodeQueuePost(
  snapshots: QueueSnapshot[],
  records: QueueJobRow[],
  intervals: QueueObservedInterval[],
  sentAt: string,
  postOrder: PostOrder = ESTIMATE_POST_ORDER,
): { body: string; bytes: number } {
  const body = JSON.stringify({
    intervals,
    records,
    sent_at: sentAt,
    seq: postOrder.seq,
    snapshots,
    stream: postOrder.stream,
  });
  return { body, bytes: Buffer.byteLength(body) };
}

function fitSingleSnapshot(
  snapshot: QueueSnapshot,
  sentAt: string,
  maxBytes: number,
): QueueSnapshot {
  let current = snapshot;
  while (current.jobs.length > 0 && encodeQueuePost([current], [], [], sentAt).bytes > maxBytes) {
    current = {
      ...current,
      jobs: current.jobs.slice(0, Math.floor(current.jobs.length / 2)),
      truncated: true,
    };
  }
  return current;
}

function capJobs(snapshot: QueueSnapshot): QueueSnapshot {
  if (snapshot.jobs.length <= PERF.queueSnapshotJobCap) return snapshot;
  return {
    ...snapshot,
    jobs: snapshot.jobs.slice(0, PERF.queueSnapshotJobCap),
    truncated: true,
  };
}

export class QueueMonitor {
  private readonly config: SenderConfig;
  private readonly adapters: QueueAdapter[];
  private readonly fetchFn: typeof fetch;
  private readonly nextPostOrder: () => PostOrder;
  private readonly activePollMs: number;
  private readonly idlePollMs: number;
  private readonly keepaliveMs: number;
  private readonly maxPostBytes: number;
  private readonly gapThresholdMs: number | undefined;
  private readonly unsupportedBackoffMs: number;
  private readonly state: PersistedQueueState;
  private readonly lastPostedSemantic = new Map<string, string>();
  private lastPostMs = 0;
  private backoffUntilMs = 0;
  private loggedUnsupported = false;
  private busy = false;
  private polling = false;
  private lastExpectedIntervalMs: number = PERF.queueActivePollMs;

  constructor(config: SenderConfig, options: QueueMonitorOptions = {}) {
    this.config = config;
    this.adapters = options.adapters ?? createQueueAdapters(config.queues);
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
    this.activePollMs = options.activePollMs ?? PERF.queueActivePollMs;
    this.idlePollMs = options.idlePollMs ?? PERF.queueIdlePollMs;
    this.keepaliveMs = options.keepaliveMs ?? PERF.queueKeepaliveMs;
    this.maxPostBytes = Math.max(1_024, options.maxPostBytes ?? DEFAULT_MAX_POST_BYTES);
    this.gapThresholdMs = options.gapThresholdMs;
    this.unsupportedBackoffMs = options.unsupportedBackoffMs ?? UNSUPPORTED_BACKOFF_MS;
    this.state = loadQueueState(config);
    for (const adapter of this.adapters) {
      const remembered = this.state.firstSeenBySource[adapter.sourceId];
      if (remembered?.length && adapter.importFirstSeen) {
        adapter.importFirstSeen(remembered);
      }
      adapter.importJobs?.(Object.values(this.state.seenBySource[adapter.sourceId] ?? {}));
    }
  }

  hasAdapters(): boolean {
    return this.adapters.length > 0;
  }

  nextPollDelayMs(): number {
    return this.busy ? this.activePollMs : this.idlePollMs;
  }

  private persistState(): void {
    try {
      // Bound seen jobs and persisted first-seen records per source to MAX_SEEN_JOBS
      for (const [sid, map] of Object.entries(this.state.seenBySource)) {
        const entries = Object.entries(map);
        if (entries.length > MAX_SEEN_JOBS) {
          this.state.seenBySource[sid] = Object.fromEntries(entries.slice(-MAX_SEEN_JOBS));
        }
      }
      for (const [sid, entries] of Object.entries(this.state.firstSeenBySource)) {
        if (entries.length > MAX_SEEN_JOBS) {
          this.state.firstSeenBySource[sid] = entries.slice(-MAX_SEEN_JOBS);
        }
      }
      this.state.pendingRecords = this.state.pendingRecords.slice(-MAX_PENDING_RECORDS);
      this.state.pendingIntervals = this.state.pendingIntervals.slice(-MAX_PENDING_INTERVALS);
      writeFileSync(queueStatePath(this.config), JSON.stringify(this.state));
    } catch (error) {
      log("warn", "queue state write failed", { error: String(error) });
    }
  }

  private appendInterval(sourceId: string, fromMs: number, toMs: number): void {
    if (toMs <= fromMs) return;
    const fromIso = new Date(fromMs).toISOString();
    const toIso = new Date(toMs).toISOString();
    const last = this.state.pendingIntervals[this.state.pendingIntervals.length - 1];
    // Coalesce contiguous intervals for the same source (up to 5 minutes per chunk).
    if (
      last &&
      last.source_id === sourceId &&
      Math.abs(Date.parse(last.to) - fromMs) <= 1_000 &&
      toMs - Date.parse(last.from) <= 5 * 60 * 1000
    ) {
      last.to = toIso;
      return;
    }
    this.state.pendingIntervals.push({ from: fromIso, source_id: sourceId, to: toIso });
    if (this.state.pendingIntervals.length > MAX_PENDING_INTERVALS) {
      this.state.pendingIntervals = this.state.pendingIntervals.slice(-MAX_PENDING_INTERVALS);
    }
  }

  private enqueueRecord(record: QueueJobRow): void {
    const idx = this.state.pendingRecords.findIndex(
      (existing) => existing.source_id === record.source_id && existing.job_id === record.job_id,
    );
    if (idx >= 0) {
      this.state.pendingRecords[idx] = record;
    } else {
      this.state.pendingRecords.push(record);
    }
    if (this.state.pendingRecords.length > MAX_PENDING_RECORDS) {
      this.state.pendingRecords = this.state.pendingRecords.slice(-MAX_PENDING_RECORDS);
    }
  }

  async pollOnce(nowMsArg?: number): Promise<{ posted: boolean; snapshots: QueueSnapshot[] }> {
    const explicitNow = nowMsArg !== undefined;
    const nowMs = nowMsArg ?? Date.now();
    if (!this.adapters.length || this.polling) return { posted: false, snapshots: [] };
    this.polling = true;
    try {
      const nowIso = new Date(nowMs).toISOString();
      const snapshots: QueueSnapshot[] = [];
      let anyBusy = false;
      let stateChanged = false;
      let snapshotChanged = false;

      const gapLimit =
        this.gapThresholdMs ?? Math.max(this.lastExpectedIntervalMs, this.idlePollMs) * 3 + 1_000;

      for (const adapter of this.adapters) {
        const snapshot = await adapter.read(nowMs);
        snapshots.push(capJobs(snapshot));
        const sid = snapshot.source_id;
        if (adapter.exportFirstSeen) {
          const exported = adapter.exportFirstSeen();
          if (
            JSON.stringify(this.state.firstSeenBySource[sid] ?? []) !== JSON.stringify(exported)
          ) {
            this.state.firstSeenBySource[sid] = exported;
            stateChanged = true;
          }
        }
        if (snapshot.lanes.some((lane) => lane.running + lane.waiting > 0)) {
          anyBusy = true;
        }
        const prevAttemptMs = this.state.lastAttemptMsBySource[sid];
        const prevOkMs = this.state.lastOkMsBySource[sid];
        const continuous =
          snapshot.status === "ok" &&
          prevOkMs !== undefined &&
          prevOkMs === prevAttemptMs &&
          nowMs > prevOkMs &&
          nowMs - prevOkMs <= gapLimit;
        if (continuous) {
          this.appendInterval(sid, prevOkMs, nowMs);
          stateChanged = true;
        }
        this.state.lastAttemptMsBySource[sid] = nowMs;
        if (snapshot.status === "ok") {
          this.state.lastOkMsBySource[sid] = nowMs;
        }
        stateChanged = true;

        const sem = queueSnapshotSemantic(capJobs(snapshot));
        if (this.lastPostedSemantic.get(sid) !== sem) {
          snapshotChanged = true;
        }

        if (snapshot.status === "ok") {
          const seen = this.state.seenBySource[sid] ?? {};
          const currentIds = new Set<string>();
          for (const job of snapshot.jobs) {
            currentIds.add(job.job_id);
            const prev = seen[job.job_id];
            if (!prev) {
              if (job.started_at !== null) {
                // First seen while already running: still yields an exact wait sample.
                this.enqueueRecord({
                  ...job,
                  ended_at: null,
                  machine_id: this.config.machineId,
                  outcome: "started",
                  source_id: sid,
                });
              }
            } else if (prev.started_at === null && job.started_at !== null) {
              this.enqueueRecord({
                ...job,
                ended_at: null,
                machine_id: this.config.machineId,
                outcome: "started",
                source_id: sid,
              });
            }
            seen[job.job_id] = job;
          }
          for (const [oldId, oldJob] of Object.entries(seen)) {
            if (currentIds.has(oldId)) continue;
            delete seen[oldId];
            if (oldJob.started_at === null) {
              // Gone while waiting: outcome "left", no wait sample.
              this.enqueueRecord({
                ...oldJob,
                ended_at: continuous ? nowIso : null,
                machine_id: this.config.machineId,
                outcome: "left",
                source_id: sid,
              });
            } else {
              // Running job ended; if a polling gap or failed read occurred, ended_at stays null.
              this.enqueueRecord({
                ...oldJob,
                ended_at: continuous ? nowIso : null,
                machine_id: this.config.machineId,
                outcome: "started",
                source_id: sid,
              });
            }
          }
          this.state.seenBySource[sid] = seen;
        }
      }

      this.busy = anyBusy;
      this.lastExpectedIntervalMs = this.nextPollDelayMs();
      if (stateChanged) this.persistState();

      if (nowMs < this.backoffUntilMs) {
        return { posted: false, snapshots };
      }

      const keepaliveDue = this.lastPostMs === 0 || nowMs - this.lastPostMs >= this.keepaliveMs;
      const hasRecords = this.state.pendingRecords.length > 0;
      if (!snapshotChanged && !hasRecords && !keepaliveDue) {
        return { posted: false, snapshots };
      }

      const token = loadToken(this.config);
      let remainingSnapshots = [...snapshots];
      let anyPosted = false;

      for (let round = 0; round < MAX_POSTS_PER_POLL; round += 1) {
        if (
          remainingSnapshots.length === 0 &&
          this.state.pendingRecords.length === 0 &&
          this.state.pendingIntervals.length === 0
        ) {
          break;
        }

        const batchSnapshots: QueueSnapshot[] = [];
        const batchRecords: QueueJobRow[] = [];
        const batchIntervals: QueueObservedInterval[] = [];

        for (const snap of remainingSnapshots) {
          if (batchSnapshots.length >= PERF.queueMaxSnapshotsPerPost) break;
          const nextSnaps = [...batchSnapshots, snap];
          if (
            encodeQueuePost(nextSnaps, batchRecords, batchIntervals, nowIso).bytes <=
            this.maxPostBytes
          ) {
            batchSnapshots.push(snap);
          } else if (batchSnapshots.length === 0) {
            batchSnapshots.push(fitSingleSnapshot(snap, nowIso, this.maxPostBytes));
            break;
          } else {
            break;
          }
        }

        for (const rec of this.state.pendingRecords) {
          if (batchRecords.length >= PERF.queueMaxRecordsPerPost) break;
          const nextRecs = [...batchRecords, rec];
          if (
            encodeQueuePost(batchSnapshots, nextRecs, batchIntervals, nowIso).bytes <=
            this.maxPostBytes
          ) {
            batchRecords.push(rec);
          } else {
            break;
          }
        }

        for (const iv of this.state.pendingIntervals) {
          if (batchIntervals.length >= PERF.queueMaxIntervalsPerPost) break;
          const nextIvs = [...batchIntervals, iv];
          if (
            encodeQueuePost(batchSnapshots, batchRecords, nextIvs, nowIso).bytes <=
            this.maxPostBytes
          ) {
            batchIntervals.push(iv);
          } else {
            break;
          }
        }

        // If nothing fit under maxPostBytes, the single leading record or interval itself cannot fit.
        if (
          batchSnapshots.length === 0 &&
          batchRecords.length === 0 &&
          batchIntervals.length === 0
        ) {
          if (this.state.pendingRecords.length > 0) {
            log("warn", "dropped oversized queue job record that exceeds post byte cap");
            this.state.pendingRecords = this.state.pendingRecords.slice(1);
            this.persistState();
            continue;
          }
          if (this.state.pendingIntervals.length > 0) {
            log("warn", "dropped oversized queue interval that exceeds post byte cap");
            this.state.pendingIntervals = this.state.pendingIntervals.slice(1);
            this.persistState();
            continue;
          }
          break;
        }

        let curSnapshots = batchSnapshots;
        let curRecords = batchRecords;
        let curIntervals = batchIntervals;
        let abortPoll = false;

        for (;;) {
          const sentAt = explicitNow ? nowIso : new Date().toISOString();
          const { body } = encodeQueuePost(
            curSnapshots,
            curRecords,
            curIntervals,
            sentAt,
            this.nextPostOrder(),
          );
          let response: Response;
          try {
            response = await this.fetchFn(`${this.config.endpoint}/api/ingest/queues`, {
              body,
              headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
              method: "POST",
              redirect: "manual",
            });
          } catch (error) {
            log("warn", "queue report failed", { error: String(error) });
            abortPoll = true;
            break;
          }

          if (response.ok) {
            this.loggedUnsupported = false;
            this.lastPostMs = nowMs;
            anyPosted = true;
            for (const snap of curSnapshots) {
              this.lastPostedSemantic.set(snap.source_id, queueSnapshotSemantic(snap));
            }
            remainingSnapshots = remainingSnapshots.slice(curSnapshots.length);
            this.state.pendingRecords = this.state.pendingRecords.slice(curRecords.length);
            this.state.pendingIntervals = this.state.pendingIntervals.slice(curIntervals.length);
            this.persistState();
            break;
          }

          if (endpointRefuses(response.status)) {
            if (!this.loggedUnsupported) {
              log("warn", "the board does not take queues reports; backing off", {
                status: response.status,
              });
              this.loggedUnsupported = true;
            }
            this.backoffUntilMs = nowMs + this.unsupportedBackoffMs;
            abortPoll = true;
            break;
          }

          if (response.status === 413) {
            const totalItems = curSnapshots.length + curRecords.length + curIntervals.length;
            if (totalItems > 1) {
              if (curSnapshots.length > 0 && (curRecords.length > 0 || curIntervals.length > 0)) {
                curRecords = [];
                curIntervals = [];
              } else if (curRecords.length > 1) {
                curRecords = curRecords.slice(0, Math.floor(curRecords.length / 2));
              } else if (curIntervals.length > 1) {
                curIntervals = curIntervals.slice(0, Math.floor(curIntervals.length / 2));
              } else if (curSnapshots.length > 1) {
                curSnapshots = curSnapshots.slice(0, Math.floor(curSnapshots.length / 2));
              } else if (curRecords.length === 1 && curIntervals.length === 1) {
                curIntervals = [];
              }
              continue;
            }
            // Single item rejected with 413: trim snapshot jobs if possible, or drop only this single item.
            if (curSnapshots.length === 1 && (curSnapshots[0]?.jobs.length ?? 0) > 0) {
              const only = curSnapshots[0] as QueueSnapshot;
              curSnapshots = [
                {
                  ...only,
                  jobs: only.jobs.slice(0, Math.floor(only.jobs.length / 2)),
                  truncated: true,
                },
              ];
              continue;
            }
            log("warn", "queue report item exceeds server limit", { status: response.status });
            if (curRecords.length === 1) {
              this.state.pendingRecords = this.state.pendingRecords.slice(1);
              this.persistState();
              break;
            }
            if (curIntervals.length === 1) {
              this.state.pendingIntervals = this.state.pendingIntervals.slice(1);
              this.persistState();
              break;
            }
            abortPoll = true;
            break;
          }

          log("warn", "queue report rejected", { status: response.status });
          if (response.status === 400) {
            // The same body would be refused forever. Losing it beats stopping the history.
            this.state.pendingRecords = this.state.pendingRecords.slice(curRecords.length);
            this.state.pendingIntervals = this.state.pendingIntervals.slice(curIntervals.length);
            this.persistState();
          }
          abortPoll = true;
          break;
        }

        if (abortPoll) break;
      }

      return { posted: anyPosted, snapshots };
    } finally {
      this.polling = false;
    }
  }
}
