import { type CommandResult, MUSE_THREAD_ID } from "../shared/dialogue.js";
import {
  type PullRequestRow,
  type RunRow,
  parseEnvelope,
  parsePullRequestReport,
} from "../shared/envelope.js";
import { parsePostOrder } from "../shared/normalizer.js";
import { PERF } from "../shared/perf.js";
import { parseQueueIngestBody } from "../shared/queue-wire.js";
import type { QueueSourceRow } from "../shared/queue.js";
import { parseT3IngestBody, t3DialogueThreadId } from "../shared/t3-wire.js";
import type { T3SourceRow, T3ThreadRow } from "../shared/t3.js";
import { DEMO_MACHINES, DEMO_SESSIONS } from "./demo.js";
import { handleMcpRequest } from "./mcp.js";
import {
  BoardService,
  type QueueObservedNotice,
  SqlBoardBackend,
  type SqlStorage,
  type T3ObservedNotice,
} from "./store.js";

export interface DurableObjectState {
  acceptWebSocket(socket: WebSocket): void;
  getWebSockets(): WebSocket[];
  storage: {
    deleteAlarm?(): Promise<void>;
    getAlarm?(): Promise<number | null>;
    setAlarm?(time: number): Promise<void>;
    sql: SqlStorage;
    transactionSync?<T>(closure: () => T): T;
  };
}

interface WebSocketPairConstructor {
  new (): { 0: WebSocket; 1: WebSocket };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    status,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

const DIALOGUE_ERROR_STATUS: Record<string, number> = {
  "invalid dialogue body": 400,
  "invalid transition": 409,
  "message belongs to another machine": 403,
  "message body is empty": 400,
  "message not found": 404,
  "message too long": 400,
  "project not found": 404,
  "session not found": 404,
  "t3 not enabled on machine": 409,
  "thread not found": 404,
};

function dialogueError(caught: unknown): Response | null {
  const message = caught instanceof Error ? caught.message : "";
  const status = DIALOGUE_ERROR_STATUS[message];
  return status ? json({ error: message }, status) : null;
}

async function dialogueBody(request: Request): Promise<Record<string, unknown>> {
  const body: unknown = await request.json().catch(() => null);
  if (!isRecord(body)) throw new Error("invalid dialogue body");
  return body;
}

function text(value: unknown): string {
  if (typeof value !== "string") throw new Error("invalid dialogue body");
  return value;
}

function commandResult(body: Record<string, unknown>): CommandResult {
  const status = body.status;
  if (
    status !== "answered" &&
    status !== "failed" &&
    status !== "held_busy" &&
    status !== "running"
  ) {
    throw new Error("invalid dialogue body");
  }
  const result: CommandResult = { status };
  if (typeof body.accepted === "boolean") result.accepted = body.accepted;
  if (typeof body.reply === "string") result.reply = body.reply;
  if (typeof body.reason === "string") result.reason = body.reason;
  if (typeof body.thread_id === "string") result.thread_id = body.thread_id;
  return result;
}

function bounded(value: string | null, fallback: number, max: number): number {
  const parsed = value ? Number(value) : fallback;
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(parsed)));
}

export class BoardDurableObject {
  private readonly backend: SqlBoardBackend;
  private readonly service: BoardService;
  private readonly state: DurableObjectState;

  constructor(state: DurableObjectState) {
    this.state = state;
    const storage = state.storage;
    const runInTransaction = storage.transactionSync
      ? storage.transactionSync.bind(storage)
      : undefined;
    this.backend = new SqlBoardBackend(storage.sql, runInTransaction);
    this.service = new BoardService(this.backend);
  }

  private broadcastSession(
    session: ReturnType<BoardService["listSessions"]>[number],
    runs?: RunRow[],
  ): void {
    const payload = JSON.stringify({
      ...(runs && runs.length > 0 ? { runs } : {}),
      session,
      sequence: session.board_seq,
      type: "session",
    });
    for (const socket of this.state.getWebSockets()) {
      try {
        socket.send(payload);
        this.backend.metrics.broadcasts += 1;
      } catch {
        try {
          socket.close(1011, "send failed");
        } catch {
          // The socket is already gone. Other sockets still receive the row.
        }
      }
    }
  }

  // online carries the transition direction so the board never infers it from heartbeat age.
  private broadcastMachine(
    machine: ReturnType<BoardService["listMachines"]>[number],
    online: boolean,
  ): void {
    const payload = JSON.stringify({ machine, online, type: "machine" });
    for (const socket of this.state.getWebSockets()) {
      try {
        socket.send(payload);
        this.backend.metrics.broadcasts += 1;
      } catch {
        try {
          socket.close(1011, "send failed");
        } catch {
          // The socket is already gone. Other sockets still receive the row.
        }
      }
    }
  }

  // Pushes offline transitions for machines whose heartbeat has gone stale.
  private sweepMachines(): void {
    for (const machine of this.service.sweepMachineTransitions(new Date().toISOString())) {
      this.broadcastMachine(machine, false);
    }
  }

  private broadcastThreads(threadIds: Iterable<string>): void {
    for (const threadId of new Set(threadIds)) {
      this.broadcastThread(threadId);
    }
  }

  private async scheduleNextAlarm(): Promise<void> {
    const storage = this.state.storage;
    const machineDeadline = this.service.nextMachineStaleDeadline();
    const dialogueDeadline = this.service.nextDialogueDeadline();
    const deadline =
      machineDeadline === null
        ? dialogueDeadline
        : dialogueDeadline === null
          ? machineDeadline
          : Math.min(machineDeadline, dialogueDeadline);
    if (deadline !== null) {
      if (storage.setAlarm) await storage.setAlarm(deadline);
    } else if (storage.deleteAlarm) {
      await storage.deleteAlarm();
    }
  }

  // Pushes online transitions from a heartbeat, sweeps for machines gone stale (offline
  // transitions), and re-arms the alarm at the next machine or dialogue deadline.
  private async propagateMachineTransitions(
    onlineTransitions: ReturnType<BoardService["listMachines"]>,
  ): Promise<void> {
    for (const machine of onlineTransitions) this.broadcastMachine(machine, true);
    this.sweepMachines();
    await this.scheduleNextAlarm();
  }

  async alarm(): Promise<void> {
    const nowIso = new Date().toISOString();
    const transitioned = this.service.sweepDialogueDeadlines(nowIso);
    this.broadcastThreads(transitioned.map((message) => message.thread_id));
    await this.propagateMachineTransitions([]);
  }

  private broadcastPulls(pulls: PullRequestRow[]): void {
    const payload = JSON.stringify({ pulls, type: "pulls" });
    for (const socket of this.state.getWebSockets()) {
      try {
        socket.send(payload);
        this.backend.metrics.broadcasts += 1;
      } catch {
        try {
          socket.close(1011, "send failed");
        } catch {
          // The socket is already gone. Other sockets still receive the update.
        }
      }
    }
  }

  private broadcastQueues(queues: QueueSourceRow[]): void {
    const payload = JSON.stringify({ queues, type: "queues" });
    for (const socket of this.state.getWebSockets()) {
      try {
        socket.send(payload);
        this.backend.metrics.broadcasts += 1;
      } catch {
        try {
          socket.close(1011, "send failed");
        } catch {
          // The socket is already gone. Other sockets still receive the update.
        }
      }
    }
  }

  private broadcastT3(sources: T3SourceRow[], threads: T3ThreadRow[]): void {
    const payload = JSON.stringify({ sources, threads, type: "t3" });
    for (const socket of this.state.getWebSockets()) {
      try {
        socket.send(payload);
        this.backend.metrics.broadcasts += 1;
      } catch {
        try {
          socket.close(1011, "send failed");
        } catch {
          // The socket is already gone. Other sockets still receive the update.
        }
      }
    }
  }

  private broadcastObserved(queues: QueueObservedNotice[], t3: T3ObservedNotice[]): void {
    const payload = JSON.stringify({ queues, t3, type: "observed" });
    for (const socket of this.state.getWebSockets()) {
      try {
        socket.send(payload);
        this.backend.metrics.broadcasts += 1;
      } catch {
        try {
          socket.close(1011, "send failed");
        } catch {
          // The socket is already gone. Other sockets still receive the notice.
        }
      }
    }
  }

  private broadcastThread(threadId: string): void {
    const payload = JSON.stringify({ thread_id: threadId, type: "thread" });
    for (const socket of this.state.getWebSockets()) {
      try {
        socket.send(payload);
        this.backend.metrics.broadcasts += 1;
      } catch {
        try {
          socket.close(1011, "send failed");
        } catch {
          // The socket is already gone. Other sockets still receive the notice.
        }
      }
    }
  }

  private async dialogue(request: Request, url: URL): Promise<Response | null> {
    const threadMatch = url.pathname.match(/^\/internal\/sessions\/([^/]+)\/messages$/);
    const threadId = threadMatch
      ? decodeURIComponent(threadMatch[1] as string)
      : url.pathname === "/internal/muse/messages"
        ? MUSE_THREAD_ID
        : null;
    if (threadId !== null && request.method === "POST") {
      const body = await dialogueBody(request);
      const message = this.service.createMessage(threadId, text(body.body));
      this.broadcastThread(threadId);
      await this.scheduleNextAlarm();
      return json({ message }, 201);
    }
    if (threadId !== null && request.method === "GET") {
      const limit = bounded(
        url.searchParams.get("limit"),
        PERF.dialogueThreadCap,
        PERF.dialogueThreadCap,
      );
      return json({ messages: this.service.listThread(threadId, limit) });
    }
    if (url.pathname === "/internal/muse/inbox" && request.method === "GET") {
      const nowIso = new Date().toISOString();
      const expired = this.service.expireMessages(null, nowIso);
      if (expired.length > 0) this.broadcastThreads(expired.map((m) => m.thread_id));
      return json({ messages: this.service.museInbox(nowIso) });
    }
    if (url.pathname === "/internal/muse/reply" && request.method === "POST") {
      const body = await dialogueBody(request);
      const outcome = this.service.museReply(text(body.message_id), text(body.body));
      this.broadcastThread(MUSE_THREAD_ID);
      await this.scheduleNextAlarm();
      return json(outcome);
    }
    if (url.pathname === "/internal/t3/messages" && request.method === "GET") {
      const machineId = url.searchParams.get("machine");
      const t3Thread = url.searchParams.get("thread");
      if (!machineId || !t3Thread) throw new Error("invalid dialogue body");
      const limit = bounded(
        url.searchParams.get("limit"),
        PERF.dialogueThreadCap,
        PERF.dialogueThreadCap,
      );
      return json({
        messages: this.service.listThread(t3DialogueThreadId(machineId, t3Thread), limit),
      });
    }
    if (url.pathname === "/internal/t3/messages" && request.method === "POST") {
      const machineId = url.searchParams.get("machine");
      const t3Thread = url.searchParams.get("thread");
      if (!machineId || !t3Thread) throw new Error("invalid dialogue body");
      const body = await dialogueBody(request);
      const message = this.service.createT3Message(machineId, t3Thread, text(body.body));
      this.broadcastThread(message.thread_id);
      await this.scheduleNextAlarm();
      return json({ message }, 201);
    }
    if (url.pathname === "/internal/t3/start" && request.method === "POST") {
      const body = await dialogueBody(request);
      const message = this.service.createT3Start(
        text(body.machine_id),
        text(body.project_id),
        text(body.body),
      );
      this.broadcastThread(message.thread_id);
      await this.scheduleNextAlarm();
      return json({ message }, 201);
    }
    if (url.pathname === "/internal/t3/starts" && request.method === "GET") {
      const limit = bounded(
        url.searchParams.get("limit"),
        PERF.dialogueThreadCap,
        PERF.dialogueThreadCap,
      );
      return json({ messages: this.service.listT3Starts(limit) });
    }
    const resultMatch = url.pathname.match(/^\/internal\/commands\/([^/]+)\/result$/);
    if (resultMatch && request.method === "POST") {
      const body = await dialogueBody(request);
      const outcome = this.service.reportResult(
        text(body.machine_id),
        decodeURIComponent(resultMatch[1] as string),
        commandResult(body),
      );
      if (outcome.previousThreadId) this.broadcastThread(outcome.previousThreadId);
      this.broadcastThread(outcome.message.thread_id);
      await this.scheduleNextAlarm();
      return json(outcome);
    }
    return null;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    try {
      const dialogue = await this.dialogue(request, url).catch((caught: unknown) => {
        const mapped = dialogueError(caught);
        if (mapped) return mapped;
        throw caught;
      });
      if (dialogue) return dialogue;
      if (url.pathname === "/internal/stream") {
        if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
          return json({ error: "websocket upgrade required" }, 426);
        }
        const Pair = (globalThis as unknown as { WebSocketPair: WebSocketPairConstructor })
          .WebSocketPair;
        const pair = new Pair();
        const client = pair[0];
        const server = pair[1];
        this.state.acceptWebSocket(server);
        server.send(
          JSON.stringify({
            machines: this.service.listMachines(),
            pulls: this.service.listPulls(),
            queues: this.service.listQueueSources(),
            sequence: this.service.metrics().sequence,
            server_time: new Date().toISOString(),
            sessions: this.service.listBoardSessions(),
            t3: this.service.listT3(),
            type: "snapshot",
          }),
        );
        this.backend.metrics.broadcasts += 1;
        return new Response(null, {
          status: 101,
          webSocket: client,
        } as unknown as ResponseInit);
      }
      if (url.pathname === "/internal/mcp") return handleMcpRequest(request, this.service);
      if (url.pathname === "/internal/ingest" && request.method === "POST") {
        const body: unknown = await request.json();
        if (!isRecord(body) || typeof body.machine_id !== "string" || !Array.isArray(body.events)) {
          return json({ error: "invalid ingest body" }, 400);
        }
        if (body.events.length > PERF.ingestMaxEvents) {
          return json({ error: "too many events" }, 413);
        }
        const envelopes = body.events.map((event) => parseEnvelope(event));
        const sentAt = typeof body.sent_at === "string" ? body.sent_at : undefined;
        const postOrder = parsePostOrder(body);
        const outcome = this.service.ingest(
          body.machine_id,
          envelopes,
          new Date().toISOString(),
          sentAt,
          postOrder,
        );
        for (const session of outcome.changed) {
          this.broadcastSession(session, outcome.closedRuns[session.session_id]);
        }
        // Sweep only: a sweep can only move the earliest deadline later, so the armed alarm stays
        // valid and ingest makes no alarm write.
        this.sweepMachines();
        return json({ ...outcome, metrics: this.service.metrics() });
      }
      if (url.pathname === "/internal/heartbeat" && request.method === "POST") {
        const body: unknown = await request.json();
        if (!isRecord(body) || typeof body.machine_id !== "string") {
          return json({ error: "invalid heartbeat body" }, 400);
        }
        let features: string[] | null | undefined;
        if (body.features === null) {
          features = null;
        } else if (Array.isArray(body.features)) {
          features = body.features
            .filter(
              (item): item is string =>
                typeof item === "string" && item.length > 0 && item.length <= 32,
            )
            .slice(0, 16);
        }
        const sentAt = typeof body.sent_at === "string" ? body.sent_at : undefined;
        const postOrder = parsePostOrder(body);
        const outcome = this.service.heartbeat(
          body.machine_id,
          typeof body.sender_version === "string" ? body.sender_version : "unknown",
          typeof body.spool_depth === "number" ? Math.max(0, Math.floor(body.spool_depth)) : 0,
          new Date().toISOString(),
          features,
          sentAt,
          postOrder,
        );
        this.broadcastThreads(outcome.transitionedThreads);
        await this.propagateMachineTransitions(outcome.machineTransitions);
        // The sender contract stays { commands, throttled }; transitions go to the board only.
        return json({ commands: outcome.commands, throttled: outcome.throttled });
      }
      if (url.pathname === "/internal/pulls" && request.method === "POST") {
        const body: unknown = await request.json();
        if (!isRecord(body) || typeof body.machine_id !== "string" || !Array.isArray(body.pulls)) {
          return json({ error: "invalid pulls body" }, 400);
        }
        if (body.pulls.length > 50) {
          return json({ error: "too many pulls" }, 413);
        }
        const nowIso = new Date().toISOString();
        const parsed = body.pulls.map((item) =>
          parsePullRequestReport(item, body.machine_id as string, nowIso),
        );
        const outcome = this.service.putPulls(body.machine_id, parsed);
        if (outcome.changed) this.broadcastPulls(outcome.pulls);
        return json({ accepted: parsed.length, changed: outcome.changed });
      }
      if (url.pathname === "/internal/pulls" && request.method === "GET") {
        return json({ pulls: this.service.listPulls() });
      }
      if (url.pathname === "/internal/queues" && request.method === "POST") {
        const body: unknown = await request.json();
        if (!isRecord(body) || typeof body.machine_id !== "string") {
          return json({ error: "invalid queues body" }, 400);
        }
        const nowIso = new Date().toISOString();
        const sentAt = typeof body.sent_at === "string" ? body.sent_at : undefined;
        const postOrder = parsePostOrder(body);
        const clockOffsetMs = this.service.observeMachineClock(
          body.machine_id,
          sentAt,
          nowIso,
          postOrder,
        );
        const parsed = parseQueueIngestBody(body, body.machine_id, nowIso, clockOffsetMs);
        const outcome = this.service.ingestQueues(body.machine_id, parsed);
        if (outcome.changed.length > 0) this.broadcastQueues(outcome.changed);
        if (outcome.observed.length > 0) this.broadcastObserved(outcome.observed, []);
        return json({
          accepted_intervals: parsed.intervals.length,
          accepted_records: parsed.records.length,
          accepted_snapshots: parsed.snapshots.length,
          changed: outcome.changed.length,
        });
      }
      if (url.pathname === "/internal/queues" && request.method === "GET") {
        return json({ queues: this.service.listQueueSources() });
      }
      if (url.pathname === "/internal/queue-stats" && request.method === "GET") {
        const hoursRaw = Number(url.searchParams.get("hours") ?? 24);
        const hours = hoursRaw === 168 || hoursRaw === 720 ? hoursRaw : 24;
        return json(this.service.queueStats(hours));
      }
      if (url.pathname === "/internal/queue-jobs" && request.method === "GET") {
        const limit = bounded(
          url.searchParams.get("limit"),
          PERF.queueJobsDefaultLimit,
          PERF.queueJobsMaxLimit,
        );
        const machineId = url.searchParams.get("machine") ?? undefined;
        const sourceId = url.searchParams.get("source") ?? undefined;
        return json({
          jobs: this.service.listQueueJobs({
            limit,
            ...(machineId ? { machineId } : {}),
            ...(sourceId ? { sourceId } : {}),
          }),
        });
      }
      if (url.pathname === "/internal/t3" && request.method === "POST") {
        const body: unknown = await request.json();
        if (!isRecord(body) || typeof body.machine_id !== "string") {
          return json({ error: "invalid t3 body" }, 400);
        }
        const nowIso = new Date().toISOString();
        const sentAt = typeof body.sent_at === "string" ? body.sent_at : undefined;
        const postOrder = parsePostOrder(body);
        const clockOffsetMs = this.service.observeMachineClock(
          body.machine_id,
          sentAt,
          nowIso,
          postOrder,
        );
        const parsed = parseT3IngestBody(body, body.machine_id, nowIso, clockOffsetMs);
        if (parsed.expired) {
          return json({ accepted_threads: 0, changed: false });
        }
        const outcome = this.service.ingestT3(
          body.machine_id,
          parsed.source,
          parsed.threads,
          parsed.rawTimesByThread,
          Boolean(parsed.skewed),
          parsed.postOrder,
        );
        if (outcome.changed) this.broadcastT3(outcome.sources, outcome.threads);
        else if (outcome.observed) this.broadcastObserved([], [outcome.observed]);
        return json({
          accepted_threads: parsed.skewed ? 0 : parsed.threads.length,
          changed: outcome.changed,
        });
      }
      if (url.pathname === "/internal/t3" && request.method === "GET") {
        return json(this.service.listT3());
      }
      if (url.pathname === "/internal/sessions" && request.method === "GET") {
        const machineId = url.searchParams.get("machine_id") ?? undefined;
        if (url.searchParams.get("view") === "board") {
          return json({
            server_time: new Date().toISOString(),
            sessions: this.service.listBoardSessions(machineId),
          });
        }
        const limit = bounded(
          url.searchParams.get("limit"),
          PERF.readDefaultLimit,
          PERF.readMaxLimit,
        );
        const offsetRaw = Number(url.searchParams.get("offset") ?? 0);
        const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0;
        return json({
          sessions: this.service.listSessions(machineId, limit, offset),
        });
      }
      const sessionMatch = url.pathname.match(/^\/internal\/sessions\/([^/]+)$/);
      if (sessionMatch && request.method === "GET") {
        const session = this.service.getSession(decodeURIComponent(sessionMatch[1] as string));
        return session ? json({ session }) : json({ error: "session not found" }, 404);
      }
      const eventsMatch = url.pathname.match(/^\/internal\/sessions\/([^/]+)\/events$/);
      if (eventsMatch && request.method === "GET") {
        const limit = bounded(
          url.searchParams.get("limit"),
          PERF.recentEventsDefaultLimit,
          PERF.recentEventsMaxLimit,
        );
        return json({
          events: this.service.recentEvents(decodeURIComponent(eventsMatch[1] as string), limit),
        });
      }
      if (url.pathname === "/internal/runs" && request.method === "GET") {
        const limit = bounded(
          url.searchParams.get("limit"),
          PERF.runsDefaultLimit,
          PERF.runsMaxLimit,
        );
        const sessionId = url.searchParams.get("session_id") ?? undefined;
        const since = url.searchParams.get("since") ?? undefined;
        return json(
          this.service.listRuns({
            limit,
            ...(sessionId ? { sessionId } : {}),
            ...(since ? { since } : {}),
          }),
        );
      }
      if (url.pathname === "/internal/machines")
        return json({ machines: this.service.listMachines() });
      if (url.pathname === "/internal/resync") {
        const since = Number(url.searchParams.get("since") ?? 0);
        return json(this.service.resync(Number.isFinite(since) ? since : 0));
      }
      if (url.pathname === "/internal/metrics") return json({ metrics: this.service.metrics() });
      if (url.pathname === "/internal/prune" && request.method === "POST") {
        const body: unknown = await request.json().catch(() => ({}));
        const record = isRecord(body) ? body : {};
        const eventDays: number =
          typeof record.event_retention_days === "number"
            ? record.event_retention_days
            : PERF.eventRetentionDays;
        const sessionDays: number =
          typeof record.session_retention_days === "number"
            ? record.session_retention_days
            : PERF.sessionRetentionDays;
        const now = new Date();
        const expired = this.service.sweepDialogueDeadlines(now.toISOString());
        this.broadcastThreads(expired.map((m) => m.thread_id));
        const pruned = this.service.prune(now, eventDays, sessionDays);
        await this.scheduleNextAlarm();
        return json({ pruned });
      }
      if (url.pathname === "/internal/demo-seed" && request.method === "POST") {
        for (const machine of DEMO_MACHINES) this.service.seedMachine(machine);
        for (const session of DEMO_SESSIONS) this.service.seedSession(session);
        return json({ seeded: true });
      }
      return json({ error: "not found" }, 404);
    } catch (caught) {
      const msg = caught instanceof Error ? caught.message : "internal error";
      const isBadInput =
        msg.includes("envelope") ||
        msg.includes("pull request") ||
        msg.includes("queue ") ||
        msg.includes("t3 ");
      return json({ error: msg }, isBadInput ? 400 : 500);
    }
  }

  webSocketMessage(_socket: WebSocket, _message: string | ArrayBuffer): void {
    return;
  }

  webSocketClose(_socket: WebSocket): void {
    return;
  }
}
