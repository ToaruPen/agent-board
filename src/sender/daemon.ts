import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CommandResult, PendingCommand, SessionPendingCommand } from "../shared/dialogue.js";
import type { EventEnvelope } from "../shared/envelope.js";
import { parseEnvelope } from "../shared/envelope.js";
import { log } from "../shared/logger.js";
import { isMainModule } from "../shared/main-module.js";
import type { PostOrder } from "../shared/normalizer.js";
import { PERF } from "../shared/perf.js";
import { type SenderConfig, loadConfig, loadToken } from "./config.js";
import { SessionActivityTracker, executeCommand } from "./dialogue.js";
import { type GithubPollerOptions, GithubPrPoller } from "./github.js";
import { SENDER_VERSION } from "./payload.js";
import { QueueMonitor, type QueueMonitorOptions } from "./queue.js";
import {
  appendDeadLetter,
  appendEnvelope,
  claimSpoolFile,
  isToolPulse,
  listClaimFiles,
  listSpoolFiles,
  spoolStats,
} from "./spool.js";
import { T3Manager, type T3ManagerOptions } from "./t3.js";

export interface DaemonOptions {
  coalesceMs?: number;
  fetchFn?: typeof fetch;
  githubOptions?: GithubPollerOptions;
  maxAttempts?: number;
  queueOptions?: QueueMonitorOptions;
  retryBaseMs?: number;
  retryMaxMs?: number;
  t3Options?: T3ManagerOptions;
}

export interface FlushStats {
  batches: number;
  deadLettered: number;
  eventsSent: number;
  requests: number;
}

export function retryDelayMs(
  attempt: number,
  baseMs: number = PERF.retryBaseMs,
  maxMs: number = PERF.retryMaxMs,
): number {
  const jitterByte = globalThis.crypto.getRandomValues(new Uint8Array(1))[0] ?? 0;
  const jitter = Math.floor((jitterByte / 255) * PERF.retryJitterMs);
  return Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1)) + jitter;
}

export function coalesceEnvelopes(events: EventEnvelope[]): EventEnvelope[] {
  const merged = new Map<string, EventEnvelope>();
  const output: EventEnvelope[] = [];
  for (const event of events) {
    if (!isToolPulse(event)) {
      // Never coalesce later tool pulses backwards across a state-changing or input-wait event.
      const prefix = `${event.session_id}\0`;
      for (const key of [...merged.keys()]) {
        if (key.startsWith(prefix)) merged.delete(key);
      }
      output.push(event);
      continue;
    }
    const key = `${event.session_id}\0${event.agent_id ?? ""}\0${event.agent_type ?? ""}\0${event.turn_id ?? ""}`;
    const prior = merged.get(key);
    if (!prior) {
      const copy = { ...event, pulse_count: event.pulse_count ?? 1 };
      merged.set(key, copy);
      output.push(copy);
      continue;
    }
    prior.pulse_count = (prior.pulse_count ?? 1) + (event.pulse_count ?? 1);
    prior.dropped_tool_events = (prior.dropped_tool_events ?? 0) + (event.dropped_tool_events ?? 0);
    prior.event_name = event.event_name;
    if (event.tool_name) prior.tool_name = event.tool_name;
    prior.occurred_at = event.occurred_at;
    prior.cli_version = event.cli_version;
  }
  return output;
}

export function chunkEvents(events: EventEnvelope[]): EventEnvelope[][] {
  const chunks: EventEnvelope[][] = [];
  let current: EventEnvelope[] = [];
  let bytes = 2;
  for (const event of events) {
    const size = Buffer.byteLength(JSON.stringify(event)) + 1;
    if (
      current.length > 0 &&
      (current.length >= PERF.daemonBatchMaxEvents || bytes + size > PERF.daemonBatchMaxBytes)
    ) {
      chunks.push(current);
      current = [];
      bytes = 2;
    }
    current.push(event);
    bytes += size;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

function attemptsPath(config: SenderConfig): string {
  return join(config.home, "event-attempts.json");
}

function readAttempts(config: SenderConfig): Record<string, number> {
  const path = attemptsPath(config);
  if (!existsSync(path)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return {};
    const result: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "number") result[key] = value;
    }
    return result;
  } catch {
    return {};
  }
}

function writeAttempts(config: SenderConfig, attempts: Record<string, number>): void {
  const entries = Object.entries(attempts).slice(-10_000);
  writeFileSync(attemptsPath(config), JSON.stringify(Object.fromEntries(entries)));
}

function recordSuccess(config: SenderConfig, count: number): void {
  writeFileSync(
    config.statePath,
    JSON.stringify({
      events_sent_total: count,
      last_successful_post_at: new Date().toISOString(),
      sender_version: SENDER_VERSION,
    }),
  );
}

function trackerPath(config: SenderConfig): string {
  return join(config.home, "session-activity.json");
}

function loadTracker(config: SenderConfig): SessionActivityTracker {
  const path = trackerPath(config);
  if (!existsSync(path)) return new SessionActivityTracker();
  try {
    return SessionActivityTracker.fromJSON(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    log("warn", "session activity file unreadable", { error: String(error) });
    return new SessionActivityTracker();
  }
}

function parseCommands(value: unknown): PendingCommand[] {
  if (typeof value !== "object" || value === null) return [];
  const raw = (value as Record<string, unknown>).commands;
  if (!Array.isArray(raw)) return [];
  const commands: PendingCommand[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.body !== "string" || typeof rec.message_id !== "string") continue;
    if (rec.kind === "t3_send") {
      if (typeof rec.thread_id === "string") {
        commands.push({
          body: rec.body,
          kind: "t3_send",
          message_id: rec.message_id,
          thread_id: rec.thread_id,
        });
      }
      continue;
    }
    if (rec.kind === "t3_start") {
      if (typeof rec.project_id === "string") {
        commands.push({
          body: rec.body,
          kind: "t3_start",
          message_id: rec.message_id,
          project_id: rec.project_id,
        });
      }
      continue;
    }
    const { body, cli, cwd, message_id, session_id } = rec;
    if (
      (cli === "claude-code" || cli === "codex") &&
      typeof cwd === "string" &&
      typeof session_id === "string"
    ) {
      commands.push({ body, cli, cwd, kind: "session", message_id, session_id });
    }
  }
  return commands;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class DaemonRunner {
  private readonly config: SenderConfig;
  private readonly fetchFn: typeof fetch;
  private readonly maxAttempts: number;
  private readonly stream: string = randomUUID();
  private postSeq = 0;
  private pending: EventEnvelope[] = [];
  private pendingSince = 0;
  private readonly activeClaims = new Set<string>();
  private readonly inFlightSessions = new Set<string>();
  private readonly t3Chains = new Map<string, Promise<void>>();
  private readonly githubPoller: GithubPrPoller;
  private readonly queueMonitor: QueueMonitor;
  private readonly t3Manager: T3Manager;
  private readonly tracker: SessionActivityTracker;
  private trackerDirty = false;
  readonly stats: FlushStats = { batches: 0, deadLettered: 0, eventsSent: 0, requests: 0 };

  constructor(config: SenderConfig, options: DaemonOptions = {}) {
    this.config = config;
    this.fetchFn = options.fetchFn ?? fetch;
    this.maxAttempts = options.maxAttempts ?? PERF.retryMaxAttempts;
    this.retryBaseMs = options.retryBaseMs ?? PERF.retryBaseMs;
    this.retryMaxMs = options.retryMaxMs ?? PERF.retryMaxMs;
    this.coalesceMs = options.coalesceMs ?? PERF.toolCoalesceMs;
    this.tracker = loadTracker(config);
    this.githubPoller = new GithubPrPoller(config, options.githubOptions);
    this.queueMonitor = new QueueMonitor(config, {
      fetchFn: this.fetchFn,
      nextPostOrder: () => this.nextPostOrder(),
      ...options.queueOptions,
    });
    this.t3Manager = new T3Manager(config, {
      fetchFn: this.fetchFn,
      nextPostOrder: () => this.nextPostOrder(),
      reportResult: (messageId, result, reportOptions) =>
        this.reportResultDetailed(messageId, result, reportOptions),
      ...options.t3Options,
    });
  }

  private nextPostOrder(): PostOrder {
    this.postSeq += 1;
    return { seq: this.postSeq, stream: this.stream };
  }

  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly coalesceMs: number;

  private readClaim(path: string, events: EventEnvelope[]): void {
    const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
    const poison: string[] = [];
    for (const line of lines) {
      try {
        const envelope = parseEnvelope(JSON.parse(line));
        if (this.tracker.observe(envelope)) this.trackerDirty = true;
        this.githubPoller.observe(envelope);
        this.t3Manager.observeEnvelope(envelope);
        events.push(envelope);
      } catch {
        poison.push(line);
      }
    }
    if (poison.length) {
      appendDeadLetter(this.config.home, poison, "invalid_spool_line");
      this.stats.deadLettered += poison.length;
    }
  }

  private collect(): EventEnvelope[] {
    const events: EventEnvelope[] = [];
    for (const recovered of listClaimFiles(this.config.spoolDir)) {
      if (this.activeClaims.has(recovered)) continue;
      try {
        this.activeClaims.add(recovered);
        this.readClaim(recovered, events);
      } catch (error) {
        log("warn", "spool claim recovery failed", { error: String(error) });
      }
    }
    for (const file of listSpoolFiles(this.config.spoolDir)) {
      try {
        const claimed = claimSpoolFile(file);
        this.activeClaims.add(claimed);
        this.readClaim(claimed, events);
      } catch (error) {
        log("warn", "spool claim failed", { error: String(error) });
      }
    }
    return events;
  }

  private resolveClaims(): void {
    if (this.pending.length) return;
    for (const path of this.activeClaims) {
      if (existsSync(path)) rmSync(path);
    }
    this.activeClaims.clear();
  }

  private async postBatch(events: EventEnvelope[]): Promise<boolean> {
    const token = loadToken(this.config);
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      this.stats.requests += 1;
      try {
        const order = this.nextPostOrder();
        const response = await this.fetchFn(`${this.config.endpoint}/api/ingest`, {
          body: JSON.stringify({
            events,
            sent_at: new Date().toISOString(),
            seq: order.seq,
            stream: order.stream,
          }),
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          method: "POST",
        });
        if (response.ok) {
          this.stats.batches += 1;
          this.stats.eventsSent += events.length;
          recordSuccess(this.config, this.stats.eventsSent);
          return true;
        }
        if (response.status < 500 && response.status !== 429) {
          appendDeadLetter(
            this.config.home,
            events.map((event) => JSON.stringify(event)),
            `ingest_http_${response.status}`,
          );
          this.stats.deadLettered += events.length;
          return false;
        }
      } catch (error) {
        log("warn", "ingest request failed", { attempt, error: String(error) });
      }
      if (attempt < this.maxAttempts) {
        await sleep(retryDelayMs(attempt, this.retryBaseMs, this.retryMaxMs));
      }
    }
    const attempts = readAttempts(this.config);
    const requeue: EventEnvelope[] = [];
    for (const event of events) {
      const count = (attempts[event.event_id] ?? 0) + 1;
      attempts[event.event_id] = count;
      if (count >= this.maxAttempts) {
        appendDeadLetter(this.config.home, [JSON.stringify(event)], "retry_exhausted");
        this.stats.deadLettered += 1;
        delete attempts[event.event_id];
      } else {
        requeue.push(event);
      }
    }
    writeAttempts(this.config, attempts);
    for (const event of requeue) appendEnvelope(this.config.spoolDir, event);
    return false;
  }

  private async send(events: EventEnvelope[]): Promise<void> {
    for (const chunk of chunkEvents(events)) {
      await this.postBatch(chunk);
    }
  }

  async collectAndMaybeFlush(now = Date.now()): Promise<void> {
    const incoming = this.collect();
    for (const event of incoming) {
      if (isToolPulse(event)) {
        if (!this.pending.length) this.pendingSince = now;
        this.pending.push(event);
        continue;
      }
      if (this.pending.length) {
        const merged = coalesceEnvelopes(this.pending);
        this.pending = [];
        await this.send([...merged, event]);
        continue;
      }
      await this.send([event]);
    }
    if (this.pending.length && now - this.pendingSince >= this.coalesceMs) {
      const merged = coalesceEnvelopes(this.pending);
      this.pending = [];
      await this.send(merged);
    }
    this.resolveClaims();
    this.persistTracker();
  }

  private persistTracker(): void {
    if (!this.trackerDirty) return;
    try {
      writeFileSync(trackerPath(this.config), JSON.stringify(this.tracker));
      this.trackerDirty = false;
    } catch (error) {
      log("warn", "session activity write failed", { error: String(error) });
    }
  }

  async flushAll(): Promise<FlushStats> {
    await this.collectAndMaybeFlush();
    if (this.pending.length) {
      const merged = coalesceEnvelopes(this.pending);
      this.pending = [];
      await this.send(merged);
    }
    this.resolveClaims();
    return this.stats;
  }

  enabledFeatures(): string[] {
    const features: string[] = [];
    if (this.config.githubEnabled) features.push("github");
    if (this.queueMonitor.hasAdapters()) features.push("queues");
    if (this.config.t3Enabled) features.push("t3");
    return features;
  }

  hasQueueMonitor(): boolean {
    return this.queueMonitor.hasAdapters();
  }

  async pollQueuesOnce(nowMs?: number): Promise<{ nextDelayMs: number; posted: boolean }> {
    const outcome = await this.queueMonitor.pollOnce(nowMs);
    return { nextDelayMs: this.queueMonitor.nextPollDelayMs(), posted: outcome.posted };
  }

  async pollT3Once(nowMs?: number): Promise<{ posted: boolean }> {
    const outcome = await this.t3Manager.pollOnce(nowMs);
    return { posted: outcome.posted };
  }

  // `askedMs` is taken before the request, because the machine can sleep while the answer is on its
  // way.
  async heartbeat(): Promise<{ askedMs: number; commands: PendingCommand[]; ok: boolean }> {
    const askedMs = Date.now();
    try {
      const token = loadToken(this.config);
      const depth = spoolStats(this.config.spoolDir).lines + this.pending.length;
      const order = this.nextPostOrder();
      const response = await this.fetchFn(`${this.config.endpoint}/api/heartbeat`, {
        body: JSON.stringify({
          features: this.enabledFeatures(),
          sender_version: SENDER_VERSION,
          sent_at: new Date().toISOString(),
          seq: order.seq,
          spool_depth: depth,
          stream: order.stream,
        }),
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        method: "POST",
      });
      if (!response.ok) return { askedMs, commands: [], ok: false };
      const body: unknown = await response.json().catch(() => null);
      return { askedMs, commands: parseCommands(body), ok: true };
    } catch (error) {
      log("warn", "heartbeat failed", { error: String(error) });
      return { askedMs, commands: [], ok: false };
    }
  }

  async pollAndPostPulls(nowMs = Date.now()): Promise<number> {
    if (!this.config.githubEnabled) return 0;
    const pulls = await this.githubPoller.pollOnce(nowMs);
    if (!pulls.length) return 0;
    try {
      const token = loadToken(this.config);
      const response = await this.fetchFn(`${this.config.endpoint}/api/ingest/pulls`, {
        body: JSON.stringify({ pulls }),
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        method: "POST",
        redirect: "manual",
      });
      if (!response.ok) {
        log("warn", "pulls report rejected", { status: response.status });
        return 0;
      }
      return pulls.length;
    } catch (error) {
      log("warn", "pulls report failed", { error: String(error) });
      return 0;
    }
  }

  private async reportResultDetailed(
    messageId: string,
    result: CommandResult,
    options?: { timeoutMs?: number },
  ): Promise<"ok" | "refused" | "retry"> {
    const controller = options?.timeoutMs !== undefined ? new AbortController() : null;
    const timer =
      controller && options?.timeoutMs !== undefined
        ? setTimeout(() => controller.abort(), options.timeoutMs)
        : null;
    try {
      const token = loadToken(this.config);
      const response = await this.fetchFn(
        `${this.config.endpoint}/api/commands/${encodeURIComponent(messageId)}/result`,
        {
          body: JSON.stringify(result),
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          method: "POST",
          redirect: "manual",
          ...(controller ? { signal: controller.signal } : {}),
        },
      );
      if (response.ok) return "ok";
      log("warn", "command result rejected", { message_id: messageId, status: response.status });
      if (
        response.status >= 400 &&
        response.status < 500 &&
        ![401, 403, 408, 429].includes(response.status)
      ) {
        return "refused";
      }
      return "retry";
    } catch (error) {
      log("warn", "command result failed", { error: String(error), message_id: messageId });
      return "retry";
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  // False when the Worker did not take the result and sending it again could still succeed.
  async reportResult(
    messageId: string,
    result: CommandResult,
    options?: { timeoutMs?: number },
  ): Promise<boolean> {
    return (await this.reportResultDetailed(messageId, result, options)) !== "retry";
  }

  // T3 Code takes an instruction in moments, so those never wait behind a resumed CLI turn.
  // Commands targeting the same T3 thread are serialized so two instructions never race.
  async processCommands(commands: PendingCommand[], askedMs = Date.now()): Promise<void> {
    const sessions: SessionPendingCommand[] = [];
    const t3: Array<Promise<void>> = [];
    for (const command of commands) {
      if (command.kind === "t3_send" || command.kind === "t3_start") {
        const key =
          command.kind === "t3_send"
            ? `thread:${command.thread_id}`
            : `start:${command.project_id}`;
        const prev = this.t3Chains.get(key) ?? Promise.resolve();
        const next = prev.then(() =>
          this.guarded(command.message_id, () => this.t3Manager.executeCommand(command, askedMs)),
        );
        const settled = next.finally(() => {
          if (this.t3Chains.get(key) === settled) this.t3Chains.delete(key);
        });
        this.t3Chains.set(key, settled);
        t3.push(settled);
      } else sessions.push(command);
    }
    for (const command of sessions) {
      if (this.inFlightSessions.has(command.session_id)) continue;
      this.inFlightSessions.add(command.session_id);
      await this.guarded(command.message_id, () => this.runCommand(command));
      this.inFlightSessions.delete(command.session_id);
    }
    await Promise.all(t3);
  }

  private async guarded(messageId: string, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (error) {
      log("warn", "command execution failed", { error: String(error) });
      await this.reportResult(messageId, { reason: "daemon_error", status: "failed" });
    }
  }

  private async runCommand(command: SessionPendingCommand): Promise<void> {
    if (!this.config.dialogueEnabled) {
      await this.reportResult(command.message_id, {
        reason: "dialogue_disabled",
        status: "failed",
      });
      return;
    }
    // Unknown sessions proceed: the Worker offered from its own state, and the
    // local tracker only vetoes when it positively knows a turn is running.
    if (this.tracker.isSafe(command.session_id) === false) {
      await this.reportResult(command.message_id, { reason: "session_busy", status: "held_busy" });
      return;
    }
    await this.reportResult(command.message_id, { status: "running" });
    const outcome = await executeCommand(command);
    await this.reportResult(command.message_id, outcome);
  }
}

export async function flushOnce(
  config: SenderConfig,
  options: DaemonOptions = {},
): Promise<FlushStats> {
  const runner = new DaemonRunner(config, options);
  return runner.flushAll();
}

async function main(): Promise<void> {
  const config = loadConfig();
  const once = process.argv.includes("--once");
  const runner = new DaemonRunner(config, {
    maxAttempts: Math.min(
      10,
      Math.max(1, Number(process.env.AGENT_BOARD_RETRY_MAX_ATTEMPTS ?? PERF.retryMaxAttempts)),
    ),
    retryBaseMs: Math.max(10, Number(process.env.AGENT_BOARD_RETRY_BASE_MS ?? PERF.retryBaseMs)),
    retryMaxMs: Math.max(10, Number(process.env.AGENT_BOARD_RETRY_MAX_MS ?? PERF.retryMaxMs)),
  });
  if (once) {
    await runner.flushAll();
    const { askedMs, commands } = await runner.heartbeat();
    await runner.processCommands(commands, askedMs);
    return;
  }
  const pollMs: number = PERF.daemonPollMs;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runner.collectAndMaybeFlush();
    } finally {
      running = false;
    }
  };
  const beat = async () => {
    const { askedMs, commands } = await runner.heartbeat();
    if (commands.length) void runner.processCommands(commands, askedMs);
  };
  const pollGithub = () => {
    void runner.pollAndPostPulls();
  };
  const pollT3 = () => {
    void runner.pollT3Once();
  };
  let stopped = false;
  let queueTimer: NodeJS.Timeout | null = null;
  const scheduleQueuePoll = (delayMs: number) => {
    if (stopped || !runner.hasQueueMonitor()) return;
    queueTimer = setTimeout(async () => {
      try {
        const outcome = await runner.pollQueuesOnce();
        scheduleQueuePoll(outcome.nextDelayMs);
      } catch (error) {
        log("warn", "queue poll failed", { error: String(error) });
        scheduleQueuePoll(PERF.queueIdlePollMs);
      }
    }, delayMs);
  };
  await tick();
  await beat();
  if (config.githubEnabled) pollGithub();
  if (config.t3Enabled) pollT3();
  if (runner.hasQueueMonitor()) scheduleQueuePoll(0);
  const watcher = existsSync(config.spoolDir) ? watch(config.spoolDir, () => void tick()) : null;
  const poll = setInterval(() => void tick(), pollMs);
  const heartbeat = setInterval(() => void beat(), PERF.heartbeatIntervalMs);
  const githubTimer = config.githubEnabled
    ? setInterval(pollGithub, PERF.githubPollIntervalMs)
    : null;
  const t3Timer = config.t3Enabled ? setInterval(pollT3, PERF.t3PollIntervalMs) : null;
  const stop = () => {
    stopped = true;
    watcher?.close();
    clearInterval(poll);
    clearInterval(heartbeat);
    if (githubTimer) clearInterval(githubTimer);
    if (t3Timer) clearInterval(t3Timer);
    if (queueTimer) clearTimeout(queueTimer);
    void runner.flushAll().finally(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

if (isMainModule(import.meta.url, process.argv[1])) {
  void main().catch((error) => {
    log("error", "daemon failed", { error: String(error) });
    process.exitCode = 1;
  });
}
