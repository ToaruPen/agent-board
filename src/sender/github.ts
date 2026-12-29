import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { EventEnvelope, PullRequestRow } from "../shared/envelope.js";
import { TITLE_LIMIT, truncate } from "../shared/limits.js";
import { log } from "../shared/logger.js";
import { PERF } from "../shared/perf.js";
import type { SenderConfig } from "./config.js";

export interface GhRunResult {
  code: number | null;
  enoent?: boolean;
  stderr: string;
  stdout: string;
  timedOut: boolean;
}

export type GhRunner = (bin: string, args: string[], timeoutMs: number) => Promise<GhRunResult>;

interface TargetEntry {
  branch: string;
  cwd: string;
  lastSeenMs: number;
  repo: string;
}

const TARGET_RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_TRACKED_TARGETS = 64;
const AUTH_BACKOFF_MS = 30 * 60 * 1000;
const MAX_CAPTURE_BYTES = 131_072;

const GH_PR_FIELDS = [
  "number",
  "title",
  "state",
  "isDraft",
  "reviewDecision",
  "statusCheckRollup",
  "closingIssuesReferences",
  "headRefName",
].join(",");

const defaultGhRunner: GhRunner = (bin, args, timeoutMs) =>
  new Promise((resolve) => {
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    let settled = false;
    const child = spawn(bin, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);
    const finish = (result: GhRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      if (outBytes < MAX_CAPTURE_BYTES) {
        outChunks.push(chunk.subarray(0, MAX_CAPTURE_BYTES - outBytes));
        outBytes += chunk.byteLength;
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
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

function defaultBranchForCwd(cwd: string): string | null {
  if (!cwd) return null;
  try {
    const text = readFileSync(
      join(cwd, ".git", "refs", "remotes", "origin", "HEAD"),
      "utf8",
    ).trim();
    const prefix = "ref: refs/remotes/origin/";
    if (text.startsWith(prefix)) {
      const branch = text.slice(prefix.length).trim();
      return branch || null;
    }
  } catch {
    // Worktrees or repos without origin/HEAD fall back to main/master skip.
  }
  return null;
}

function isDefaultBranch(branch: string, cwd: string): boolean {
  const known = defaultBranchForCwd(cwd);
  if (known !== null) return branch === known;
  return branch === "main" || branch === "master";
}

function summarizeChecks(rollup: unknown): PullRequestRow["checks"] {
  let failed = 0;
  let passed = 0;
  let pending = 0;
  if (!Array.isArray(rollup)) return { failed, passed, pending };
  for (const item of rollup) {
    if (!isRecord(item)) continue;
    if (typeof item.status === "string") {
      const status = item.status.toUpperCase();
      if (status !== "COMPLETED") {
        pending += 1;
        continue;
      }
      const conclusion = typeof item.conclusion === "string" ? item.conclusion.toUpperCase() : "";
      if (conclusion === "SUCCESS" || conclusion === "NEUTRAL" || conclusion === "SKIPPED") {
        passed += 1;
      } else {
        failed += 1;
      }
      continue;
    }
    if (typeof item.state === "string") {
      const state = item.state.toUpperCase();
      if (state === "PENDING" || state === "EXPECTED") pending += 1;
      else if (state === "SUCCESS") passed += 1;
      else failed += 1;
    }
  }
  return { failed, passed, pending };
}

function parseReview(value: unknown): PullRequestRow["review"] {
  if (value === "APPROVED") return "approved";
  if (value === "CHANGES_REQUESTED") return "changes_requested";
  if (value === "REVIEW_REQUIRED") return "review_required";
  return null;
}

function parseState(value: unknown): PullRequestRow["state"] | null {
  if (typeof value !== "string") return null;
  const lower = value.toLowerCase();
  if (lower === "open" || lower === "closed" || lower === "merged") return lower;
  return null;
}

function parseGhPrList(
  stdout: string,
  repo: string,
  branch: string,
  machineId: string,
  checkedAt: string,
): PullRequestRow | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  const pr = parsed[0];
  if (!isRecord(pr)) return null;
  const num = pr.number;
  const state = parseState(pr.state);
  if (typeof num !== "number" || !Number.isInteger(num) || num <= 0 || !state) return null;
  const issues: number[] = [];
  if (Array.isArray(pr.closingIssuesReferences)) {
    const seen = new Set<number>();
    for (const ref of pr.closingIssuesReferences) {
      if (
        isRecord(ref) &&
        typeof ref.number === "number" &&
        Number.isInteger(ref.number) &&
        ref.number > 0
      ) {
        if (!seen.has(ref.number)) {
          seen.add(ref.number);
          issues.push(ref.number);
          if (issues.length >= 20) break;
        }
      }
    }
  }
  const headBranch =
    typeof pr.headRefName === "string" && pr.headRefName.length > 0 ? pr.headRefName : branch;
  return {
    branch: headBranch,
    checked_at: checkedAt,
    checks: summarizeChecks(pr.statusCheckRollup),
    is_draft: Boolean(pr.isDraft),
    issues,
    machine_id: machineId,
    number: num,
    repo,
    review: parseReview(pr.reviewDecision),
    state,
    title: typeof pr.title === "string" ? truncate(pr.title, TITLE_LIMIT) : "",
  };
}

function isUnavailableError(result: GhRunResult): boolean {
  if (result.enoent) return true;
  const lower = result.stderr.toLowerCase();
  return (
    lower.includes("not logged") ||
    lower.includes("gh auth login") ||
    lower.includes("authentication") ||
    lower.includes("no oauth token") ||
    lower.includes("not found")
  );
}

export interface GithubPollerOptions {
  ghBin?: string;
  intervalMs?: number;
  maxTargets?: number;
  runner?: GhRunner;
  timeoutMs?: number;
}

export class GithubPrPoller {
  private readonly config: SenderConfig;
  private readonly ghBin: string;
  private readonly intervalMs: number;
  private readonly maxTargets: number;
  private readonly runner: GhRunner;
  private readonly timeoutMs: number;
  private readonly targets = new Map<string, TargetEntry>();
  private backoffUntilMs = 0;
  private lastPollMs = 0;
  private loggedUnavailable = false;
  private polling = false;

  constructor(config: SenderConfig, options: GithubPollerOptions = {}) {
    this.config = config;
    this.ghBin = options.ghBin ?? process.env.AGENT_BOARD_GH_BIN ?? "gh";
    this.intervalMs = options.intervalMs ?? PERF.githubPollIntervalMs;
    this.maxTargets = options.maxTargets ?? PERF.githubMaxTargets;
    this.runner = options.runner ?? defaultGhRunner;
    this.timeoutMs = options.timeoutMs ?? PERF.githubExecTimeoutMs;
  }

  observe(envelope: EventEnvelope, nowMs = Date.now()): void {
    const repo = envelope.repo;
    if (!repo || repo.host !== "github.com" || !repo.slug || !repo.branch) return;
    const key = `${repo.slug}\0${repo.branch}`;
    this.targets.delete(key);
    this.targets.set(key, {
      branch: repo.branch,
      cwd: envelope.cwd ?? "",
      lastSeenMs: nowMs,
      repo: repo.slug,
    });
    if (this.targets.size > MAX_TRACKED_TARGETS) {
      const oldest = this.targets.keys().next().value;
      if (oldest !== undefined) this.targets.delete(oldest);
    }
  }

  selectTargets(nowMs = Date.now()): TargetEntry[] {
    const cutoff = nowMs - TARGET_RETENTION_MS;
    const fresh: TargetEntry[] = [];
    for (const [key, entry] of this.targets) {
      if (entry.lastSeenMs < cutoff) {
        this.targets.delete(key);
        continue;
      }
      if (isDefaultBranch(entry.branch, entry.cwd)) continue;
      fresh.push(entry);
    }
    fresh.sort((a, b) => b.lastSeenMs - a.lastSeenMs);
    return fresh.slice(0, this.maxTargets);
  }

  async pollOnce(nowMs = Date.now()): Promise<PullRequestRow[]> {
    if (!this.config.githubEnabled) return [];
    if (this.polling) return [];
    if (nowMs < this.backoffUntilMs) return [];
    if (this.lastPollMs > 0 && nowMs - this.lastPollMs < this.intervalMs) return [];

    const targets = this.selectTargets(nowMs);
    if (!targets.length) return [];

    this.polling = true;
    this.lastPollMs = nowMs;
    const pulls: PullRequestRow[] = [];
    try {
      for (const target of targets) {
        const result = await this.runner(
          this.ghBin,
          [
            "pr",
            "list",
            "--repo",
            target.repo,
            "--head",
            target.branch,
            "--state",
            "all",
            "--limit",
            "1",
            "--json",
            GH_PR_FIELDS,
          ],
          this.timeoutMs,
        );
        if (result.code !== 0) {
          if (isUnavailableError(result)) {
            if (!this.loggedUnavailable) {
              log("warn", "gh cli unavailable or unauthenticated; backing off PR polling", {
                stderr: result.stderr.trim().slice(0, 200),
              });
              this.loggedUnavailable = true;
            }
            this.backoffUntilMs = nowMs + AUTH_BACKOFF_MS;
            break;
          }
          continue;
        }
        this.loggedUnavailable = false;
        const checkedAt = new Date(nowMs).toISOString();
        const row = parseGhPrList(
          result.stdout,
          target.repo,
          target.branch,
          this.config.machineId,
          checkedAt,
        );
        if (row) pulls.push(row);
      }
      return pulls;
    } finally {
      this.polling = false;
    }
  }
}
