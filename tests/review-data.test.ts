import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { DaemonRunner } from "../src/sender/daemon.js";
import { payloadToEnvelope } from "../src/sender/payload.js";
import { T3Manager } from "../src/sender/t3.js";
import type { EventEnvelope } from "../src/shared/envelope.js";
import { parseEnvelope } from "../src/shared/envelope.js";
import { T3_ID_LIMIT } from "../src/shared/limits.js";
import { alignEventTime, hydrateSessionRow } from "../src/shared/normalizer.js";
import { PERF } from "../src/shared/perf.js";
import { parseQueueIngestBody } from "../src/shared/queue-wire.js";
import { isValidT3Id, parseT3IngestBody, t3DialogueThreadId } from "../src/shared/t3-wire.js";
import { BoardDurableObject } from "../src/worker/board-do.js";
import { BoardService, MemoryBoardBackend, SqlBoardBackend } from "../src/worker/store.js";
import { createSqliteStorage } from "./sqlite-helper.js";

const T0 = "2026-06-01T12:00:00.000Z";

function at(offsetMs: number): string {
  return new Date(Date.parse(T0) + offsetMs).toISOString();
}

function envelope(id: string, name: string, extra: Partial<EventEnvelope> = {}): EventEnvelope {
  return {
    cli: "claude-code",
    cli_version: "test",
    cwd: "/workspace/demo",
    event_id: id,
    event_name: name,
    occurred_at: T0,
    sender_version: "0.2.0",
    session_id: "sess-1",
    v: 1,
    ...extra,
  };
}

// Finding 1: route persistence on first offer (T3 never flips to CLI, CLI never flips to T3)
const threadReport = (thread_id: string) =>
  parseT3IngestBody(
    {
      sent_at: at(0),
      source: { observed_at: at(0), projects: [{ name: "p", project_id: "p-1" }], status: "ok" },
      threads: [
        {
          project_id: "p-1",
          provider: "codex",
          state: "idle",
          thread_id,
          title: "Demo",
          updated_at: at(0),
        },
      ],
    },
    "machine-a",
    at(0),
  );

test("an instruction for a session never ends up in a T3 thread nobody picked", () => {
  const service = new BoardService(new MemoryBoardBackend());
  service.heartbeat("machine-a", "0.2.0", 0, at(0), ["t3"]);
  const start = (id: string, session_id: string, extra: Partial<EventEnvelope>, ms = 0) =>
    service.ingest(
      "machine-a",
      [envelope(id, "SessionStart", { occurred_at: at(ms), session_id, ...extra })],
      at(ms),
      at(ms),
    );
  start("d-1", "parent", { t3_thread_id: "th-1" });
  start("d-2", "child", { parent_session_id: "parent", t3_thread_id: "th-1" });
  start("d-3", "resumed", { t3_thread_id: "th-1" });
  const ask = (session: string, ms: number) => {
    service.createMessage(session, "go on", at(ms));
    const commands = service.offerCommands("machine-a", at(ms + 1));
    const { reason, status } = service.listThread(session, 10).at(-1) ?? {};
    return [
      commands.map((command) => ("session_id" in command ? command.session_id : command)),
      status,
      reason,
    ];
  };
  assert.deepEqual(ask("parent", 10), [[], "failed", "in_t3_thread"]);
  // It only inherited the thread id, so it is reached on the command line.
  assert.deepEqual(ask("child", 20), [["child"], "delivered", null]);
  assert.deepEqual(ask("resumed", 30), [[], "failed", "in_t3_thread"]);
  // Resumed in a terminal: the thread has no part in it any more.
  start("d-4", "resumed", {}, 40);
  assert.equal(service.getSession("resumed")?.t3_thread_id, null);
  assert.deepEqual(ask("resumed", 50), [["resumed"], "delivered", null]);
});

test("a session instruction that went to the command line stays there", () => {
  // 1c. Offered via CLI first, held_busy, then t3 turns on + session gains t3_thread_id -> stays CLI, never T3
  const backend3 = new MemoryBoardBackend();
  const svc3 = new BoardService(backend3);
  svc3.heartbeat("machine-a", "0.2.0", 0, at(0), []);
  svc3.ingest("machine-a", [envelope("e-3", "SessionStart", { session_id: "sess-cli" })], at(0));
  const msgCli = svc3.createMessage("sess-cli", "via cli", at(1));
  const cliOffer1 = svc3.offerCommands("machine-a", at(2));
  assert.equal(cliOffer1.length, 1);
  assert.equal("cli" in (cliOffer1[0] as object), true);
  assert.equal(backend3.getMessage(msgCli.message_id)?.route, "cli");
  svc3.reportResult("machine-a", msgCli.message_id, { status: "held_busy" }, at(3));
  // Turn t3 on and attach t3_thread_id to session
  svc3.heartbeat("machine-a", "0.2.0", 0, at(40_000), ["t3"]);
  svc3.ingest(
    "machine-a",
    [
      envelope("e-4", "Stop", {
        occurred_at: at(40_000),
        session_id: "sess-cli",
        t3_thread_id: "th-9",
      }),
    ],
    at(40_000),
    at(40_000),
  );
  const cliOffer2 = svc3.offerCommands("machine-a", at(41_000));
  assert.equal(cliOffer2.length, 1);
  assert.equal("cli" in (cliOffer2[0] as object), true);
  assert.notEqual(cliOffer2[0]?.kind, "t3_send");
});

// Finding 2: reportResult accepts thread_id on answered and failed, moving start message and reply out of t3-start:
test("reportResult accepts thread_id on answered and failed and moves t3-start message and reply", () => {
  const backend = new MemoryBoardBackend();
  const service = new BoardService(backend);
  service.heartbeat("machine-a", "0.2.0", 0, at(0), ["t3"]);
  const { source, threads } = parseT3IngestBody(
    {
      source: { observed_at: at(0), projects: [{ name: "proj", project_id: "p-1" }], status: "ok" },
      threads: [],
    },
    "machine-a",
    at(0),
  );
  service.ingestT3("machine-a", source, threads);

  // Case A: answered directly from delivered with thread_id -> both message and reply move to t3:machine-a:th-ans
  const startAns = service.createT3Start("machine-a", "p-1", "start and answer", at(1));
  service.offerCommands("machine-a", at(2));
  const ansOutcome = service.reportResult(
    "machine-a",
    startAns.message_id,
    { reply: "Done immediately", status: "answered", thread_id: "th-ans" },
    at(3),
  );
  const expectedAnsThread = t3DialogueThreadId("machine-a", "th-ans");
  assert.equal(ansOutcome.previousThreadId, "t3-start:machine-a");
  assert.equal(ansOutcome.message.thread_id, expectedAnsThread);
  assert.equal(ansOutcome.message.t3_thread_id, "th-ans");
  assert.equal(ansOutcome.replyMessage?.thread_id, expectedAnsThread);
  assert.equal(service.listT3Starts(10).length, 0);
  const movedAns = service.listThread(expectedAnsThread, 10);
  assert.equal(movedAns.length, 2);
  assert.equal(movedAns[0]?.message_id, startAns.message_id);
  assert.equal(movedAns[1]?.reply_to, startAns.message_id);

  // Case B: failed with thread_id while still in t3-start: -> moves to t3:machine-a:th-fail
  const startFail = service.createT3Start("machine-a", "p-1", "start and fail", at(10));
  service.offerCommands("machine-a", at(11));
  const failOutcome = service.reportResult(
    "machine-a",
    startFail.message_id,
    { reason: "waiting_for_input", status: "failed", thread_id: "th-fail" },
    at(12),
  );
  const expectedFailThread = t3DialogueThreadId("machine-a", "th-fail");
  assert.equal(failOutcome.previousThreadId, "t3-start:machine-a");
  assert.equal(failOutcome.message.thread_id, expectedFailThread);
  assert.equal(failOutcome.message.t3_thread_id, "th-fail");
  assert.equal(service.listT3Starts(10).length, 0);
  assert.equal(service.listThread(expectedFailThread, 10)[0]?.message_id, startFail.message_id);
});

// Finding 3: observation-time-only queue and T3 reports broadcast { type: "observed" } without jobs, threads, or board_seq
test("identical queue and T3 reports with newer observed_at broadcast compact observed messages without board_seq", async () => {
  const sqlite = createSqliteStorage();
  try {
    const pushed: Array<Record<string, unknown>> = [];
    const fakeSocket = {
      close() {
        return;
      },
      send(data: string) {
        pushed.push(JSON.parse(data) as Record<string, unknown>);
      },
    } as unknown as WebSocket;

    const doInstance = new BoardDurableObject({
      acceptWebSocket() {
        return;
      },
      getWebSockets() {
        return [fakeSocket];
      },
      storage: { sql: sqlite },
    });

    const t1 = new Date(Date.now() - 60_000).toISOString();
    const t2 = new Date().toISOString();

    // First queue report -> full "queues"
    const qBody1 = {
      intervals: [],
      machine_id: "machine-a",
      records: [],
      sent_at: t2,
      snapshots: [
        {
          adapter: "goccha-places",
          jobs: [],
          lanes: [{ id: "long", reserved_slots: 0, running: 0, total_slots: 14, waiting: 0 }],
          observed_at: t1,
          source_id: "goccha-places",
          status: "ok",
          truncated: false,
        },
      ],
    };
    await doInstance.fetch(
      new Request("https://board.internal/internal/queues", {
        body: JSON.stringify(qBody1),
        method: "POST",
      }),
    );
    assert.equal(pushed.length, 1);
    assert.equal(pushed[0]?.type, "queues");

    // Second queue report changing only observed_at -> compact "observed"
    const qBody2 = {
      ...qBody1,
      sent_at: t2,
      snapshots: [{ ...qBody1.snapshots[0], observed_at: t2 }],
    };
    await doInstance.fetch(
      new Request("https://board.internal/internal/queues", {
        body: JSON.stringify(qBody2),
        method: "POST",
      }),
    );
    assert.equal(pushed.length, 2);
    assert.equal(pushed[1]?.type, "observed");
    assert.deepEqual(pushed[1]?.t3, []);
    const obsQ = pushed[1]?.queues as Array<Record<string, unknown>>;
    assert.equal(obsQ.length, 1);
    assert.deepEqual(Object.keys(obsQ[0] ?? {}).sort(), ["machine_id", "observed_at", "source_id"]);
    assert.equal("jobs" in (pushed[1] ?? {}), false);

    // First T3 report -> full "t3"
    const t3Body1 = {
      machine_id: "machine-a",
      sent_at: t2,
      source: {
        observed_at: t1,
        projects: [{ name: "alpha", project_id: "p-1" }],
        status: "ok",
      },
      threads: [
        {
          project_id: "p-1",
          provider: "claude-agent",
          state: "idle",
          thread_id: "th-1",
          title: "Alpha",
          updated_at: t1,
        },
      ],
    };
    await doInstance.fetch(
      new Request("https://board.internal/internal/t3", {
        body: JSON.stringify(t3Body1),
        method: "POST",
      }),
    );
    assert.equal(pushed.length, 3);
    assert.equal(pushed[2]?.type, "t3");

    // Second T3 report changing only observed_at -> compact "observed"
    const t3Body2 = {
      ...t3Body1,
      sent_at: t2,
      source: { ...t3Body1.source, observed_at: t2 },
    };
    await doInstance.fetch(
      new Request("https://board.internal/internal/t3", {
        body: JSON.stringify(t3Body2),
        method: "POST",
      }),
    );
    assert.equal(pushed.length, 4);
    assert.equal(pushed[3]?.type, "observed");
    assert.deepEqual(pushed[3]?.queues, []);
    const obsT3 = pushed[3]?.t3 as Array<Record<string, unknown>>;
    assert.equal(obsT3.length, 1);
    assert.deepEqual(Object.keys(obsT3[0] ?? {}).sort(), ["machine_id", "observed_at"]);
    assert.equal("threads" in (pushed[3] ?? {}), false);

    // board_seq stayed 0 throughout
    const metricsRes = await doInstance.fetch(
      new Request("https://board.internal/internal/metrics"),
    );
    const metrics = ((await metricsRes.json()) as { metrics: { sequence: number } }).metrics;
    assert.equal(metrics.sequence, 0);
  } finally {
    sqlite.close();
  }
});

test("a session silent for a day on its machine can continue on another", () => {
  const service = new BoardService(new MemoryBoardBackend());
  const start = Date.parse(at(0));
  const later = (hours: number) => new Date(start + hours * 3_600_000).toISOString();
  const prompt = (id: string, when: string) =>
    envelope(id, "UserPromptSubmit", { occurred_at: when, prompt: id });

  service.ingest("machine-a", [prompt("a-1", later(0))], later(0), later(0));
  assert.equal(
    service.ingest("machine-b", [prompt("b-1", later(23))], later(23), later(23)).dropped,
    1,
  );
  assert.equal(
    service.ingest("machine-b", [prompt("b-2", later(25))], later(25), later(25)).accepted,
    1,
  );
  assert.equal(service.getSession("sess-1")?.machine_id, "machine-b");
  assert.equal(service.getSession("sess-1")?.title, "b-2");
});

// Finding 4: foreign-machine active session drop, takeover on ended/failed, offerCommands session_moved
test("active session owned by machine A drops machine B events, allows takeover after end, and fails moved messages", () => {
  const backend = new MemoryBoardBackend();
  const service = new BoardService(backend);

  service.ingest(
    "machine-a",
    [envelope("a-1", "UserPromptSubmit", { occurred_at: at(0), prompt: "Owner A" })],
    at(0),
    at(0),
  );
  const queued = service.createMessage("sess-1", "message for A", at(1));

  // While active on machine-a, machine-b reporting the same session_id is dropped and counted
  const dropRes = service.ingest(
    "machine-b",
    [envelope("b-1", "UserPromptSubmit", { occurred_at: at(10), prompt: "Hijack secret" })],
    at(10),
    at(10),
  );
  assert.equal(dropRes.accepted, 0);
  assert.equal(dropRes.dropped, 1);
  assert.equal(dropRes.changed.length, 0);
  assert.equal(backend.metrics.droppedForeignMachine, 1);
  assert.equal(service.getSession("sess-1")?.machine_id, "machine-a");
  assert.equal(service.getSession("sess-1")?.title, "Owner A");
  assert.equal(service.recentEvents("sess-1", 10).length, 1);

  // Machine A ends the session -> machine B may now take it over cleanly
  service.ingest(
    "machine-a",
    [envelope("a-2", "SessionEnd", { occurred_at: at(20) })],
    at(20),
    at(20),
  );
  assert.equal(service.getSession("sess-1")?.lifecycle, "ended");

  const takeover = service.ingest(
    "machine-b",
    [
      envelope("b-2", "UserPromptSubmit", {
        cwd: "/workspace/b",
        occurred_at: at(30),
        prompt: "Owner B",
      }),
    ],
    at(30),
    at(30),
  );
  assert.equal(takeover.accepted, 1);
  assert.equal(service.getSession("sess-1")?.machine_id, "machine-b");
  assert.equal(service.getSession("sess-1")?.lifecycle, "active");
  assert.equal(service.getSession("sess-1")?.cwd, "/workspace/b");

  // Pending message originally queued for machine-a fails with session_moved when machine-a polls
  const offeredToA = service.offerCommands("machine-a", at(31));
  assert.deepEqual(offeredToA, []);
  const msg = backend.getMessage(queued.message_id);
  assert.equal(msg?.status, "failed");
  assert.equal(msg?.reason, "session_moved");
});

// Finding 5: expired events must never become "now" or touch live state/runs/events; queue & T3 callers preserve old times
test("expired session events are acknowledged without changing state, runs, or events, and queue/T3 never rewrite old times to now", () => {
  const nowIso = "2026-06-15T12:00:00.000Z";
  const oldEventIso = "2026-06-01T12:00:00.000Z"; // 14 days old (> 7d event retention)
  const veryOldIso = "2026-04-01T12:00:00.000Z"; // 75 days old (> 30d queue/session retention)

  assert.equal(alignEventTime(oldEventIso, nowIso, nowIso), null);

  const backend = new MemoryBoardBackend();
  const service = new BoardService(backend);
  const res = service.ingest(
    "machine-a",
    [
      envelope("exp-1", "UserPromptSubmit", {
        occurred_at: oldEventIso,
        prompt: "Ancient work",
        session_id: "ancient-sess",
      }),
      envelope("exp-2", "Stop", {
        occurred_at: oldEventIso,
        session_id: "ancient-sess",
      }),
    ],
    nowIso,
    nowIso,
  );
  assert.equal(res.accepted, 0);
  assert.equal(res.dropped, 2);
  assert.equal(res.changed.length, 0);
  assert.equal(backend.metrics.droppedExpired, 2);
  assert.equal(service.getSession("ancient-sess"), null);
  assert.equal(service.recentEvents("ancient-sess", 10).length, 0);
  assert.equal(service.listRuns({ limit: 10 }).runs.length, 0);

  // Queue wire: expired snapshot/record/interval are dropped (never become "now"),
  // while a legitimately old live job in a fresh snapshot keeps its real enqueued_at
  const queueParsed = parseQueueIngestBody(
    {
      intervals: [
        {
          from: veryOldIso,
          source_id: "goccha-places",
          to: "2026-04-01T12:05:00.000Z",
        },
      ],
      records: [
        {
          ended_at: "2026-04-01T12:10:00.000Z",
          enqueued_at: veryOldIso,
          enqueued_basis: "file_time",
          job_id: "ancient-rec",
          kind: "test",
          label: "cargo test",
          lane: "long",
          outcome: "started",
          priority: false,
          slots: 5,
          source_id: "goccha-places",
          started_at: "2026-04-01T12:05:00.000Z",
          worktree: null,
        },
      ],
      sent_at: nowIso,
      snapshots: [
        {
          adapter: "goccha-places",
          jobs: [],
          lanes: [],
          observed_at: veryOldIso,
          source_id: "expired-src",
          status: "ok",
          truncated: false,
        },
        {
          adapter: "goccha-places",
          jobs: [
            {
              enqueued_at: oldEventIso,
              enqueued_basis: "file_time",
              job_id: "long-running-live-job",
              kind: "build",
              label: "cargo build",
              lane: "long",
              priority: false,
              slots: 5,
              started_at: oldEventIso,
              worktree: "wt-long",
            },
          ],
          lanes: [{ id: "long", reserved_slots: 5, running: 1, total_slots: 14, waiting: 0 }],
          observed_at: nowIso,
          source_id: "goccha-places",
          status: "ok",
          truncated: false,
        },
      ],
    },
    "machine-a",
    nowIso,
  );
  assert.equal(queueParsed.intervals.length, 0);
  assert.equal(queueParsed.records.length, 0);
  assert.equal(queueParsed.snapshots.length, 1);
  assert.equal(queueParsed.snapshots[0]?.source_id, "goccha-places");
  assert.equal(queueParsed.snapshots[0]?.jobs[0]?.enqueued_at, oldEventIso);

  // T3 wire: old idle thread in a fresh report keeps its real updated_at (never rewritten to now),
  // and an expired T3 source report is flagged expired with its real old observed_at
  const freshT3 = parseT3IngestBody(
    {
      sent_at: nowIso,
      source: { observed_at: nowIso, projects: [{ name: "p", project_id: "p-1" }], status: "ok" },
      threads: [
        {
          project_id: "p-1",
          provider: "claude-agent",
          state: "idle",
          thread_id: "th-old-idle",
          title: "Old thread",
          updated_at: veryOldIso,
        },
      ],
    },
    "machine-a",
    nowIso,
  );
  assert.equal(freshT3.expired, false);
  assert.equal(freshT3.threads[0]?.updated_at, veryOldIso);

  const expiredT3 = parseT3IngestBody(
    {
      sent_at: nowIso,
      source: { observed_at: veryOldIso, projects: [], status: "ok" },
      threads: [],
    },
    "machine-a",
    nowIso,
  );
  assert.equal(expiredT3.expired, true);
  assert.equal(expiredT3.source.observed_at, veryOldIso);
});

// Finding 9: queue_jobs keyed by (machine_id, source_id, job_id)
test("same job_id from two machines or two sources stays distinct on Memory and SQL backends", () => {
  const sqlite = createSqliteStorage();
  try {
    const backends = [new MemoryBoardBackend(), new SqlBoardBackend(sqlite)];
    for (const backend of backends) {
      const svc = new BoardService(backend);
      const mkPayload = (machineId: string, sourceId: string, label: string, waitMs: number) =>
        parseQueueIngestBody(
          {
            intervals: [],
            records: [
              {
                ended_at: at(waitMs + 1000),
                enqueued_at: at(0),
                enqueued_basis: "file_time",
                job_id: "shared-job-id",
                kind: "test",
                label,
                lane: "long",
                outcome: "started",
                priority: false,
                slots: 5,
                source_id: sourceId,
                started_at: at(waitMs),
                worktree: "wt",
              },
            ],
            sent_at: at(waitMs + 2000),
            snapshots: [],
          },
          machineId,
          at(waitMs + 2000),
        );

      svc.ingestQueues("machine-a", mkPayload("machine-a", "src-1", "cargo test", 2_000));
      svc.ingestQueues("machine-b", mkPayload("machine-b", "src-1", "cargo build", 4_000));
      svc.ingestQueues("machine-a", mkPayload("machine-a", "src-2", "cargo check", 6_000));

      const jobs = svc.listQueueJobs({ limit: 10 });
      assert.equal(jobs.length, 3);
      const stats = svc.queueStats(24, at(10_000));
      assert.equal(stats.lanes.length, 3);
      assert.equal(
        stats.lanes.find((l) => l.machine_id === "machine-a" && l.source_id === "src-1")
          ?.avg_wait_ms,
        2_000,
      );
      assert.equal(
        stats.lanes.find((l) => l.machine_id === "machine-b" && l.source_id === "src-1")
          ?.avg_wait_ms,
        4_000,
      );
      assert.equal(
        stats.lanes.find((l) => l.machine_id === "machine-a" && l.source_id === "src-2")
          ?.avg_wait_ms,
        6_000,
      );
    }
  } finally {
    sqlite.close();
  }
});

// Item E: queue stats use exact SQL aggregates over 30-day / 50,000-cap queue_jobs, no double-count, truncated_before, brief cache
test("queue stats compute exact-window SQL aggregates without double counting, cap at 50,000 with truncated_before, and cache large queries briefly", () => {
  const sqlite = createSqliteStorage();
  try {
    const sqlBackend = new SqlBoardBackend(sqlite);
    const baseMs = Date.parse("2026-06-01T10:00:00.000Z");

    // 1. Exact window boundary (no 1-hour rounding): job 24h01m ago excluded from 24h, job 23h59m ago included
    const nowIso = "2026-06-02T10:30:00.000Z";
    const outside24h = "2026-06-01T10:29:00.000Z"; // 24h01m before nowIso
    const inside24h = "2026-06-01T10:31:00.000Z"; // 23h59m before nowIso
    sqlBackend.putQueueData(
      "machine-a",
      parseQueueIngestBody(
        {
          intervals: [],
          records: [
            {
              ended_at: null,
              enqueued_at: new Date(Date.parse(outside24h) - 5_000).toISOString(),
              enqueued_basis: "file_time",
              job_id: "boundary-outside",
              kind: "test",
              label: "cargo test",
              lane: "short",
              outcome: "started",
              priority: false,
              slots: 1,
              source_id: "goccha-places",
              started_at: outside24h,
              worktree: null,
            },
            {
              ended_at: null,
              enqueued_at: new Date(Date.parse(inside24h) - 3_000).toISOString(),
              enqueued_basis: "file_time",
              job_id: "boundary-inside",
              kind: "test",
              label: "cargo test",
              lane: "short",
              outcome: "started",
              priority: false,
              slots: 1,
              source_id: "goccha-places",
              started_at: inside24h,
              worktree: null,
            },
          ],
          sent_at: nowIso,
          snapshots: [],
        },
        "machine-a",
        nowIso,
      ),
    );
    const stats24 = sqlBackend.queueStats(24, nowIso);
    const shortLane24 = stats24.lanes.find((l) => l.lane === "short");
    assert.equal(shortLane24?.samples, 1);
    assert.equal(shortLane24?.avg_wait_ms, 3_000);
    assert.equal(stats24.truncated_before, undefined);

    // 2. Re-sending and finishing the same job never double-counts
    for (const endedAt of [null, "2026-06-01T10:35:00.000Z"]) {
      sqlBackend.putQueueData(
        "machine-a",
        parseQueueIngestBody(
          {
            intervals: [],
            records: [
              {
                ended_at: endedAt,
                enqueued_at: new Date(Date.parse(inside24h) - 3_000).toISOString(),
                enqueued_basis: "file_time",
                job_id: "boundary-inside",
                kind: "test",
                label: "cargo test",
                lane: "short",
                outcome: "started",
                priority: false,
                slots: 1,
                source_id: "goccha-places",
                started_at: inside24h,
                worktree: null,
              },
            ],
            sent_at: nowIso,
            snapshots: [],
          },
          "machine-a",
          nowIso,
        ),
      );
    }
    assert.equal(
      sqlBackend.queueStats(24, nowIso).lanes.find((l) => l.lane === "short")?.samples,
      1,
    );

    // 3. Seed 50,000 rows and push 10 more -> hard cap evicts oldest 10, sets truncated_before only for affected windows
    sqlite.exec("DELETE FROM queue_jobs");
    const cap = PERF.queueJobsGlobalCap;
    assert.equal(cap, 50_000);
    sqlite.db.exec("BEGIN");
    const insertStmt = sqlite.db.prepare(
      "INSERT INTO queue_jobs (machine_id, source_id, job_id, lane, outcome, enqueued_at, started_at, ended_at, sort_at, wait_ms, row_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    // Spread 50,000 rows over 20 days (every 34 seconds)
    const spanStepMs = 34_000;
    for (let i = 0; i < cap; i += 1) {
      const sortMs = baseMs + i * spanStepMs;
      const isLeft = i < 5;
      const waitMs = isLeft ? null : i < 20 ? 10_000 : 2_000;
      const enqIso = new Date(sortMs - (waitMs ?? 0)).toISOString();
      const startIso = isLeft ? null : new Date(sortMs).toISOString();
      const sortIso = startIso ?? enqIso;
      insertStmt.run(
        "machine-a",
        "goccha-places",
        `seed-${String(i).padStart(5, "0")}`,
        "long",
        isLeft ? "left" : "started",
        enqIso,
        startIso,
        null,
        sortIso,
        waitMs,
        "{}",
      );
    }
    sqlite.db.exec("COMMIT");

    const latestMs = baseMs + cap * spanStepMs + 60_000;
    const latestIso = new Date(latestMs).toISOString();
    const extraRecords = Array.from({ length: 10 }, (_, j) => ({
      ended_at: null,
      enqueued_at: new Date(latestMs - 2_000 + j * 10).toISOString(),
      enqueued_basis: "file_time" as const,
      job_id: `extra-${j}`,
      kind: "test" as const,
      label: "cargo test",
      lane: "long",
      outcome: "started" as const,
      priority: false,
      slots: 5,
      source_id: "goccha-places",
      started_at: new Date(latestMs + j * 10).toISOString(),
      worktree: null,
    }));
    sqlBackend.putQueueData(
      "machine-a",
      parseQueueIngestBody(
        { intervals: [], records: extraRecords, sent_at: latestIso, snapshots: [] },
        "machine-a",
        latestIso,
      ),
    );

    const rowCount =
      sqlite.exec<{ c: number }>("SELECT COUNT(*) AS c FROM queue_jobs").toArray()[0]?.c ?? 0;
    assert.equal(rowCount, cap);

    // 30-day window includes the evicted timestamp -> truncated_before is set!
    const stats30d = sqlBackend.queueStats(720, latestIso);
    assert.ok(stats30d.truncated_before !== undefined);
    assert.equal(stats30d.truncated_before, new Date(baseMs + 9 * spanStepMs).toISOString());
    assert.equal(stats30d.lanes[0]?.samples, cap);
    assert.equal(stats30d.lanes[0]?.left, 0); // all 5 left jobs were in the evicted oldest 10

    // 24-hour window is AFTER the evicted rows -> truncated_before is omitted!
    const stats24hAfter = sqlBackend.queueStats(24, latestIso);
    assert.equal(stats24hAfter.truncated_before, undefined);

    // Caching: repeating the large 30-day query within TTL reads 0 extra SQL rows
    const readsBeforeCacheHit = sqlBackend.metrics.sqlRowsRead;
    const stats30dCached = sqlBackend.queueStats(720, latestIso);
    assert.equal(sqlBackend.metrics.sqlRowsRead, readsBeforeCacheHit);
    assert.equal(stats30dCached.lanes[0]?.samples, cap);

    // Re-sending an existing job updates in place (invalidates cache) and keeps exact sample count
    const firstExtra = extraRecords[0];
    assert.ok(firstExtra);
    sqlBackend.putQueueData(
      "machine-a",
      parseQueueIngestBody(
        {
          intervals: [],
          records: [{ ...firstExtra, ended_at: latestIso }],
          sent_at: latestIso,
          snapshots: [],
        },
        "machine-a",
        latestIso,
      ),
    );
    assert.equal(sqlBackend.queueStats(720, latestIso).lanes[0]?.samples, cap);

    // Prune after 30 days clears expired jobs and stale truncated_before
    const svc = new BoardService(sqlBackend);
    svc.prune(new Date(latestMs + 35 * 24 * 60 * 60 * 1000), 7, 30);
    assert.equal(
      sqlite.exec<{ c: number }>("SELECT COUNT(*) AS c FROM queue_jobs").toArray()[0]?.c ?? 0,
      0,
    );
    assert.equal(
      sqlBackend.queueStats(720, new Date(latestMs + 35 * 24 * 60 * 60 * 1000).toISOString())
        .truncated_before,
      undefined,
    );
  } finally {
    sqlite.close();
  }
});

// Item F: SQLite triggers maintain meta counts and session_stats even across old Worker writes and middle-row deletes
test("SqlBoardBackend SQLite triggers maintain counts and session_stats across old Worker writes and middle-row deletes", () => {
  const sqlite = createSqliteStorage();
  try {
    const backend1 = new SqlBoardBackend(sqlite);
    const svc1 = new BoardService(backend1);
    for (let i = 0; i < 10; i += 1) {
      svc1.ingest(
        "machine-a",
        [
          envelope(`e-${i}-1`, "UserPromptSubmit", {
            occurred_at: at(i * 1000),
            prompt: `P${i}`,
            session_id: `s-${i}`,
          }),
          envelope(`e-${i}-2`, "Stop", {
            occurred_at: at(i * 1000 + 500),
            session_id: `s-${i}`,
          }),
        ],
        at(i * 1000 + 500),
        at(i * 1000 + 500),
      );
    }
    assert.equal(backend1.countSessions(), 10);
    assert.equal(backend1.countEvents(), 20);
    assert.equal(backend1.countRuns(), 10);

    // Normal wake reads O(1) (only counter_triggers_v1 check) — no last_insert_rowid false rebuild!
    sqlite.resetCounters();
    const backendWake = new SqlBoardBackend(sqlite);
    assert.ok(
      sqlite.rowsReturned < 10,
      `normal wake should be O(1), read ${sqlite.rowsReturned} rows`,
    );
    assert.equal(backendWake.countSessions(), 10);
    assert.equal(backendWake.countEvents(), 20);
    assert.equal(backendWake.countRuns(), 10);

    // Simulate rollback to commit 5eb92c6: inserts sessions/events AND deletes a middle row whose boundaries don't change!
    sqlite.exec(
      "INSERT INTO sessions (session_id, machine_id, lifecycle, last_event_at, board_seq, row_json) VALUES (?, ?, ?, ?, ?, ?)",
      "old-worker-sess",
      "machine-a",
      "active",
      at(99_000),
      99,
      JSON.stringify({
        activity: "running",
        attention: "none",
        attention_evidence: null,
        board_seq: 99,
        cli: "claude-code",
        cwd: "/old",
        dropped_tool_events: 0,
        last_event_at: at(99_000),
        last_message: "",
        last_prompt: "from 5eb92c6",
        last_tool: null,
        lifecycle: "active",
        machine_id: "machine-a",
        session_id: "old-worker-sess",
        subagent_count: 0,
        subagents: [],
        title: "from 5eb92c6",
        tool_pulses: 0,
      }),
    );
    sqlite.exec(
      "INSERT INTO events (event_id, session_id, board_seq, received_at, machine_id, envelope_json) VALUES (?, ?, ?, ?, ?, ?)",
      "old-worker-ev-1",
      "s-0",
      99,
      at(99_000),
      "machine-a",
      JSON.stringify(envelope("old-worker-ev-1", "PreToolUse", { session_id: "s-0" })),
    );
    // Out-of-order middle event deleted by old Worker prune without touching min or max internal_id
    sqlite.exec(
      "INSERT INTO events (event_id, session_id, board_seq, received_at, machine_id, envelope_json) VALUES (?, ?, ?, ?, ?, ?)",
      "old-worker-ev-mid",
      "s-0",
      100,
      at(1_000),
      "machine-a",
      JSON.stringify(envelope("old-worker-ev-mid", "PreToolUse", { session_id: "s-0" })),
    );
    sqlite.exec(
      "INSERT INTO events (event_id, session_id, board_seq, received_at, machine_id, envelope_json) VALUES (?, ?, ?, ?, ?, ?)",
      "old-worker-ev-2",
      "old-worker-sess",
      101,
      at(100_000),
      "machine-a",
      JSON.stringify(
        envelope("old-worker-ev-2", "SessionStart", { session_id: "old-worker-sess" }),
      ),
    );
    sqlite.exec("DELETE FROM events WHERE event_id = 'old-worker-ev-mid'");

    // Triggers kept meta counts and session_stats exact immediately (and wake is still O(1)!)
    sqlite.resetCounters();
    const backendAfterRollback = new SqlBoardBackend(sqlite);
    assert.ok(
      sqlite.rowsReturned < 10,
      `post-rollback wake stays O(1) with triggers, read ${sqlite.rowsReturned} rows`,
    );
    assert.equal(backendAfterRollback.countSessions(), 11);
    assert.equal(backendAfterRollback.countEvents(), 22);
    assert.equal(backendAfterRollback.countRuns(), 10);
    const s0Stats = sqlite
      .exec<{ event_count: number; run_count: number }>(
        "SELECT event_count, run_count FROM session_stats WHERE session_id = 's-0'",
      )
      .toArray()[0];
    assert.deepEqual({ ...s0Stats }, { event_count: 3, run_count: 1 });
    const oldSessStats = sqlite
      .exec<{ event_count: number; run_count: number }>(
        "SELECT event_count, run_count FROM session_stats WHERE session_id = 'old-worker-sess'",
      )
      .toArray()[0];
    assert.deepEqual({ ...oldSessStats }, { event_count: 1, run_count: 0 });
  } finally {
    sqlite.close();
  }
});

// Finding 14: putT3Data unchanged updates only observed_at (0 thread writes); changed writes only differing rows
test("putT3Data updates only observed_at when unchanged and diffs thread rows when changed", () => {
  const sqlite = createSqliteStorage();
  try {
    const backend = new SqlBoardBackend(sqlite);
    const mkThread = (id: string, state: "idle" | "running", updatedAt: string) => ({
      cwd: "/workspace/a",
      link: `https://app.t3.codes/threads/${id}`,
      machine_id: "machine-a",
      model: "claude-opus-4",
      parent_thread_id: null,
      project_id: "p-1",
      provider: "claude-agent",
      repo: null,
      running_since: state === "running" ? updatedAt : null,
      settled: false,
      state,
      thread_id: id,
      title: `Thread ${id}`,
      updated_at: updatedAt,
      waiting_since: null,
    });
    const threads = Array.from({ length: 20 }, (_, i) => mkThread(`th-${i}`, "idle", at(0)));
    const src1 = {
      machine_id: "machine-a",
      observed_at: at(0),
      projects: [{ name: "a", project_id: "p-1" }],
      status: "ok" as const,
    };

    const r1 = backend.putT3Data("machine-a", src1, threads);
    assert.equal(r1.changed, true);

    // Unchanged list with newer observed_at -> ONLY 1 write (t3_sources), 0 t3_threads writes!
    const writesBeforeUnchanged = backend.metrics.sqlRowsWritten;
    const r2 = backend.putT3Data("machine-a", { ...src1, observed_at: at(60_000) }, threads);
    assert.equal(r2.changed, false);
    assert.deepEqual(r2.observed, { machine_id: "machine-a", observed_at: at(60_000) });
    assert.equal(backend.metrics.sqlRowsWritten - writesBeforeUnchanged, 1);

    // Change 1 thread and remove 1 thread out of 20 -> only 3 writes (source + 1 upsert + 1 delete), NOT 40!
    const modified = threads
      .slice(0, 19)
      .map((t) => (t.thread_id === "th-0" ? mkThread("th-0", "running", at(120_000)) : t));
    const writesBeforeDiff = backend.metrics.sqlRowsWritten;
    const r3 = backend.putT3Data("machine-a", { ...src1, observed_at: at(120_000) }, modified);
    assert.equal(r3.changed, true);
    assert.equal(backend.metrics.sqlRowsWritten - writesBeforeDiff, 3);
    assert.equal(backend.listT3().threads.length, 19);
    assert.equal(backend.listT3().threads.find((t) => t.thread_id === "th-0")?.state, "running");
  } finally {
    sqlite.close();
  }
});

// Item A: Rolling back to real 5eb92c6 store.ts must never resend delivered or running T3-routed session messages
const OLD_WORKER = "5eb92c6";
// A shallow clone lacks the old commit. CI fetches the whole history, so the test runs there.
const oldWorkerMissing =
  spawnSync("git", ["cat-file", "-e", `${OLD_WORKER}^{commit}`]).status !== 0;
interface OldService {
  offerCommands(machineId: string, nowIso?: string): unknown[];
  reportResult(machineId: string, messageId: string, result: unknown, nowIso?: string): unknown;
}
// The store of the earlier release with its own shared imports, on the database of the new one.
async function oldWorkerOn(tempRoot: string, sqlite: unknown): Promise<OldService> {
  mkdirSync(join(tempRoot, "src", "worker"), { recursive: true });
  mkdirSync(join(tempRoot, "src", "shared"), { recursive: true });
  for (const rel of [
    "src/worker/store.ts",
    "src/shared/dialogue.ts",
    "src/shared/envelope.ts",
    "src/shared/ids.ts",
    "src/shared/limits.ts",
    "src/shared/normalizer.ts",
    "src/shared/perf.ts",
  ]) {
    const out = spawnSync("git", ["show", `${OLD_WORKER}:${rel}`], { encoding: "utf8" });
    assert.equal(out.status, 0, `git show ${OLD_WORKER}:${rel} failed: ${out.stderr}`);
    writeFileSync(join(tempRoot, rel), out.stdout);
  }
  const old = (await import(pathToFileURL(join(tempRoot, "src", "worker", "store.ts")).href)) as {
    BoardService: new (backend: unknown) => OldService;
    SqlBoardBackend: new (sql: unknown) => unknown;
  };
  return new old.BoardService(new old.SqlBoardBackend(sqlite));
}

for (const lost of ["old sender", "old Worker"] as const) {
  test(
    `a T3 instruction whose reports were lost is sent once (${lost})`,
    { skip: lost === "old Worker" && oldWorkerMissing },
    async () => {
      const home = mkdtempSync(join(tmpdir(), "agent-board-chain-"));
      const sqlite = createSqliteStorage();
      try {
        writeFileSync(join(home, "token"), "test-token");
        let service: Pick<OldService, "reportResult"> = new BoardService(
          new SqlBoardBackend(sqlite),
        );
        const board = service as BoardService;
        board.heartbeat("machine-a", "0.2.0", 0, at(0), ["t3"]);
        const report = threadReport("th-c");
        board.ingestT3("machine-a", report.source, report.threads, report.rawTimesByThread);
        const message = board.createT3Message("machine-a", "th-c", "go on", at(1));

        let sends = 0;
        let working = true;
        let connected = false;
        let clock = at(2);
        const manager = () =>
          new T3Manager(
            {
              configPath: join(home, "config.json"),
              dialogueEnabled: true,
              endpoint: "https://board.invalid",
              githubEnabled: false,
              home,
              machineId: "machine-a",
              queues: [],
              spoolDir: join(home, "spool"),
              statePath: join(home, "state.json"),
              t3Bin: "fake-t3",
              t3Enabled: true,
              t3Projects: [],
              tokenPath: join(home, "token"),
            },
            {
              fetchFn: async () => new Response("{}"),
              // As the daemon does: a refusal by the Worker is final, a lost connection is not.
              reportResult: async (id, result) => {
                if (!connected) return false;
                try {
                  service.reportResult("machine-a", id, result, clock);
                } catch {
                  // 409
                }
                return true;
              },
              runner: async (_bin, args) => {
                if (args[1] === "send") sends += 1;
                const run =
                  sends === 0
                    ? { activeRunId: null, latestRunId: "r-0" }
                    : { activeRunId: working ? "r-1" : null, latestRunId: "r-1" };
                const answer =
                  args[1] === "send"
                    ? { delivery: "started", runId: "r-1", threadId: "th-c" }
                    : {
                        messages:
                          sends === 0
                            ? []
                            : [{ role: "assistant", runId: "r-1", text: "Finished" }],
                        thread: {
                          ...run,
                          projectId: "p-1",
                          status: sends === 0 ? "completed" : working ? "running" : "completed",
                          threadId: "th-c",
                        },
                      };
                return { code: 0, stderr: "", stdout: JSON.stringify(answer), timedOut: false };
              },
            },
          );
        const run = async (commands: ReturnType<BoardService["offerCommands"]>) => {
          for (const command of commands) {
            assert.equal(command.kind, "t3_send");
            if (command.kind === "t3_send") await manager().executeCommand(command);
          }
        };

        await run(board.offerCommands("machine-a", at(2)));
        assert.equal(sends, 1);

        // The Worker takes the silent instruction back.
        clock = at(3_600_000);
        if (lost === "old sender") board.heartbeat("machine-a", "0.1.0", 0, clock);
        else {
          const old = await oldWorkerOn(join(home, "old"), sqlite);
          assert.deepEqual(old.offerCommands("machine-a", clock), []);
          service = old;
        }
        assert.equal(new SqlBoardBackend(sqlite).getMessage(message.message_id)?.status, "queued");

        // The run ends and its result reaches whichever Worker is there.
        working = false;
        connected = true;
        await manager().pollOnce();

        // The new version is back on both sides.
        const forward = new BoardService(new SqlBoardBackend(sqlite));
        service = forward;
        clock = at(3_700_000);
        await run(forward.heartbeat("machine-a", "0.2.0", 0, clock, ["t3"]).commands);
        await manager().pollOnce();
        assert.equal(sends, 1);
        assert.deepEqual(
          forward.listThread(message.thread_id, 10).map((each) => [each.body, each.status]),
          [
            ["go on", "answered"],
            ["Finished", "answered"],
          ],
        );
      } finally {
        sqlite.close();
        rmSync(home, { force: true, recursive: true });
      }
    },
  );
}

test("waits an earlier Worker changed do not come back", () => {
  const waiter = {
    agent_id: "a",
    at: at(0),
    event_name: "PermissionRequest",
    kind: "needs_approval" as const,
    tool_name: "Bash",
  };
  const stored = {
    activity: "running" as const,
    attention: "needs_approval" as const,
    attention_evidence: { agent_id: "a", at: at(0), event_name: "PermissionRequest" },
    last_event_at: at(0),
    lifecycle: "active" as const,
    run_synced_at: at(0),
    waiters: [waiter, { ...waiter, agent_id: "b" }],
  };
  assert.equal(hydrateSessionRow(stored).waiters?.length, 2);
  // It cleared the wait and left the field it does not know.
  const cleared = { ...stored, attention: "none" as const, attention_evidence: null };
  assert.deepEqual(hydrateSessionRow({ ...cleared, last_event_at: at(9) }).waiters, []);
  // It raised a wait of its own.
  const raised = {
    ...stored,
    attention_evidence: { at: at(9), event_name: "PermissionRequest" },
    last_event_at: at(9),
  };
  assert.deepEqual(
    hydrateSessionRow(raised).waiters?.map((each) => [each.agent_id, each.at]),
    [[null, at(9)]],
  );
});

// Item B: delayed event from another machine cannot take over ended/failed session,
test("a delayed event of another machine cannot take over an ended session", () => {
  const service = new BoardService(new MemoryBoardBackend());

  // A starts at t=10s, ends at t=20s
  service.ingest(
    "machine-a",
    [
      envelope("own-a1", "UserPromptSubmit", {
        occurred_at: at(10_000),
        prompt: "Owner A",
        session_id: "sess-own",
        t3_thread_id: "th-1",
      }),
      envelope("own-a2", "SessionEnd", { occurred_at: at(20_000), session_id: "sess-own" }),
    ],
    at(20_000),
    at(20_000),
  );
  assert.equal(service.getSession("sess-own")?.lifecycle, "ended");

  // Delayed event from B with occurred_at=5s arriving at 30s -> dropped!
  const delayedB = service.ingest(
    "machine-b",
    [
      envelope("own-b1", "UserPromptSubmit", {
        occurred_at: at(5_000),
        prompt: "Stale B",
        session_id: "sess-own",
      }),
    ],
    at(30_000),
    at(30_000),
  );
  assert.equal(delayedB.dropped, 1);
  assert.equal(delayedB.accepted, 0);
  assert.equal(service.getSession("sess-own")?.machine_id, "machine-a");
  assert.equal(service.getSession("sess-own")?.lifecycle, "ended");

  // Equal timestamp (20s) from B -> also dropped (must be strictly later)
  const equalB = service.ingest(
    "machine-b",
    [
      envelope("own-b-eq", "UserPromptSubmit", {
        occurred_at: at(20_000),
        prompt: "Equal B",
        session_id: "sess-own",
      }),
    ],
    at(31_000),
    at(31_000),
  );
  assert.equal(equalB.dropped, 1);

  // Subsequent event from A at 40s is accepted
  const resumeA = service.ingest(
    "machine-a",
    [
      envelope("own-a3", "UserPromptSubmit", {
        occurred_at: at(40_000),
        prompt: "A resumes",
        session_id: "sess-own",
        t3_thread_id: "th-1",
      }),
    ],
    at(40_000),
    at(40_000),
  );
  assert.equal(resumeA.accepted, 1);
  assert.equal(service.getSession("sess-own")?.machine_id, "machine-a");
});

// Item C: heartbeat applies features before offering commands, omitted features clears old ones, online feature change broadcasts
test("heartbeat applies features before offering commands, clears on old sender, and broadcasts online feature changes", async () => {
  const sqlite = createSqliteStorage();
  try {
    const pushed: Array<Record<string, unknown>> = [];
    const fakeSocket = {
      close() {
        return;
      },
      send(data: string) {
        pushed.push(JSON.parse(data) as Record<string, unknown>);
      },
    } as unknown as WebSocket;
    const doInstance = new BoardDurableObject({
      acceptWebSocket() {
        return;
      },
      getWebSockets() {
        return [fakeSocket];
      },
      storage: { sql: sqlite },
    });

    const nowIso = new Date().toISOString();
    await doInstance.fetch(
      new Request("https://board.internal/internal/ingest", {
        body: JSON.stringify({
          events: [
            envelope("hb-1", "SessionStart", {
              occurred_at: nowIso,
              session_id: "sess-hb",
              t3_thread_id: "th-hb",
            }),
          ],
          machine_id: "machine-a",
          sent_at: nowIso,
        }),
        method: "POST",
      }),
    );

    // 1. Online with features: []
    await doInstance.fetch(
      new Request("https://board.internal/internal/heartbeat", {
        body: JSON.stringify({
          features: [],
          machine_id: "machine-a",
          sender_version: "0.2.0",
          spool_depth: 0,
        }),
        method: "POST",
      }),
    );
    // Queue message, then enable t3 in the VERY NEXT heartbeat -> the new feature counts at once AND the machine is broadcast
    await doInstance.fetch(
      new Request("https://board.internal/internal/sessions/sess-hb/messages", {
        body: JSON.stringify({ body: "enable t3 first" }),
        method: "POST",
      }),
    );
    pushed.length = 0;
    const enableRes = await doInstance.fetch(
      new Request("https://board.internal/internal/heartbeat", {
        body: JSON.stringify({
          features: ["t3"],
          machine_id: "machine-a",
          sender_version: "0.2.0",
          spool_depth: 0,
        }),
        method: "POST",
      }),
    );
    const enableBody = (await enableRes.json()) as {
      commands: Array<{ kind?: string; message_id: string }>;
    };
    // The session runs in a thread, and with T3 on the command line must not touch it.
    assert.equal(enableBody.commands.length, 0);
    assert.ok(
      pushed.some(
        (m) =>
          m.type === "machine" &&
          m.online === true &&
          Array.isArray((m.machine as { features?: string[] }).features) &&
          (m.machine as { features?: string[] }).features?.includes("t3"),
      ),
      "online feature change should broadcast machine",
    );

    // 2. Downgrade to old sender (features omitted): must clear features BEFORE offering and NOT send t3_send
    // Queue a direct T3 message while t3 is enabled
    await doInstance.fetch(
      new Request("https://board.internal/internal/t3", {
        body: JSON.stringify({
          machine_id: "machine-a",
          sent_at: nowIso,
          source: {
            observed_at: nowIso,
            projects: [{ name: "p", project_id: "p-1" }],
            status: "ok",
          },
          threads: [
            {
              project_id: "p-1",
              provider: "codex",
              state: "idle",
              thread_id: "th-hb",
              title: "HB",
              updated_at: nowIso,
            },
          ],
        }),
        method: "POST",
      }),
    );
    await doInstance.fetch(
      new Request("https://board.internal/internal/t3/messages?machine=machine-a&thread=th-hb", {
        body: JSON.stringify({ body: "direct t3" }),
        method: "POST",
      }),
    );
    pushed.length = 0;
    const oldSenderRes = await doInstance.fetch(
      new Request("https://board.internal/internal/heartbeat", {
        body: JSON.stringify({
          machine_id: "machine-a",
          sender_version: "0.1.0",
          spool_depth: 0,
        }),
        method: "POST",
      }),
    );
    const oldSenderBody = (await oldSenderRes.json()) as { commands: unknown[] };
    assert.deepEqual(oldSenderBody.commands, []);
    assert.ok(
      pushed.some(
        (m) =>
          m.type === "machine" &&
          m.online === true &&
          !("features" in (m.machine as Record<string, unknown>)),
      ),
      "downgrading to old sender while online should clear features and broadcast machine",
    );
  } finally {
    sqlite.close();
  }
});

// Item D: unified 256-char T3 id limit everywhere and invalid known t3_thread_id fails with invalid_thread_id (no CLI fallback)
test("T3 ids up to T3_ID_LIMIT (256) work end-to-end and an invalid one never falls back to the CLI", () => {
  assert.equal(T3_ID_LIMIT, 256);
  const longValidId = `thread:delegated-task:${"a".repeat(256 - "thread:delegated-task:".length)}`;
  const tooLongId = `${longValidId}x`;
  assert.equal(longValidId.length, 256);
  assert.equal(isValidT3Id(longValidId), true);
  assert.equal(isValidT3Id(tooLongId), false);

  // Hook payload, envelope parser, and T3 ingest all agree on 256
  const hookEnv = payloadToEnvelope(
    { hook_event_name: "SessionStart", session_id: "s-long" },
    "1.0",
    () => "ev-long",
    "codex",
    { env: { T3CODE_THREAD_ID: longValidId } },
  );
  assert.equal(hookEnv.t3_thread_id, longValidId);
  assert.equal(parseEnvelope(hookEnv).t3_thread_id, longValidId);

  const hookTooLong = payloadToEnvelope(
    { hook_event_name: "SessionStart", session_id: "s-too-long" },
    "1.0",
    () => "ev-too-long",
    "codex",
    { env: { T3CODE_THREAD_ID: tooLongId } },
  );
  assert.equal(hookTooLong.t3_thread_id, undefined);

  const parsedT3 = parseT3IngestBody(
    {
      sent_at: at(0),
      source: { observed_at: at(0), projects: [{ name: "p", project_id: "p-1" }], status: "ok" },
      threads: [
        {
          project_id: "p-1",
          provider: "codex",
          state: "running",
          thread_id: longValidId,
          title: "Delegated",
          updated_at: at(0),
        },
      ],
    },
    "machine-a",
    at(0),
  );
  assert.equal(parsedT3.threads[0]?.thread_id, longValidId);

  // A session in a thread, by a long id or by one nobody can use, never reaches the command line.
  const backend = new MemoryBoardBackend();
  const service = new BoardService(backend);
  service.heartbeat("machine-a", "0.2.0", 0, at(0), ["t3"]);
  service.ingest("machine-a", [hookEnv], at(0), at(0));
  const long = threadReport(longValidId);
  service.ingestT3("machine-a", long.source, long.threads, long.rawTimesByThread);
  const okMsg = service.createT3Message("machine-a", longValidId, "long id", at(1));
  assert.deepEqual(
    service.offerCommands("machine-a", at(2)).map((each) => [each.kind, each.message_id]),
    [["t3_send", okMsg.message_id]],
  );
  service.ingest(
    "machine-a",
    [envelope("ev-bad-t3", "SessionStart", { session_id: "s-bad-t3", t3_thread_id: "-bad-flag" })],
    at(3),
    at(3),
  );
  const badMsg = service.createMessage("s-bad-t3", "do not run cli", at(4));
  assert.deepEqual(service.offerCommands("machine-a", at(5)), []);
  assert.equal(backend.getMessage(badMsg.message_id)?.status, "failed");
  assert.equal(backend.getMessage(badMsg.message_id)?.reason, "in_t3_thread");
});

// Item G: POST with raw sent_at differing by > 24h drops events, queues, and T3 reports and counts in metrics
test("POST with sent_at skewed more than 24 hours is acknowledged and dropped for events, queues, and T3, while <=24h keeps skew alignment", () => {
  const backend = new MemoryBoardBackend();
  const service = new BoardService(backend);
  const nowIso = "2026-06-15T12:00:00.000Z";
  const eightDaysAgo = "2026-06-07T12:00:00.000Z";
  const twoHoursFast = "2026-06-15T14:00:00.000Z";

  // Seed fresh idle T3 thread
  const freshT3 = parseT3IngestBody(
    {
      sent_at: nowIso,
      source: { observed_at: nowIso, projects: [{ name: "p", project_id: "p-1" }], status: "ok" },
      threads: [
        {
          project_id: "p-1",
          provider: "codex",
          state: "idle",
          thread_id: "th-1",
          title: "Fresh idle",
          updated_at: nowIso,
        },
      ],
    },
    "machine-a",
    nowIso,
  );
  service.ingestT3("machine-a", freshT3.source, freshT3.threads, freshT3.rawTimesByThread);

  // 1. Replaying an 8-day-old T3 POST with its old sent_at must NOT resurrect idle -> running
  const staleT3 = parseT3IngestBody(
    {
      sent_at: eightDaysAgo,
      source: {
        observed_at: eightDaysAgo,
        projects: [{ name: "p", project_id: "p-1" }],
        status: "ok",
      },
      threads: [
        {
          project_id: "p-1",
          provider: "codex",
          state: "running",
          thread_id: "th-1",
          title: "Old running",
          updated_at: eightDaysAgo,
        },
      ],
    },
    "machine-a",
    nowIso,
  );
  assert.equal(staleT3.skewed, true);
  const t3Out = service.ingestT3(
    "machine-a",
    staleT3.source,
    staleT3.threads,
    staleT3.rawTimesByThread,
    staleT3.skewed,
  );
  assert.equal(t3Out.changed, false);
  assert.equal(service.listT3().threads[0]?.state, "idle");

  // 2. Replaying an 8-day-old events POST drops all events
  const evOut = service.ingest(
    "machine-a",
    [
      envelope("skew-ev-1", "UserPromptSubmit", {
        occurred_at: eightDaysAgo,
        prompt: "secret replay payload",
        session_id: "skew-sess",
      }),
    ],
    nowIso,
    eightDaysAgo,
  );
  assert.equal(evOut.accepted, 0);
  assert.equal(evOut.dropped, 1);
  assert.equal(service.getSession("skew-sess"), null);

  // 3. Replaying an 8-day-old queues POST drops snapshots, records, and intervals
  const qParsed = parseQueueIngestBody(
    {
      intervals: [
        { from: "2026-06-07T11:55:00.000Z", source_id: "goccha-places", to: eightDaysAgo },
      ],
      records: [
        {
          ended_at: null,
          enqueued_at: eightDaysAgo,
          enqueued_basis: "file_time",
          job_id: "skew-job",
          kind: "test",
          label: "cargo test",
          lane: "long",
          outcome: "started",
          priority: false,
          slots: 5,
          source_id: "goccha-places",
          started_at: eightDaysAgo,
          worktree: null,
        },
      ],
      sent_at: eightDaysAgo,
      snapshots: [
        {
          adapter: "goccha-places",
          jobs: [],
          lanes: [],
          observed_at: eightDaysAgo,
          source_id: "goccha-places",
          status: "ok",
          truncated: false,
        },
      ],
    },
    "machine-a",
    nowIso,
  );
  assert.equal(qParsed.skewed, true);
  service.ingestQueues("machine-a", qParsed);
  assert.equal(service.listQueueSources().length, 0);
  assert.equal(service.listQueueJobs({ limit: 10 }).length, 0);
  assert.equal(backend.metrics.droppedClockSkew, 3);

  // 4. Within 24h (2-hour fast clock) keeps skew alignment
  const alignedOut = service.ingest(
    "machine-a",
    [
      envelope("within-24h", "UserPromptSubmit", {
        occurred_at: "2026-06-15T13:55:00.000Z",
        prompt: "Valid skew",
        session_id: "valid-skew-sess",
      }),
    ],
    nowIso,
    twoHoursFast,
  );
  assert.equal(alignedOut.accepted, 1);
  assert.equal(service.getSession("valid-skew-sess")?.last_event_at, "2026-06-15T11:55:00.000Z");
});

// Items I & J: alarm/prune expire queued/held & time out running without heartbeat, and broadcast every transition using its own thread_id
test("alarm and prune expire/timeout messages without heartbeat and broadcast every transition on its own thread_id", async () => {
  const sqlite = createSqliteStorage();
  try {
    const pushed: Array<Record<string, unknown>> = [];
    const alarms: number[] = [];
    const fakeSocket = {
      close() {
        return;
      },
      send(data: string) {
        pushed.push(JSON.parse(data) as Record<string, unknown>);
      },
    } as unknown as WebSocket;

    const doInstance = new BoardDurableObject({
      acceptWebSocket() {
        return;
      },
      getWebSockets() {
        return [fakeSocket];
      },
      storage: {
        async setAlarm(time: number) {
          alarms.push(time);
        },
        sql: sqlite,
      },
    });

    const nowIso = new Date().toISOString();
    const threadUrl = "https://board.internal/internal/t3/messages?machine=machine-a&thread=th-ij";
    // Set up a machine with T3 enabled and one thread
    await doInstance.fetch(
      new Request("https://board.internal/internal/heartbeat", {
        body: JSON.stringify({
          features: ["t3"],
          machine_id: "machine-a",
          sender_version: "0.2.0",
          spool_depth: 0,
        }),
        method: "POST",
      }),
    );
    await doInstance.fetch(
      new Request("https://board.internal/internal/t3", {
        body: JSON.stringify({
          machine_id: "machine-a",
          sent_at: nowIso,
          source: {
            observed_at: nowIso,
            projects: [{ name: "p", project_id: "p-1" }],
            status: "ok",
          },
          threads: [
            {
              project_id: "p-1",
              provider: "codex",
              state: "idle",
              thread_id: "th-ij",
              title: "Demo",
              updated_at: nowIso,
            },
          ],
        }),
        method: "POST",
      }),
    );

    // Create a message -> arms alarm
    const createRes = await doInstance.fetch(
      new Request(threadUrl, {
        body: JSON.stringify({ body: "to the thread" }),
        method: "POST",
      }),
    );
    const createdMsg = ((await createRes.json()) as { message: { message_id: string } }).message;
    assert.ok(alarms.length > 0, "creating a dialogue message should arm the DO alarm");

    pushed.length = 0;
    const hbRes = await doInstance.fetch(
      new Request("https://board.internal/internal/heartbeat", {
        body: JSON.stringify({
          features: ["t3"],
          machine_id: "machine-a",
          sender_version: "0.2.0",
          spool_depth: 0,
        }),
        method: "POST",
      }),
    );
    const hbBody = (await hbRes.json()) as { commands: Array<{ kind: string }> };
    assert.equal(hbBody.commands[0]?.kind, "t3_send");
    assert.deepEqual(
      pushed.filter((m) => m.type === "thread").map((m) => m.thread_id),
      ["t3:machine-a:th-ij"],
    );

    // Mark running, then create a second queued message on a second session whose machine never returns
    await doInstance.fetch(
      new Request(`https://board.internal/internal/commands/${createdMsg.message_id}/result`, {
        body: JSON.stringify({ machine_id: "machine-a", status: "running" }),
        method: "POST",
      }),
    );
    await doInstance.fetch(
      new Request("https://board.internal/internal/ingest", {
        body: JSON.stringify({
          events: [envelope("ij-2", "SessionStart", { occurred_at: nowIso, session_id: "sess-q" })],
          machine_id: "machine-gone",
          sent_at: nowIso,
        }),
        method: "POST",
      }),
    );
    const qRes = await doInstance.fetch(
      new Request("https://board.internal/internal/sessions/sess-q/messages", {
        body: JSON.stringify({ body: "machine never comes back" }),
        method: "POST",
      }),
    );
    const qMsg = ((await qRes.json()) as { message: { message_id: string } }).message;

    // Age both messages past expiry/timeout directly in SQLite (simulating 32 days passing with NO heartbeat)
    const oldTs = new Date(Date.now() - 32 * 24 * 60 * 60 * 1000).toISOString();
    const ageRow = (id: string, field: "expires_at" | "updated_at") => {
      const row = sqlite
        .exec<{ row_json: string }>("SELECT row_json FROM messages WHERE message_id = ?", id)
        .toArray()[0];
      assert.ok(row);
      const parsed = JSON.parse(row.row_json) as Record<string, unknown>;
      parsed[field] = oldTs;
      sqlite.exec(
        "UPDATE messages SET updated_at = ?, row_json = ? WHERE message_id = ?",
        oldTs,
        JSON.stringify(parsed),
        id,
      );
    };
    ageRow(createdMsg.message_id, "updated_at");
    ageRow(qMsg.message_id, "expires_at");

    // Alarm fires with ZERO heartbeats -> expires queued message, times out running T3 message, broadcasts BOTH thread_ids!
    pushed.length = 0;
    await doInstance.alarm();
    const notified = pushed
      .filter((m) => m.type === "thread")
      .map((m) => m.thread_id)
      .sort();
    assert.deepEqual(notified, ["sess-q", "t3:machine-a:th-ij"]);

    const checkRun = await doInstance.fetch(new Request(threadUrl));
    const runList = (
      (await checkRun.json()) as { messages: Array<{ reason: string | null; status: string }> }
    ).messages;
    assert.equal(runList[0]?.status, "failed");
    assert.equal(runList[0]?.reason, "timeout");

    const checkQ = await doInstance.fetch(
      new Request("https://board.internal/internal/sessions/sess-q/messages"),
    );
    const qList = ((await checkQ.json()) as { messages: Array<{ status: string }> }).messages;
    assert.equal(qList[0]?.status, "expired");
  } finally {
    sqlite.close();
  }
});

// Item K: T3 instructions ordered by resolved thread id; running does not block next; daemon serializes per thread
test("instructions for one T3 thread go out in order, and a running one does not block the next", async () => {
  const backend = new MemoryBoardBackend();
  const service = new BoardService(backend);
  service.heartbeat("machine-a", "0.2.0", 0, at(0), ["t3"]);
  const t3Payload = parseT3IngestBody(
    {
      sent_at: at(0),
      source: { observed_at: at(0), projects: [{ name: "p", project_id: "p-1" }], status: "ok" },
      threads: [
        {
          project_id: "p-1",
          provider: "codex",
          state: "idle",
          thread_id: "th-shared",
          title: "Shared",
          updated_at: at(0),
        },
      ],
    },
    "machine-a",
    at(0),
  );
  service.ingestT3("machine-a", t3Payload.source, t3Payload.threads, t3Payload.rawTimesByThread);

  const m1 = service.createT3Message("machine-a", "th-shared", "first", at(1));
  const m2 = service.createT3Message("machine-a", "th-shared", "second", at(2));

  // First offer returns ONLY m1 (not both!)
  const offer1 = service.offerCommands("machine-a", at(3));
  assert.deepEqual(
    offer1.map((c) => c.message_id),
    [m1.message_id],
  );
  // While m1 is still delivered, m2 stays blocked
  assert.deepEqual(service.offerCommands("machine-a", at(4)), []);
  // Pre-CLI running without acceptance keeps m2 blocked
  service.reportResult("machine-a", m1.message_id, { status: "running" }, at(5));
  assert.deepEqual(service.offerCommands("machine-a", at(6)), []);
  // Once sender reports T3 accepted m1, T3 queues itself so m2 IS offered
  service.reportResult("machine-a", m1.message_id, { accepted: true, status: "running" }, at(7));
  const offer2 = service.offerCommands("machine-a", at(8));
  assert.deepEqual(
    offer2.map((c) => c.message_id),
    [m2.message_id],
  );

  // DaemonRunner.processCommands also serializes two t3_send commands for the same thread
  const tempHome = mkdtempSync(join(tmpdir(), "agent-board-daemon-k-"));
  try {
    writeFileSync(join(tempHome, "token"), "tok");
    const order: string[] = [];
    const runner = new DaemonRunner(
      {
        configPath: join(tempHome, "config.json"),
        dialogueEnabled: true,
        endpoint: "http://127.0.0.1:1",
        githubEnabled: false,
        home: tempHome,
        machineId: "machine-a",
        queues: [],
        spoolDir: join(tempHome, "spool"),
        statePath: join(tempHome, "state.json"),
        t3Bin: "t3",
        t3Enabled: true,
        t3Projects: [],
        tokenPath: join(tempHome, "token"),
      },
      {
        fetchFn: async () => new Response("{}", { status: 200 }),
        t3Options: {
          runner: async (_bin, args, options) => {
            const sub = args[1] ?? "";
            const label =
              sub === "send" ? `send:${(options.stdin ?? "").trim()}` : `${sub}:${args[2] ?? ""}`;
            order.push(`start:${label}`);
            await new Promise((resolve) => setTimeout(resolve, label === "send:first" ? 30 : 5));
            order.push(`end:${label}`);
            return {
              code: 0,
              stderr: "",
              stdout:
                sub === "show"
                  ? JSON.stringify({
                      messages: [],
                      thread: { latestRunId: "r-0", status: "completed" },
                    })
                  : JSON.stringify({ delivery: "queued", runId: `r-${label}` }),
              timedOut: false,
            };
          },
        },
      },
    );
    await runner.processCommands([
      { body: "first", kind: "t3_send", message_id: "dm-1", thread_id: "th-shared" },
      { body: "second", kind: "t3_send", message_id: "dm-2", thread_id: "th-shared" },
    ]);
    const endFirst = order.indexOf("end:send:first");
    const startSecond = order.indexOf("start:send:second");
    assert.ok(endFirst >= 0 && startSecond > endFirst, `expected serial execution, got ${order}`);
  } finally {
    rmSync(tempHome, { force: true, recursive: true });
  }
});

// Item M: cap and expire queue_sources and t3_sources in SQL and Memory
test("queue_sources and t3_sources are capped at global cap and expired on prune in SQL and Memory", () => {
  const sqlite = createSqliteStorage();
  try {
    for (const backend of [new MemoryBoardBackend(), new SqlBoardBackend(sqlite)]) {
      const svc = new BoardService(backend);
      // Insert 105 queue sources -> capped at 100
      for (let i = 0; i < PERF.queueSourcesGlobalCap + 5; i += 1) {
        const obs = at(i * 1_000);
        svc.ingestQueues(
          "machine-a",
          parseQueueIngestBody(
            {
              intervals: [],
              records: [],
              sent_at: obs,
              snapshots: [
                {
                  adapter: "goccha-places",
                  jobs: [],
                  lanes: [],
                  observed_at: obs,
                  source_id: `src-${String(i).padStart(3, "0")}`,
                  status: "ok",
                  truncated: false,
                },
              ],
            },
            "machine-a",
            obs,
          ),
        );
      }
      assert.equal(svc.listQueueSources().length, PERF.queueSourcesGlobalCap);
      // Oldest 5 evicted
      assert.equal(
        svc.listQueueSources().some((s) => s.source_id === "src-000"),
        false,
      );

      // Insert 105 T3 sources -> capped at 100
      for (let i = 0; i < PERF.t3SourcesGlobalCap + 5; i += 1) {
        const obs = at(i * 1_000);
        const parsed = parseT3IngestBody(
          {
            sent_at: obs,
            source: { observed_at: obs, projects: [], status: "ok" },
            threads: [
              {
                project_id: "p-1",
                provider: "codex",
                state: "idle",
                thread_id: `th-${i}`,
                title: `T${i}`,
                updated_at: obs,
              },
            ],
          },
          `machine-${String(i).padStart(3, "0")}`,
          obs,
        );
        svc.ingestT3(
          `machine-${String(i).padStart(3, "0")}`,
          parsed.source,
          parsed.threads,
          parsed.rawTimesByThread,
        );
      }
      assert.equal(svc.listT3().sources.length, PERF.t3SourcesGlobalCap);
      assert.equal(svc.listT3().threads.length, PERF.t3SourcesGlobalCap);

      // Prune 31 days later expires all queue_sources and t3_sources
      svc.prune(new Date(Date.parse(T0) + 31 * 24 * 60 * 60 * 1000), 7, 30);
      assert.equal(svc.listQueueSources().length, 0);
      assert.equal(svc.listT3().sources.length, 0);
      assert.equal(svc.listT3().threads.length, 0);
    }
    assert.equal(
      sqlite.exec<{ c: number }>("SELECT COUNT(*) AS c FROM queue_sources").toArray()[0]?.c,
      0,
    );
  } finally {
    sqlite.close();
  }
});

// Item P: compare T3 threads by sender's raw times so network jitter across second boundaries causes 0 thread writes
test("T3 thread comparison uses sender raw times so network jitter causes no spurious writes", () => {
  const sqlite = createSqliteStorage();
  try {
    const backend = new SqlBoardBackend(sqlite);
    const service = new BoardService(backend);
    const rawUpdated = "2026-06-01T12:00:00.500Z";
    const mkBody = (sentAt: string) => ({
      sent_at: sentAt,
      source: {
        observed_at: sentAt,
        projects: [{ name: "proj", project_id: "p-1" }],
        status: "ok",
      },
      threads: [
        {
          project_id: "p-1",
          provider: "claude-agent",
          running_since: rawUpdated,
          state: "running",
          thread_id: "th-jitter",
          title: "Jitter test",
          updated_at: rawUpdated,
        },
      ],
    });

    // Poll 1: +20ms network latency -> aligned 12:00:00.520Z
    const p1 = parseT3IngestBody(
      mkBody("2026-06-01T12:01:00.000Z"),
      "machine-a",
      "2026-06-01T12:01:00.020Z",
    );
    const r1 = service.ingestT3("machine-a", p1.source, p1.threads, p1.rawTimesByThread);
    assert.equal(r1.changed, true);

    // Poll 2: +990ms network latency (crosses second boundary to 12:00:01.490Z!) -> changed: false, only 1 write!
    const writesBefore2 = backend.metrics.sqlRowsWritten;
    const p2 = parseT3IngestBody(
      mkBody("2026-06-01T12:02:00.000Z"),
      "machine-a",
      "2026-06-01T12:02:00.990Z",
    );
    const r2 = service.ingestT3("machine-a", p2.source, p2.threads, p2.rawTimesByThread);
    assert.equal(r2.changed, false);
    assert.equal(backend.metrics.sqlRowsWritten - writesBefore2, 1);

    // Poll 3: +10ms network latency (drops back to 12:00:00.510Z!) -> changed: false, only 1 write!
    const writesBefore3 = backend.metrics.sqlRowsWritten;
    const p3 = parseT3IngestBody(
      mkBody("2026-06-01T12:03:00.000Z"),
      "machine-a",
      "2026-06-01T12:03:00.010Z",
    );
    const r3 = service.ingestT3("machine-a", p3.source, p3.threads, p3.rawTimesByThread);
    assert.equal(r3.changed, false);
    assert.equal(backend.metrics.sqlRowsWritten - writesBefore3, 1);

    // API output never leaks internal _raw_times field
    const listed = service.listT3().threads[0];
    assert.ok(listed);
    assert.equal("_raw_times" in (listed as object), false);
  } finally {
    sqlite.close();
  }
});

// Review Item 1 (P1): real 5eb92c6 Worker + sender delivered instruction must never run twice on T3 or CLI after upgrade
test(
  "legacy 5eb92c6 delivered/running session instructions pin to CLI without auto-requeue while queued and held_busy ones in a thread are not run beside it",
  { skip: oldWorkerMissing },
  async () => {
    const sqlite = createSqliteStorage();
    const tempRoot = mkdtempSync(join(tmpdir(), "agent-board-item1-"));
    try {
      mkdirSync(join(tempRoot, "src", "sender"), { recursive: true });
      mkdirSync(join(tempRoot, "src", "worker"), { recursive: true });
      mkdirSync(join(tempRoot, "src", "shared"), { recursive: true });
      for (const rel of [
        "src/worker/store.ts",
        "src/sender/dialogue.ts",
        "src/shared/dialogue.ts",
        "src/shared/envelope.ts",
        "src/shared/ids.ts",
        "src/shared/limits.ts",
        "src/shared/normalizer.ts",
        "src/shared/perf.ts",
      ]) {
        const out = spawnSync("git", ["show", `${OLD_WORKER}:${rel}`], { encoding: "utf8" });
        assert.equal(out.status, 0, `git show ${OLD_WORKER}:${rel} failed: ${out.stderr}`);
        writeFileSync(join(tempRoot, rel), out.stdout);
      }

      const oldStore = (await import(
        pathToFileURL(join(tempRoot, "src", "worker", "store.ts")).href
      )) as {
        BoardService: new (
          backend: unknown,
        ) => {
          createMessage(threadId: string, body: string, nowIso?: string): { message_id: string };
          ingest(machineId: string, envelopes: unknown[], receivedAt?: string): unknown;
          offerCommands(
            machineId: string,
            nowIso?: string,
          ): Array<{
            body: string;
            cli: "claude-code" | "codex";
            cwd: string;
            message_id: string;
            session_id: string;
          }>;
          reportResult(
            machineId: string,
            messageId: string,
            result: unknown,
            nowIso?: string,
          ): unknown;
        };
        SqlBoardBackend: new (sql: unknown) => unknown;
      };
      const oldDialogue = (await import(
        pathToFileURL(join(tempRoot, "src", "sender", "dialogue.ts")).href
      )) as {
        executeCommand(
          command: {
            body: string;
            cli: "claude-code" | "codex";
            cwd: string;
            message_id: string;
            session_id: string;
          },
          options: {
            run: (
              bin: string,
              args: string[],
              options: { cwd: string; timeoutMs: number },
            ) => Promise<{
              code: number | null;
              stderr: string;
              stdout: string;
              timedOut: boolean;
            }>;
          },
        ): Promise<{ reply?: string; status: string }>;
      };

      const oldService = new oldStore.BoardService(new oldStore.SqlBoardBackend(sqlite));
      // Seed 5 sessions on 5eb92c6
      oldService.ingest(
        "machine-a",
        [
          envelope("leg-1", "SessionStart", { cli: "codex", session_id: "sess-lost-reports" }),
          envelope("leg-2", "SessionStart", { cli: "codex", session_id: "sess-late-report" }),
          envelope("leg-3", "SessionStart", { cli: "codex", session_id: "sess-running" }),
          envelope("leg-4", "SessionStart", { cli: "codex", session_id: "sess-never-delivered" }),
          envelope("leg-5", "SessionStart", { cli: "codex", session_id: "sess-held-busy" }),
        ],
        at(0),
      );

      // Create messages on 5eb92c6
      const msgLost = oldService.createMessage("sess-lost-reports", "run once only", at(1_000));
      const msgLate = oldService.createMessage("sess-late-report", "late answer ok", at(1_000));
      const msgRunning = oldService.createMessage("sess-running", "running on old", at(1_000));
      const msgHeld = oldService.createMessage("sess-held-busy", "refused busy", at(1_000));

      // Old Worker delivers msgLost, msgLate, msgRunning, msgHeld
      const offeredOld = oldService.offerCommands("machine-a", at(2_000));
      assert.equal(offeredOld.length, 4);

      // Old sender runs msgLost with fake Codex CLI; both running & answered reports get 503 (never reach Worker)
      let codexRuns = 0;
      const lostCmd = offeredOld.find((c) => c.message_id === msgLost.message_id);
      assert.ok(lostCmd);
      const oldExecResult = await oldDialogue.executeCommand(lostCmd, {
        run: async () => {
          codexRuns += 1;
          return { code: 0, stderr: "", stdout: "codex ran once", timedOut: false };
        },
      });
      assert.equal(oldExecResult.status, "answered");
      assert.equal(codexRuns, 1);

      // msgRunning reported running; msgHeld reported held_busy; msgNeverDelivered is created now (never offered)
      oldService.reportResult("machine-a", msgRunning.message_id, { status: "running" }, at(3_000));
      oldService.reportResult("machine-a", msgHeld.message_id, { status: "held_busy" }, at(3_000));
      const msgNeverDelivered = oldService.createMessage(
        "sess-never-delivered",
        "fresh queued",
        at(4_000),
      );

      // Upgrade to new Worker opening the SAME SQLite DB!
      const newBackend = new SqlBoardBackend(sqlite);
      const newService = new BoardService(newBackend);

      // Verify pinning on open: delivered & running are pinned to CLI with no_requeue; queued & held_busy are NOT pinned
      assert.equal(newBackend.getMessage(msgLost.message_id)?.route, "cli");
      assert.equal(newBackend.getMessage(msgLost.message_id)?.no_requeue, true);
      assert.equal(newBackend.getMessage(msgLate.message_id)?.route, "cli");
      assert.equal(newBackend.getMessage(msgLate.message_id)?.no_requeue, true);
      assert.equal(newBackend.getMessage(msgRunning.message_id)?.route, "cli");
      assert.equal(newBackend.getMessage(msgRunning.message_id)?.no_requeue, true);
      assert.equal(newBackend.getMessage(msgNeverDelivered.message_id)?.route, undefined);
      assert.equal(newBackend.getMessage(msgHeld.message_id)?.route, undefined);

      // Sessions gain T3 IDs before the machine enables T3
      newService.ingest(
        "machine-a",
        [
          envelope("upg-1", "Stop", {
            cli: "codex",
            occurred_at: at(5_000),
            session_id: "sess-lost-reports",
            t3_thread_id: "th-lost",
          }),
          envelope("upg-2", "Stop", {
            cli: "codex",
            occurred_at: at(5_000),
            session_id: "sess-never-delivered",
            t3_thread_id: "th-never",
          }),
          envelope("upg-3", "Stop", {
            cli: "codex",
            occurred_at: at(5_000),
            session_id: "sess-held-busy",
            t3_thread_id: "th-held",
          }),
        ],
        at(5_000),
        at(5_000),
      );

      // Late report for msgLate arrives before timeout -> ACCEPTED!
      const lateDone = newService.reportResult(
        "machine-a",
        msgLate.message_id,
        { reply: "Late CLI answer", status: "answered" },
        at(10_000),
      );
      assert.equal(lateDone.message.status, "answered");
      assert.equal(lateDone.replyMessage?.body, "Late CLI answer");

      // 1,000 seconds after delivery (past dialogueExecTimeoutMs + 60s reclaim): heartbeat with T3 enabled!
      const hbAfter1000s = newService.heartbeat(
        "machine-a",
        "0.2.0",
        0,
        at(1_002_000),
        ["t3"],
        at(1_002_000),
      );
      // msgLost and msgRunning are NEVER re-offered (neither T3 nor CLI) and end as failed / delivery_unknown
      assert.equal(
        hbAfter1000s.commands.some(
          (c) => c.message_id === msgLost.message_id || c.message_id === msgRunning.message_id,
        ),
        false,
      );
      assert.equal(newBackend.getMessage(msgLost.message_id)?.status, "failed");
      assert.equal(newBackend.getMessage(msgLost.message_id)?.reason, "delivery_unknown");
      assert.equal(newBackend.getMessage(msgRunning.message_id)?.status, "failed");
      assert.equal(newBackend.getMessage(msgRunning.message_id)?.reason, "delivery_unknown");

      // The sessions of the other two run in a thread now.
      assert.deepEqual(hbAfter1000s.commands, []);
      for (const { message_id } of [msgNeverDelivered, msgHeld]) {
        assert.equal(newBackend.getMessage(message_id)?.reason, "in_t3_thread");
      }
      assert.equal(codexRuns, 1);
    } finally {
      sqlite.close();
      rmSync(tempRoot, { force: true, recursive: true });
    }
  },
);

// Review Item 5 (P2): two daemons cannot invert T3 instruction order; lost acceptance delays without blocking for hours
test("two daemons send T3 instructions in strict order and a lost acceptance report delays without blocking for hours", async () => {
  const sqlite = createSqliteStorage();
  const home = mkdtempSync(join(tmpdir(), "agent-board-item5-"));
  try {
    writeFileSync(join(home, "token"), "tok");
    mkdirSync(join(home, "spool"), { recursive: true });
    const service = new BoardService(new SqlBoardBackend(sqlite));
    service.heartbeat("machine-a", "0.2.0", 0, at(0), ["t3"], at(0));
    const t3Seed = parseT3IngestBody(
      {
        sent_at: at(0),
        source: { observed_at: at(0), projects: [{ name: "p", project_id: "p-1" }], status: "ok" },
        threads: [
          {
            project_id: "p-1",
            provider: "codex",
            state: "idle",
            thread_id: "th-order",
            title: "Order",
            updated_at: at(0),
          },
        ],
      },
      "machine-a",
      at(0),
    );
    service.ingestT3("machine-a", t3Seed.source, t3Seed.threads, t3Seed.rawTimesByThread);

    const first = service.createT3Message("machine-a", "th-order", "first", at(1_000));
    const second = service.createT3Message("machine-a", "th-order", "second", at(2_000));

    const sendOrder: string[] = [];
    let releaseFirstRunningHttp!: () => void;
    let firstRunningReceived!: () => void;
    const firstRunningReady = new Promise<void>((resolve) => {
      firstRunningReceived = resolve;
    });
    const firstRunningGate = new Promise<void>((resolve) => {
      releaseFirstRunningHttp = resolve;
    });

    const makeManager = (delayFirstRunning: boolean) =>
      new T3Manager(
        {
          configPath: join(home, "config.json"),
          dialogueEnabled: true,
          endpoint: "https://board.invalid",
          githubEnabled: false,
          home,
          machineId: "machine-a",
          queues: [],
          spoolDir: join(home, "spool"),
          statePath: join(home, "state.json"),
          t3Bin: "fake-t3",
          t3Enabled: true,
          t3Projects: [],
          tokenPath: join(home, "token"),
        },
        {
          fetchFn: async () => new Response("{}"),
          reportResult: async (id, result) => {
            service.reportResult("machine-a", id, result, at(3_000));
            if (
              delayFirstRunning &&
              id === first.message_id &&
              result.status === "running" &&
              !result.accepted
            ) {
              firstRunningReceived();
              await firstRunningGate;
            }
            return true;
          },
          runner: async (_bin, args, opts) => {
            if (args[1] === "send") {
              sendOrder.push((opts.stdin ?? "").trim());
              return {
                code: 0,
                stderr: "",
                stdout: JSON.stringify({
                  delivery: "queued",
                  runId: `run-${sendOrder.length}`,
                  threadId: "th-order",
                }),
                timedOut: false,
              };
            }
            return {
              code: 0,
              stderr: "",
              stdout: JSON.stringify({
                messages: [],
                thread: {
                  activeRunId: "run-0",
                  latestRunId: "run-0",
                  projectId: "p-1",
                  status: "running",
                  threadId: "th-order",
                },
              }),
              timedOut: false,
            };
          },
        },
      );

    // Daemon 1 gets `first` and sends pre-CLI `running`, then its HTTP response is delayed
    const daemon1Cmds = service.offerCommands("machine-a", at(3_000));
    assert.deepEqual(
      daemon1Cmds.map((c) => c.message_id),
      [first.message_id],
    );
    const daemon1Task = (async () => {
      const cmd = daemon1Cmds[0];
      if (cmd && cmd.kind === "t3_send") await makeManager(true).executeCommand(cmd);
    })();
    await firstRunningReady;

    // Daemon 2 heartbeats while Daemon 1 has NOT called `t3 thread send` yet -> MUST get []!
    const daemon2BeforeAccept = service.offerCommands("machine-a", at(4_000));
    assert.deepEqual(daemon2BeforeAccept, []);

    // Release Daemon 1: it sends `first` to T3 CLI and reports `{ accepted: true, status: "running" }`
    releaseFirstRunningHttp();
    await daemon1Task;

    // Now Daemon 2 heartbeats -> gets `second`, executes strictly AFTER `first`!
    const daemon2AfterAccept = service.offerCommands("machine-a", at(5_000));
    assert.deepEqual(
      daemon2AfterAccept.map((c) => c.message_id),
      [second.message_id],
    );
    const cmd2 = daemon2AfterAccept[0];
    if (cmd2 && cmd2.kind === "t3_send") await makeManager(false).executeCommand(cmd2);
    assert.deepEqual(sendOrder, ["first", "second"]);

    // Lost acceptance report: delays `third`'s successor `fourth`, does not block it for hours
    const third = service.createT3Message("machine-a", "th-order", "third", at(10_000));
    const fourth = service.createT3Message("machine-a", "th-order", "fourth", at(11_000));
    // Complete first & second first so third is offered
    service.reportResult(
      "machine-a",
      first.message_id,
      { reply: "1", status: "answered" },
      at(12_000),
    );
    service.reportResult(
      "machine-a",
      second.message_id,
      { reply: "2", status: "answered" },
      at(12_000),
    );
    assert.deepEqual(
      service.offerCommands("machine-a", at(13_000)).map((c) => c.message_id),
      [third.message_id],
    );
    // Sender only sent pre-CLI `running`; acceptance report was lost
    service.reportResult("machine-a", third.message_id, { status: "running" }, at(14_000));
    assert.deepEqual(service.offerCommands("machine-a", at(44_000)), []);
    // After 2 minutes, fourth is released (not blocked for 12 hours) while third stays running
    assert.deepEqual(
      service.offerCommands("machine-a", at(140_000)).map((c) => c.message_id),
      [fourth.message_id],
    );
  } finally {
    sqlite.close();
    rmSync(home, { force: true, recursive: true });
  }
});

// Review Items 6 & 11 (P2): 61s replay, delayed foreign takeover, clock forward/backward window & low writes, 3s/0s job wait
test("per-machine clock offset window and raw snapshot ordering prevent 61s replay rollback, delayed takeover, and 3s/0s wait shrinkage", () => {
  const sqlite = createSqliteStorage();
  try {
    const sqlBackend = new SqlBoardBackend(sqlite);
    const service = new BoardService(sqlBackend);

    // 1. 61s T3 replay: t=0 running -> t=60s idle -> t=61s replay of t=0 running POST MUST stay idle
    const ingestT3At = (
      machineId: string,
      state: "idle" | "running",
      obsOffsetMs: number,
      sentOffsetMs: number,
      recvOffsetMs: number,
    ) => {
      const obs = at(obsOffsetMs);
      const sent = at(sentOffsetMs);
      const recv = at(recvOffsetMs);
      const offsetMs = service.observeMachineClock(machineId, sent, recv);
      const parsed = parseT3IngestBody(
        {
          sent_at: sent,
          source: { observed_at: obs, projects: [{ name: "p", project_id: "p-1" }], status: "ok" },
          threads: [
            {
              project_id: "p-1",
              provider: "codex",
              state,
              thread_id: "th-replay",
              title: "Replay",
              updated_at: obs,
            },
          ],
        },
        machineId,
        recv,
        offsetMs,
      );
      return service.ingestT3(
        machineId,
        parsed.source,
        parsed.threads,
        parsed.rawTimesByThread,
        Boolean(parsed.skewed),
        parsed.postOrder,
      );
    };

    ingestT3At("machine-a", "running", 0, 0, 0);
    ingestT3At("machine-a", "idle", 60_000, 60_000, 60_000);
    assert.equal(service.listT3().threads[0]?.state, "idle");

    // Replay the exact t=0 POST at t=61s
    const replayed = ingestT3At("machine-a", "running", 0, 0, 61_000);
    assert.equal(replayed.changed, false);
    assert.equal(service.listT3().threads[0]?.state, "idle");
    // Internal metadata never leaks into API output
    assert.equal("_raw_observed_at" in (service.listT3().sources[0] as object), false);

    // 1b. 61s Queue snapshot replay: t=0 busy -> t=60s empty -> t=61s replay of t=0 busy MUST stay empty
    const ingestQueueSnap = (
      busy: boolean,
      obsOffsetMs: number,
      sentOffsetMs: number,
      recvOffsetMs: number,
    ) => {
      const obs = at(obsOffsetMs);
      const sent = at(sentOffsetMs);
      const recv = at(recvOffsetMs);
      const offsetMs = service.observeMachineClock("machine-a", sent, recv);
      return service.ingestQueues(
        "machine-a",
        parseQueueIngestBody(
          {
            intervals: [],
            records: [],
            sent_at: sent,
            snapshots: [
              {
                adapter: "goccha-places",
                jobs: [],
                lanes: [
                  {
                    id: "long",
                    reserved_slots: busy ? 5 : 0,
                    running: busy ? 1 : 0,
                    total_slots: 14,
                    waiting: 0,
                  },
                ],
                observed_at: obs,
                source_id: "goccha-places",
                status: "ok",
                truncated: false,
              },
            ],
          },
          "machine-a",
          recv,
          offsetMs,
        ),
      );
    };
    ingestQueueSnap(true, 0, 0, 0);
    ingestQueueSnap(false, 60_000, 60_000, 60_000);
    assert.equal(service.listQueueSources()[0]?.lanes[0]?.running, 0);
    const replayedQ = ingestQueueSnap(true, 0, 0, 61_000);
    assert.equal(replayedQ.changed.length, 0);
    assert.equal(service.listQueueSources()[0]?.lanes[0]?.running, 0);
    assert.equal("_raw_observed_at" in (service.listQueueSources()[0] as object), false);

    // 2. Clock set back on machine-a does NOT block T3 source longer than the 10-minute window
    // Clock steps back by 5 minutes at t=70s; at t=11m (661s > 60s + 600s), snapshot is accepted
    const afterSetBackEarly = ingestT3At("machine-a", "running", 30_000, 30_000, 120_000);
    assert.equal(afterSetBackEarly.changed, false);
    const afterWindow = ingestT3At("machine-a", "running", 30_000, 30_000, 665_000);
    assert.equal(afterWindow.changed, true);
    assert.equal(service.listT3().threads[0]?.state, "running");

    // 3. Steady heartbeats with small jitter (< 500ms) avoid writing machine_clocks per heartbeat
    service.heartbeat("machine-steady", "0.2.0", 0, at(0), [], at(0));
    const writesAfterFirst = sqlBackend.metrics.sqlRowsWritten;
    for (let i = 1; i <= 4; i += 1) {
      // Advance by 60s (so putMachine writes once per heartbeat), jitter 10ms..120ms -> 0 clock writes
      const recv = at(i * 60_000 + i * 25);
      const sent = at(i * 60_000);
      service.observeMachineClock("machine-steady", sent, recv);
    }
    assert.equal(sqlBackend.metrics.sqlRowsWritten, writesAfterFirst);
    // Clock set forward by +60s lowers the minimum immediately
    const forwardOffset = service.observeMachineClock("machine-steady", at(300_000), at(240_000));
    assert.equal(forwardOffset, -60_000);

    // 4. Delayed takeover by Machine B: A ends at t=20s; B's old t=5s POST arrives at t=30s -> dropped!
    service.heartbeat("machine-b", "0.2.0", 0, at(0), [], at(0));
    service.ingest(
      "machine-a",
      [
        envelope("tk-a1", "UserPromptSubmit", {
          occurred_at: at(10_000),
          prompt: "Owner A",
          session_id: "sess-takeover",
        }),
        envelope("tk-a2", "SessionEnd", {
          occurred_at: at(20_000),
          session_id: "sess-takeover",
        }),
      ],
      at(20_000),
      at(20_000),
    );
    const delayedTakeover = service.ingest(
      "machine-b",
      [
        envelope("tk-b1", "UserPromptSubmit", {
          occurred_at: at(5_000),
          prompt: "Delayed B",
          session_id: "sess-takeover",
        }),
      ],
      at(30_000),
      at(5_000),
    );
    assert.equal(delayedTakeover.accepted, 0);
    assert.equal(delayedTakeover.dropped, 1);
    assert.equal(service.getSession("sess-takeover")?.machine_id, "machine-a");

    // 5. Item 11: 3s delayed start report + 0s delayed end report keeps exact 5,000ms wait time
    const qSqlite = createSqliteStorage();
    try {
      for (const backend of [new MemoryBoardBackend(), new SqlBoardBackend(qSqlite)]) {
        const qSvc = new BoardService(backend);
        // Start report delayed 3s: enqueued=0s, started=5s, sent=5s, received=8s -> wait 5,000ms
        const startOff = qSvc.observeMachineClock("machine-q", at(5_000), at(8_000));
        qSvc.ingestQueues(
          "machine-q",
          parseQueueIngestBody(
            {
              intervals: [],
              records: [
                {
                  ended_at: null,
                  enqueued_at: at(0),
                  enqueued_basis: "file_time",
                  job_id: "job-delay",
                  kind: "test",
                  label: "cargo test",
                  lane: "long",
                  outcome: "started",
                  priority: false,
                  slots: 5,
                  source_id: "goccha-places",
                  started_at: at(5_000),
                  worktree: "wt",
                },
              ],
              sent_at: at(5_000),
              snapshots: [],
            },
            "machine-q",
            at(8_000),
            startOff,
          ),
        );
        assert.equal(qSvc.queueStats(24, at(15_000)).lanes[0]?.avg_wait_ms, 5_000);

        // End report with 0s delay: enqueued=0s, started=5s, ended=10s, sent=10s, received=10s
        const endOff = qSvc.observeMachineClock("machine-q", at(10_000), at(10_000));
        qSvc.ingestQueues(
          "machine-q",
          parseQueueIngestBody(
            {
              intervals: [],
              records: [
                {
                  ended_at: at(10_000),
                  enqueued_at: at(0),
                  enqueued_basis: "file_time",
                  job_id: "job-delay",
                  kind: "test",
                  label: "cargo test",
                  lane: "long",
                  outcome: "started",
                  priority: false,
                  slots: 5,
                  source_id: "goccha-places",
                  started_at: at(5_000),
                  worktree: "wt",
                },
              ],
              sent_at: at(10_000),
              snapshots: [],
            },
            "machine-q",
            at(10_000),
            endOff,
          ),
        );
        assert.equal(qSvc.queueStats(24, at(15_000)).lanes[0]?.avg_wait_ms, 5_000);
      }
    } finally {
      qSqlite.close();
    }
  } finally {
    sqlite.close();
  }
});

// P3(a): present-but-invalid T3CODE_THREAD_ID reaches Worker as explicit marker (no raw value), fails invalid_thread_id, ignored by 5eb92c6
test(
  "invalid T3CODE_THREAD_ID sends explicit marker without value, never reaches the command line, and is ignored by 5eb92c6",
  { skip: oldWorkerMissing },
  async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "agent-board-p3a-"));
    try {
      mkdirSync(join(tempRoot, "src", "shared"), { recursive: true });
      const out = spawnSync("git", ["show", `${OLD_WORKER}:src/shared/envelope.ts`], {
        encoding: "utf8",
      });
      assert.equal(out.status, 0);
      writeFileSync(join(tempRoot, "src", "shared", "envelope.ts"), out.stdout);
      const oldEnvelope = (await import(
        pathToFileURL(join(tempRoot, "src", "shared", "envelope.ts")).href
      )) as {
        parseEnvelope(value: unknown): Record<string, unknown>;
      };

      const badValues = ["x".repeat(T3_ID_LIMIT + 1), "thread with spaces", "-bad-flag"];
      for (const [idx, badVal] of badValues.entries()) {
        const hookEnv = payloadToEnvelope(
          { hook_event_name: "SessionStart", session_id: `sess-inv-${idx}` },
          "1.0",
          () => `ev-inv-${idx}`,
          "codex",
          { env: { T3CODE_THREAD_ID: badVal } },
        );
        // Marker is present, raw value is NOT carried anywhere in the envelope
        assert.equal(hookEnv.t3_thread_id, undefined);
        assert.equal(hookEnv.t3_thread_id_invalid, true);
        assert.equal(JSON.stringify(hookEnv).includes(badVal), false);

        // Old 5eb92c6 Worker ignores the marker without failing
        const oldParsed = oldEnvelope.parseEnvelope(hookEnv);
        assert.equal("t3_thread_id_invalid" in oldParsed, false);

        // The new Worker never offers the CLI
        const backend = new MemoryBoardBackend();
        const service = new BoardService(backend);
        service.heartbeat("machine-a", "0.2.0", 0, at(0), ["t3"]);
        service.ingest("machine-a", [parseEnvelope(hookEnv)], at(0), at(0));
        const msg = service.createMessage(`sess-inv-${idx}`, "never run cli", at(1));
        assert.deepEqual(service.offerCommands("machine-a", at(2)), []);
        assert.equal(backend.getMessage(msg.message_id)?.status, "failed");
        assert.equal(backend.getMessage(msg.message_id)?.reason, "in_t3_thread");
      }
    } finally {
      rmSync(tempRoot, { force: true, recursive: true });
    }
  },
);

// Review Item 1 (P1): old -> new -> old -> new rollback must never re-run a pinned CLI instruction,
// while held_busy restores session_id for normal retry.
test(
  "old -> new -> old -> new rollback keeps no_requeue session_id stashed (one CLI run total) and restores it only on held_busy",
  { skip: oldWorkerMissing },
  async () => {
    const sqlite = createSqliteStorage();
    const tempRoot = mkdtempSync(join(tmpdir(), "agent-board-item1-rollback-"));
    try {
      mkdirSync(join(tempRoot, "src", "sender"), { recursive: true });
      mkdirSync(join(tempRoot, "src", "worker"), { recursive: true });
      mkdirSync(join(tempRoot, "src", "shared"), { recursive: true });
      for (const rel of [
        "src/worker/store.ts",
        "src/sender/dialogue.ts",
        "src/shared/dialogue.ts",
        "src/shared/envelope.ts",
        "src/shared/ids.ts",
        "src/shared/limits.ts",
        "src/shared/normalizer.ts",
        "src/shared/perf.ts",
      ]) {
        const out = spawnSync("git", ["show", `${OLD_WORKER}:${rel}`], { encoding: "utf8" });
        assert.equal(out.status, 0, `git show ${OLD_WORKER}:${rel} failed: ${out.stderr}`);
        writeFileSync(join(tempRoot, rel), out.stdout);
      }

      const oldStore = (await import(
        pathToFileURL(join(tempRoot, "src", "worker", "store.ts")).href
      )) as {
        BoardService: new (
          backend: unknown,
        ) => {
          createMessage(threadId: string, body: string, nowIso?: string): { message_id: string };
          ingest(machineId: string, envelopes: unknown[], receivedAt?: string): unknown;
          offerCommands(
            machineId: string,
            nowIso?: string,
          ): Array<{
            body: string;
            cli: "claude-code" | "codex";
            cwd: string;
            message_id: string;
            session_id: string;
          }>;
          reportResult(
            machineId: string,
            messageId: string,
            result: unknown,
            nowIso?: string,
          ): unknown;
        };
        SqlBoardBackend: new (sql: unknown) => unknown;
      };
      const oldDialogue = (await import(
        pathToFileURL(join(tempRoot, "src", "sender", "dialogue.ts")).href
      )) as {
        executeCommand(
          command: {
            body: string;
            cli: "claude-code" | "codex";
            cwd: string;
            message_id: string;
            session_id: string;
          },
          options: {
            run: (
              bin: string,
              args: string[],
              options: { cwd: string; timeoutMs: number },
            ) => Promise<{
              code: number | null;
              stderr: string;
              stdout: string;
              timedOut: boolean;
            }>;
          },
        ): Promise<{ reply?: string; status: string }>;
      };

      // Step 1 (OLD): 5eb92c6 creates and delivers two messages; sender executes msgLost once (reports 503)
      const old1 = new oldStore.BoardService(new oldStore.SqlBoardBackend(sqlite));
      old1.ingest(
        "machine-a",
        [
          envelope("rb-1", "SessionStart", { cli: "codex", session_id: "sess-rb-lost" }),
          envelope("rb-2", "SessionStart", { cli: "codex", session_id: "sess-rb-busy" }),
        ],
        at(0),
      );
      const msgLost = old1.createMessage("sess-rb-lost", "run strictly once", at(1_000));
      const msgBusy = old1.createMessage("sess-rb-busy", "retry if busy", at(1_000));
      const offeredOld1 = old1.offerCommands("machine-a", at(2_000));
      assert.equal(offeredOld1.length, 2);

      let cliRuns = 0;
      const lostCmd = offeredOld1.find((c) => c.message_id === msgLost.message_id);
      assert.ok(lostCmd);
      await oldDialogue.executeCommand(lostCmd, {
        run: async () => {
          cliRuns += 1;
          return { code: 0, stderr: "", stdout: "ran once", timedOut: false };
        },
      });
      assert.equal(cliRuns, 1);

      // Step 2 (NEW): upgrade pins both delivered rows with no_requeue=true and stashes session_id
      const new1Backend = new SqlBoardBackend(sqlite);
      const new1 = new BoardService(new1Backend);
      assert.equal(new1Backend.getMessage(msgLost.message_id)?.no_requeue, true);
      assert.equal(new1Backend.getMessage(msgLost.message_id)?.session_id, "sess-rb-lost");
      const rawLostRow = sqlite
        .exec<{ session_id: string | null }>(
          "SELECT session_id FROM messages WHERE message_id = ?",
          msgLost.message_id,
        )
        .toArray()[0];
      assert.equal(rawLostRow?.session_id, null);

      // Sender refuses msgBusy with held_busy on new Worker -> session_id is restored in DB
      new1.reportResult("machine-a", msgBusy.message_id, { status: "held_busy" }, at(3_000));
      const rawBusyRow = sqlite
        .exec<{ session_id: string | null }>(
          "SELECT session_id FROM messages WHERE message_id = ?",
          msgBusy.message_id,
        )
        .toArray()[0];
      assert.equal(rawBusyRow?.session_id, "sess-rb-busy");
      assert.equal(new1Backend.getMessage(msgBusy.message_id)?.no_requeue, false);

      // Step 3 (OLD rollback): 5eb92c6 opens the same SQLite 1,000 s later -> MUST NOT re-offer msgLost!
      const old2 = new oldStore.BoardService(new oldStore.SqlBoardBackend(sqlite));
      const offeredAfterRollback = old2.offerCommands("machine-a", at(1_002_000));
      assert.equal(
        offeredAfterRollback.some((c) => c.message_id === msgLost.message_id),
        false,
        "rolled-back 5eb92c6 Worker must never re-offer pinned no_requeue row",
      );
      // msgBusy (which was refused with held_busy) IS eligible for normal retry
      assert.equal(
        offeredAfterRollback.some((c) => c.message_id === msgBusy.message_id),
        true,
      );

      // Step 4 (NEW again): re-upgrade settles msgLost as failed/delivery_unknown, still 1 CLI run total
      const new2Backend = new SqlBoardBackend(sqlite);
      const new2 = new BoardService(new2Backend);
      const offeredNew2 = new2.offerCommands("machine-a", at(1_003_000));
      assert.equal(
        offeredNew2.some((c) => c.message_id === msgLost.message_id),
        false,
      );
      assert.equal(new2Backend.getMessage(msgLost.message_id)?.status, "failed");
      assert.equal(new2Backend.getMessage(msgLost.message_id)?.reason, "delivery_unknown");
      assert.equal(cliRuns, 1);
    } finally {
      sqlite.close();
      rmSync(tempRoot, { force: true, recursive: true });
    }
  },
);

// Review Item 3 (P2): pre-CLI running report has 60 s timeout and 100 s wall-clock cutoff (not_sent);
// 121 s delayed response results in `second` only and `first` failed as `not_sent`.
test("121 s pre-CLI running delay settles first as not_sent without starting CLI, while second runs", async () => {
  const sqlite = createSqliteStorage();
  const home = mkdtempSync(join(tmpdir(), "agent-board-item3-"));
  try {
    writeFileSync(join(home, "token"), "tok");
    mkdirSync(join(home, "spool"), { recursive: true });
    const service = new BoardService(new SqlBoardBackend(sqlite));
    service.heartbeat("machine-a", "0.2.0", 0, at(0), ["t3"], at(0));
    const t3Seed = parseT3IngestBody(
      {
        sent_at: at(0),
        source: { observed_at: at(0), projects: [{ name: "p", project_id: "p-1" }], status: "ok" },
        threads: [
          {
            project_id: "p-1",
            provider: "codex",
            state: "idle",
            thread_id: "th-delay",
            title: "Delay",
            updated_at: at(0),
          },
        ],
      },
      "machine-a",
      at(0),
    );
    service.ingestT3("machine-a", t3Seed.source, t3Seed.threads, t3Seed.rawTimesByThread);

    const first = service.createT3Message("machine-a", "th-delay", "first", at(1_000));
    const second = service.createT3Message("machine-a", "th-delay", "second", at(2_000));

    let wallMs = Date.parse(at(3_000));
    const seenTimeouts: Array<number | undefined> = [];
    const sendOrder: string[] = [];
    let releaseFirstRunning!: () => void;
    let firstRunningSent!: () => void;
    const firstRunningReady = new Promise<void>((resolve) => {
      firstRunningSent = resolve;
    });
    const firstRunningGate = new Promise<void>((resolve) => {
      releaseFirstRunning = resolve;
    });

    const cfg = {
      configPath: join(home, "config.json"),
      dialogueEnabled: true,
      endpoint: "https://board.invalid",
      githubEnabled: false,
      home,
      machineId: "machine-a",
      queues: [],
      spoolDir: join(home, "spool"),
      statePath: join(home, "state.json"),
      t3Bin: "fake-t3",
      t3Enabled: true,
      t3Projects: [],
      tokenPath: join(home, "token"),
    };

    const makeManager = (delayFirstRunning: boolean) =>
      new T3Manager(cfg, {
        fetchFn: async () => new Response("{}"),
        now: () => wallMs,
        reportResult: async (id, result, options) => {
          if (id === first.message_id && result.status === "running" && !result.accepted) {
            seenTimeouts.push(options?.timeoutMs);
          }
          service.reportResult("machine-a", id, result, new Date(wallMs).toISOString());
          if (
            delayFirstRunning &&
            id === first.message_id &&
            result.status === "running" &&
            !result.accepted
          ) {
            firstRunningSent();
            await firstRunningGate;
          }
          return true;
        },
        runner: async (_bin, args, opts) => {
          if (args[1] === "send") {
            sendOrder.push((opts.stdin ?? "").trim());
            return {
              code: 0,
              stderr: "",
              stdout: JSON.stringify({
                delivery: "started",
                runId: `run-${sendOrder.length}`,
                threadId: "th-delay",
              }),
              timedOut: false,
            };
          }
          return {
            code: 0,
            stderr: "",
            stdout: JSON.stringify({
              messages: [],
              thread: {
                activeRunId: null,
                latestRunId: "run-0",
                projectId: "p-1",
                status: "completed",
                threadId: "th-delay",
              },
            }),
            timedOut: false,
          };
        },
      });

    // Daemon 1 claims `first` at t=3s and sends pre-CLI running (with 60 s timeout)
    const d1Cmds = service.offerCommands("machine-a", at(3_000));
    assert.deepEqual(
      d1Cmds.map((c) => c.message_id),
      [first.message_id],
    );
    const d1Task = (async () => {
      const cmd = d1Cmds[0];
      if (cmd && cmd.kind === "t3_send") await makeManager(true).executeCommand(cmd);
    })();
    await firstRunningReady;
    assert.deepEqual(seenTimeouts, [60_000]);

    // Worker still blocks `second` at 119 s, releases `second` at 120 s
    assert.deepEqual(service.offerCommands("machine-a", at(3_000 + 119_000)), []);
    wallMs = Date.parse(at(3_000 + 120_000));
    const d2Cmds = service.offerCommands("machine-a", new Date(wallMs).toISOString());
    assert.deepEqual(
      d2Cmds.map((c) => c.message_id),
      [second.message_id],
    );
    const cmd2 = d2Cmds[0];
    if (cmd2 && cmd2.kind === "t3_send") await makeManager(false).executeCommand(cmd2);

    // At 121 s, Daemon 1's pre-CLI running HTTP response finally returns -> MUST NOT start CLI
    wallMs = Date.parse(at(3_000 + 121_000));
    releaseFirstRunning();
    await d1Task;

    assert.deepEqual(sendOrder, ["second"]);
    const firstRow = new SqlBoardBackend(sqlite).getMessage(first.message_id);
    assert.equal(firstRow?.status, "failed");
    assert.equal(firstRow?.reason, "not_sent");

    // Verify DaemonRunner.reportResult aborts a hanging fetch when timeoutMs fires
    let aborted = false;
    const daemon = new DaemonRunner(cfg, {
      fetchFn: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        }),
    });
    const ok = await daemon.reportResult("m-hang", { status: "running" }, { timeoutMs: 20 });
    assert.equal(ok, false);
    assert.equal(aborted, true);
  } finally {
    sqlite.close();
    rmSync(home, { force: true, recursive: true });
  }
});

// Review Items 4, 5, 6 (P2): stream+seq ordering (61s and 661s replay), clock +1h and back with 630s run,
// persisted window rotation across SQLite reopen, and late POST that cannot revive a wait.
test("stream/seq rejects 61s and 661s T3 replays, resets clock on +1h step-back (630s run), persists rotation on reopen, and blocks late wait revival", async () => {
  const sqlite = createSqliteStorage();
  const home = mkdtempSync(join(tmpdir(), "agent-board-item456-"));
  try {
    // 0. Verify DaemonRunner sends a shared stream and strictly increasing seq across events, heartbeat, queues, t3
    writeFileSync(join(home, "token"), "tok");
    mkdirSync(join(home, "spool"), { recursive: true });
    const postedOrders: Array<{ path: string; seq: number; stream: string }> = [];
    const daemon = new DaemonRunner(
      {
        configPath: join(home, "config.json"),
        dialogueEnabled: true,
        endpoint: "https://board.invalid",
        githubEnabled: false,
        home,
        machineId: "machine-seq",
        queues: [],
        spoolDir: join(home, "spool"),
        statePath: join(home, "state.json"),
        t3Bin: "fake-t3",
        t3Enabled: true,
        t3Projects: [],
        tokenPath: join(home, "token"),
      },
      {
        fetchFn: async (input, init) => {
          const url = new URL(String(input));
          const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
          if (typeof parsed.sent_at === "string") {
            assert.equal(typeof parsed.stream, "string");
            assert.equal(typeof parsed.seq, "number");
            postedOrders.push({
              path: url.pathname,
              seq: parsed.seq as number,
              stream: parsed.stream as string,
            });
          }
          return new Response("{}", { status: 200 });
        },
        queueOptions: {
          adapters: [
            {
              adapterName: "goccha-places",
              read: async (nowMs) => ({
                adapter: "goccha-places",
                jobs: [],
                lanes: [{ id: "long", reserved_slots: 0, running: 0, total_slots: 14, waiting: 0 }],
                observed_at: new Date(nowMs).toISOString(),
                source_id: "goccha-places",
                status: "ok",
                truncated: false,
              }),
              sourceId: "goccha-places",
            },
          ],
        },
        t3Options: {
          runner: async () => ({ code: 0, stderr: "", stdout: "[]", timedOut: false }),
        },
      },
    );
    writeFileSync(
      join(home, "spool", "sess-seq.jsonl"),
      `${JSON.stringify(envelope("ev-seq-1", "SessionStart", { session_id: "sess-seq" }))}\n`,
    );
    await daemon.flushAll();
    await daemon.heartbeat();
    await daemon.pollQueuesOnce();
    await daemon.pollT3Once();
    assert.equal(postedOrders.length, 4);
    assert.equal(new Set(postedOrders.map((p) => p.stream)).size, 1);
    assert.deepEqual(
      postedOrders.map((p) => p.seq),
      [1, 2, 3, 4],
    );
    assert.deepEqual(
      postedOrders.map((p) => p.path),
      ["/api/ingest", "/api/heartbeat", "/api/ingest/queues", "/api/ingest/t3"],
    );

    const backend = new SqlBoardBackend(sqlite);
    const service = new BoardService(backend);

    // 1. T3 replay after 61 s AND after 661 s (> 10 min) on same stream is dropped; another stream is accepted
    const postT3 = (
      state: "idle" | "running",
      obsMs: number,
      sentMs: number,
      recvMs: number,
      stream: string,
      seq: number,
    ) => {
      const obs = at(obsMs);
      const sent = at(sentMs);
      const recv = at(recvMs);
      const offsetMs = service.observeMachineClock("m-t3", sent, recv, { seq, stream });
      const parsed = parseT3IngestBody(
        {
          sent_at: sent,
          seq,
          source: { observed_at: obs, projects: [{ name: "p", project_id: "p-1" }], status: "ok" },
          stream,
          threads: [
            {
              project_id: "p-1",
              provider: "codex",
              state,
              thread_id: "th-seq",
              title: "Seq",
              updated_at: obs,
            },
          ],
        },
        "m-t3",
        recv,
        offsetMs,
      );
      return service.ingestT3(
        "m-t3",
        parsed.source,
        parsed.threads,
        parsed.rawTimesByThread,
        Boolean(parsed.skewed),
        parsed.postOrder,
      );
    };
    postT3("running", 0, 0, 0, "stream-1", 1);
    postT3("idle", 60_000, 60_000, 60_000, "stream-1", 2);
    assert.equal(service.listT3().threads[0]?.state, "idle");

    // Replay seq=1 after 61 s -> dropped
    assert.equal(postT3("running", 0, 0, 61_000, "stream-1", 1).changed, false);
    assert.equal(service.listT3().threads[0]?.state, "idle");
    // Replay seq=1 after 661 s (> 10 min) -> STILL dropped!
    assert.equal(postT3("running", 0, 0, 661_000, "stream-1", 1).changed, false);
    assert.equal(service.listT3().threads[0]?.state, "idle");
    // Another stream (daemon restarted) -> accepted!
    assert.equal(postT3("running", 662_000, 662_000, 662_000, "stream-2", 1).changed, true);
    assert.equal(service.listT3().threads[0]?.state, "running");
    assert.equal("_stream" in (service.listT3().sources[0] as object), false);
    assert.equal("_seq" in (service.listT3().sources[0] as object), false);

    // 1b. Queue snapshot replay after 61 s and 661 s on same stream is dropped; another stream is accepted
    const postQ = (
      running: number,
      obsMs: number,
      sentMs: number,
      recvMs: number,
      stream: string,
      seq: number,
    ) => {
      const obs = at(obsMs);
      const sent = at(sentMs);
      const recv = at(recvMs);
      const offsetMs = service.observeMachineClock("m-qseq", sent, recv, { seq, stream });
      return service.ingestQueues(
        "m-qseq",
        parseQueueIngestBody(
          {
            intervals: [],
            records: [],
            sent_at: sent,
            seq,
            snapshots: [
              {
                adapter: "goccha-places",
                jobs: [],
                lanes: [
                  {
                    id: "long",
                    reserved_slots: running * 5,
                    running,
                    total_slots: 14,
                    waiting: 0,
                  },
                ],
                observed_at: obs,
                source_id: "goccha-places",
                status: "ok",
                truncated: false,
              },
            ],
            stream,
          },
          "m-qseq",
          recv,
          offsetMs,
        ),
      );
    };
    postQ(1, 0, 0, 0, "q-stream-1", 1);
    postQ(0, 60_000, 60_000, 60_000, "q-stream-1", 2);
    assert.equal(service.listQueueSources()[0]?.lanes[0]?.running, 0);
    assert.equal(postQ(1, 0, 0, 61_000, "q-stream-1", 1).changed.length, 0);
    assert.equal(postQ(1, 0, 0, 661_000, "q-stream-1", 1).changed.length, 0);
    assert.equal(service.listQueueSources()[0]?.lanes[0]?.running, 0);
    assert.equal(postQ(1, 662_000, 662_000, 662_000, "q-stream-2", 1).changed.length, 1);
    assert.equal(service.listQueueSources()[0]?.lanes[0]?.running, 1);
    assert.equal("_stream" in (service.listQueueSources()[0] as object), false);
    assert.equal("_seq" in (service.listQueueSources()[0] as object), false);

    // 2. Clock +1 h and back with second run lasting 630 s -> saved duration is 630 s (not 4,230 s)
    const ONE_HOUR = 3_600_000;
    // Run 1 while machine clock is +1 h ahead
    service.ingest(
      "m-clock",
      [
        envelope("ck-1", "UserPromptSubmit", {
          occurred_at: at(ONE_HOUR),
          prompt: "Run 1",
          session_id: "sess-clock",
        }),
      ],
      at(0),
      at(ONE_HOUR),
      { seq: 1, stream: "stream-ck" },
    );
    service.ingest(
      "m-clock",
      [envelope("ck-2", "Stop", { occurred_at: at(ONE_HOUR + 5_000), session_id: "sess-clock" })],
      at(5_000),
      at(ONE_HOUR + 5_000),
      { seq: 2, stream: "stream-ck" },
    );
    // Clock steps back 1 h to real time; heartbeat sees it first, then Run 2 runs for 630 s
    service.heartbeat("m-clock", "0.2.0", 0, at(10_000), [], at(10_000), {
      seq: 3,
      stream: "stream-ck",
    });
    service.ingest(
      "m-clock",
      [
        envelope("ck-3", "UserPromptSubmit", {
          occurred_at: at(10_000),
          prompt: "Run 2",
          session_id: "sess-clock",
        }),
      ],
      at(10_000),
      at(10_000),
      { seq: 4, stream: "stream-ck" },
    );
    service.ingest(
      "m-clock",
      [envelope("ck-4", "Stop", { occurred_at: at(640_000), session_id: "sess-clock" })],
      at(640_000),
      at(640_000),
      { seq: 5, stream: "stream-ck" },
    );
    const runs = service.listRuns({ limit: 5, sessionId: "sess-clock" }).runs;
    const run2 = runs.find((r) => r.prompt === "Run 2");
    assert.ok(run2, "Run 2 must be saved after clock step back");
    assert.equal(Date.parse(run2.ended_at) - Date.parse(run2.started_at), 630_000);

    // The same with a child that waited before the clock went back
    const order = (seq: number) => ({ seq, stream: "stream-child" });
    const child = { agent_id: "sub-c", agent_type: "worker", session_id: "sess-child" };
    const send = (seq: number, ahead: number, ms: number, ...list: ReturnType<typeof envelope>[]) =>
      service.ingest("m-child", list, at(ms), at(ahead + ms), order(seq));
    send(
      1,
      ONE_HOUR,
      1_000,
      envelope("cc-1", "UserPromptSubmit", {
        occurred_at: at(ONE_HOUR),
        prompt: "Run 1",
        session_id: "sess-child",
      }),
      envelope("cc-2", "SubagentStart", { ...child, occurred_at: at(ONE_HOUR + 500) }),
      envelope("cc-3", "PermissionRequest", {
        ...child,
        occurred_at: at(ONE_HOUR + 1_000),
        tool_name: "Bash",
      }),
    );
    assert.equal(service.getSession("sess-child")?.attention, "needs_approval");
    send(
      2,
      0,
      10_000,
      envelope("cc-4", "UserPromptSubmit", {
        occurred_at: at(10_000),
        prompt: "Run 2",
        session_id: "sess-child",
      }),
    );
    send(3, 0, 20_000, envelope("cc-5", "SubagentStop", { ...child, occurred_at: at(20_000) }));
    assert.equal(service.getSession("sess-child")?.subagents[0]?.status, "stopped");
    assert.equal(service.getSession("sess-child")?.attention, "none");

    // The child is the first to be heard on the new clock, and an older wait of it comes late.
    const kid = { agent_id: "sub-d", agent_type: "worker", session_id: "sess-first" };
    const to = (seq: number, ahead: number, ms: number, event: EventEnvelope) =>
      service.ingest("m-first", [event], at(ms), at(ahead + ms), {
        seq,
        stream: "stream-first",
      });
    const prompt = (id: string, ms: number) =>
      envelope(id, "UserPromptSubmit", {
        occurred_at: at(ms),
        prompt: id,
        session_id: "sess-first",
      });
    const waits = (id: string, ms: number) =>
      envelope(id, "PermissionRequest", { ...kid, occurred_at: at(ms), tool_name: "Bash" });
    to(1, ONE_HOUR, 1_000, prompt("cf-1", ONE_HOUR));
    to(2, ONE_HOUR, 2_000, waits("cf-2", ONE_HOUR + 2_000));
    to(3, 0, 20_000, envelope("cf-3", "SubagentStop", { ...kid, occurred_at: at(20_000) }));
    to(4, 0, 21_000, prompt("cf-4", 21_000));
    to(5, 0, 22_000, waits("cf-5", 15_000));
    assert.equal(service.getSession("sess-first")?.subagents[0]?.status, "stopped");
    assert.equal(service.getSession("sess-first")?.attention, "none");

    // A heartbeat overtakes the first Stop after the clock went back, and a wait from before that
    // comes last of all. The board restarts in between.
    for (const restart of [false, true]) {
      const id = `sess-late-${restart}`;
      let board = new BoardService(new SqlBoardBackend(sqlite));
      const order2 = (seq: number) => ({ seq, stream: id });
      const post = (seq: number, sent: number, received: number, event: EventEnvelope) =>
        board.ingest(id, [event], at(received), at(sent), order2(seq));
      const main = (name: string, event: EventEnvelope["event_name"], ms: number, extra = {}) =>
        envelope(`${id}-${name}`, event, { occurred_at: at(ms), session_id: id, ...extra });
      const reopen = () => {
        if (restart) board = new BoardService(new SqlBoardBackend(sqlite));
      };
      post(1, ONE_HOUR, 0, main("a", "UserPromptSubmit", ONE_HOUR, { prompt: "Go" }));
      board.heartbeat(id, "0.2.0", 0, at(21_000), [], at(21_000), order2(5));
      reopen();
      post(4, 20_000, 22_000, main("b", "Stop", 20_000));
      const ended = board.getSession(id);
      assert.equal(ended?.activity, "idle");
      assert.equal(ended?.run, null);
      assert.equal(ended?.last_run?.started_at, at(0));
      assert.equal(ended?.last_run?.ended_at, at(20_000));
      reopen();
      // Sent 5 s and 10 s after the prompt by the old clock.
      const wait = { tool_name: "Bash" };
      post(2, ONE_HOUR + 5_000, 23_000, main("c", "PermissionRequest", ONE_HOUR + 5_000, wait));
      const kid2 = { ...wait, agent_id: "sub-l", agent_type: "worker" };
      post(3, ONE_HOUR + 10_000, 24_000, main("d", "PreToolUse", ONE_HOUR + 10_000, kid2));
      const late = board.getSession(id);
      assert.equal(late?.attention, "none");
      assert.equal(late?.activity, "idle");
      // The child was not heard since. Its time is read with the offset of the old clock.
      assert.equal(late?.subagents[0]?.last_event_at, at(10_000));
      post(6, 30_000, 30_000, main("e", "UserPromptSubmit", 30_000, { prompt: "Next" }));
      assert.equal(board.getSession(id)?.activity, "running");
      post(7, 40_000, 40_000, main("f", "SubagentStop", 40_000, kid2));
      assert.equal(board.getSession(id)?.subagents[0]?.status, "stopped");
    }

    // One report carries an event from before the clock went back and one from after it.
    const mixed = (name: string, event: EventEnvelope["event_name"], ms: number, extra = {}) =>
      envelope(`mix-${name}`, event, { occurred_at: at(ms), session_id: "sess-mix", ...extra });
    const report = (seq: number, sent: number, received: number, ...list: EventEnvelope[]) =>
      service.ingest("m-mix", list, at(received), at(sent), { seq, stream: "stream-mix" });
    report(1, ONE_HOUR, 0, mixed("a", "UserPromptSubmit", ONE_HOUR, { prompt: "One" }));
    service.heartbeat("m-mix", "0.2.0", 0, at(11_000), [], at(11_000), {
      seq: 2,
      stream: "stream-mix",
    });
    report(
      3,
      12_000,
      12_000,
      mixed("k", "SubagentStart", ONE_HOUR + 4_000, { agent_id: "sub-m", agent_type: "worker" }),
      mixed("b", "PreToolUse", ONE_HOUR + 5_000, { tool_name: "Bash" }),
      mixed("c", "Stop", 11_500),
    );
    const stopped = service.getSession("sess-mix");
    assert.equal(stopped?.activity, "idle");
    assert.equal(stopped?.last_tool, "Bash");
    assert.equal(stopped?.subagents[0]?.started_at, at(4_000));
    assert.equal(stopped?.last_run?.ended_at, at(11_500));
    report(
      4,
      31_000,
      31_000,
      mixed("d", "UserPromptSubmit", 30_000, { prompt: "Two" }),
      mixed("e", "PermissionRequest", ONE_HOUR + 9_000, { tool_name: "Bash" }),
    );
    const second = service.getSession("sess-mix");
    assert.equal(second?.run?.started_at, at(30_000));
    assert.equal(second?.attention, "none");

    // 3. Reopen of the store after window rotation at 360 s gives the exact same offset at 660 s
    const contService = new BoardService(new MemoryBoardBackend());
    for (const svc of [service, contService]) {
      svc.observeMachineClock("m-rot", at(0), at(0), { seq: 1, stream: "s-rot" });
      svc.observeMachineClock("m-rot", at(360_000), at(360_000), { seq: 2, stream: "s-rot" });
    }
    const reopened = new BoardService(new SqlBoardBackend(sqlite));
    // Delayed POST at 660 s (sent_at = 360 s -> 300 s network delay, not a clock step-back) keeps offset 0
    const contOffset = contService.observeMachineClock("m-rot", at(360_000), at(660_000), {
      seq: 3,
      stream: "s-rot",
    });
    const reopenedOffset = reopened.observeMachineClock("m-rot", at(360_000), at(660_000), {
      seq: 3,
      stream: "s-rot",
    });
    assert.equal(contOffset, 0);
    assert.equal(reopenedOffset, 0);
    // Also test legacy sender without seq (repro: 0s -> 360s -> reopen -> 660s with 610s delay)
    const legacyCont = new BoardService(new MemoryBoardBackend());
    service.observeMachineClock("m-rot-legacy", at(0), at(0));
    service.observeMachineClock("m-rot-legacy", at(360_000), at(360_000));
    legacyCont.observeMachineClock("m-rot-legacy", at(0), at(0));
    legacyCont.observeMachineClock("m-rot-legacy", at(360_000), at(360_000));
    const reopenedLegacy = new BoardService(new SqlBoardBackend(sqlite));
    const legContOff = legacyCont.observeMachineClock("m-rot-legacy", at(50_000), at(660_000));
    const legReopenOff = reopenedLegacy.observeMachineClock(
      "m-rot-legacy",
      at(50_000),
      at(660_000),
    );
    assert.equal(legContOff, 0);
    assert.equal(legReopenOff, 0);

    // 4. Late POST (lower seq with old sent_at=5s) after Stop at 20s must NOT revive parent or child wait
    service.ingest(
      "m-late",
      [
        envelope("lw-0", "UserPromptSubmit", {
          occurred_at: at(0),
          prompt: "Work",
          session_id: "sess-late-wait",
        }),
        envelope("lw-1", "SubagentStart", {
          agent_id: "sub-k",
          agent_type: "worker",
          occurred_at: at(2_000),
          session_id: "sess-late-wait",
        }),
      ],
      at(2_000),
      at(2_000),
      { seq: 1, stream: "s-late" },
    );
    service.ingest(
      "m-late",
      [
        envelope("lw-2", "Stop", {
          background_tasks: [],
          occurred_at: at(20_000),
          session_id: "sess-late-wait",
        }),
      ],
      at(20_000),
      at(20_000),
      { seq: 3, stream: "s-late" },
    );
    // Late POST seq=2 built at t=5s arrives at t=30s with PermissionRequest for parent AND known child
    service.ingest(
      "m-late",
      [
        envelope("lw-3", "PermissionRequest", {
          occurred_at: at(5_000),
          session_id: "sess-late-wait",
          tool_name: "Bash",
        }),
        envelope("lw-4", "PermissionRequest", {
          agent_id: "sub-k",
          occurred_at: at(5_000),
          session_id: "sess-late-wait",
          tool_name: "Bash",
        }),
      ],
      at(30_000),
      at(5_000),
      { seq: 2, stream: "s-late" },
    );
    const lateRow = service.getSession("sess-late-wait");
    assert.equal(lateRow?.attention, "none");
    assert.deepEqual(lateRow?.waiters, []);
    assert.equal(lateRow?.subagents[0]?.status, "stopped");
  } finally {
    sqlite.close();
    rmSync(home, { force: true, recursive: true });
  }
});

test("a heartbeat that arrives after a newer one does not bring its old state back", () => {
  const service = new BoardService(new MemoryBoardBackend());
  const beat = (seq: number, spool: number, sent: number, received: number) =>
    service.heartbeat("machine-a", "0.2.0", spool, at(received), spool ? [] : ["t3"], at(sent), {
      seq,
      stream: "s",
    });
  beat(1, 19, 0, 0);
  beat(3, 0, 10_000, 10_000);
  assert.deepEqual(beat(2, 19, 5_000, 12_000).machineTransitions, []);
  assert.equal(service.listMachines()[0]?.spool_depth, 0);
  assert.deepEqual(service.listMachines()[0]?.features, ["t3"]);
});

test("a heartbeat soon after a delayed one still keeps its order over a restart", () => {
  const sqlite = createSqliteStorage();
  try {
    const beat = (seq: number, spool: number, sent: number, received: number) =>
      new BoardService(new SqlBoardBackend(sqlite)).heartbeat(
        "machine-a",
        "0.2.0",
        spool,
        at(received),
        [],
        at(sent),
        { seq, stream: "s" },
      );
    beat(1, 0, 0, 0);
    beat(2, 0, 60_000, 160_000);
    beat(4, 0, 180_000, 180_000);
    assert.deepEqual(beat(3, 19, 120_000, 200_000).machineTransitions, []);
    assert.equal(new SqlBoardBackend(sqlite).getMachine("machine-a")?.spool_depth, 0);
  } finally {
    sqlite.close();
  }
});

test("the order of heartbeats survives a restart and is not mixed with other reports", () => {
  const sqlite = createSqliteStorage();
  try {
    let service = new BoardService(new SqlBoardBackend(sqlite));
    const order = (seq: number) => ({ seq, stream: "s" });
    const beat = (seq: number, spool: number, ms: number) => {
      service.heartbeat("machine-a", "0.2.0", spool, at(ms), [], at(ms), order(seq));
      return service.listMachines()[0]?.spool_depth;
    };
    assert.equal(beat(1, 19, 0), 19);
    assert.equal(beat(3, 0, 10_000), 0);
    service = new BoardService(new SqlBoardBackend(sqlite));
    assert.equal(beat(2, 19, 11_000), 0);
    assert.equal(JSON.stringify(service.listMachines()).includes("_order"), false);
    // Events with a higher number arrived first. They say nothing about the spool.
    assert.equal(beat(4, 7, 20_000), 7);
    service.ingest("machine-a", [envelope("ho-1", "Stop")], at(30_000), at(30_000), order(6));
    assert.equal(beat(5, 0, 31_000), 0);
  } finally {
    sqlite.close();
  }
});

// Review Item 8 (P3): heartbeat with empty <-> non-empty spool change is not throttled,
// so reconnecting clients immediately see the updated spool_depth.
test("heartbeat with spool empty <-> non-empty transition is persisted without throttling so reconnects see updated depth", async () => {
  const sqlite = createSqliteStorage();
  try {
    const pushed: Array<Record<string, unknown>> = [];
    const fakeSocket = {
      close() {
        return;
      },
      send(data: string) {
        pushed.push(JSON.parse(data) as Record<string, unknown>);
      },
    } as unknown as WebSocket;

    const doInstance = new BoardDurableObject({
      acceptWebSocket() {
        return;
      },
      getWebSockets() {
        return [fakeSocket];
      },
      storage: { sql: sqlite },
    });

    const postHb = (spoolDepth: number) =>
      doInstance.fetch(
        new Request("https://board.internal/internal/heartbeat", {
          body: JSON.stringify({
            features: [],
            machine_id: "machine-spool",
            sender_version: "0.2.0",
            spool_depth: spoolDepth,
          }),
          method: "POST",
        }),
      );

    // 1. Initial heartbeat with 19 unsent lines -> broadcasts online with spool_depth=19
    await postHb(19);
    assert.equal(pushed.length, 1);
    assert.equal((pushed[0]?.machine as { spool_depth: number }).spool_depth, 19);

    // 2. Immediate heartbeat with spool_depth=0 -> NOT throttled, persisted in SQLite, broadcasts 0
    const r2 = await postHb(0);
    const body2 = (await r2.json()) as { throttled: boolean };
    assert.equal(body2.throttled, false);
    assert.equal(pushed.length, 2);
    assert.equal(pushed[1]?.type, "machine");
    assert.equal((pushed[1]?.machine as { spool_depth: number }).spool_depth, 0);

    // Reconnecting client (resync / machines / reopened SQLite) immediately sees spool_depth=0
    const machinesRes = await doInstance.fetch(
      new Request("https://board.internal/internal/machines"),
    );
    const machinesBody = (await machinesRes.json()) as { machines: Array<{ spool_depth: number }> };
    assert.equal(machinesBody.machines[0]?.spool_depth, 0);
    assert.equal(new SqlBoardBackend(sqlite).getMachine("machine-spool")?.spool_depth, 0);

    // 3. Repeated immediate heartbeat with spool_depth=0 -> throttled, no duplicate broadcast
    const r3 = await postHb(0);
    assert.equal(((await r3.json()) as { throttled: boolean }).throttled, true);
    assert.equal(pushed.length, 2);

    // 4. Immediate heartbeat back to non-empty (spool_depth=5) -> NOT throttled, persisted, broadcasts 5
    const r4 = await postHb(5);
    assert.equal(((await r4.json()) as { throttled: boolean }).throttled, false);
    assert.equal(pushed.length, 3);
    assert.equal((pushed[2]?.machine as { spool_depth: number }).spool_depth, 5);
    assert.equal(new SqlBoardBackend(sqlite).getMachine("machine-spool")?.spool_depth, 5);

    // 5. Immediate non-empty -> non-empty (spool_depth=7) -> throttled, no broadcast
    const r5 = await postHb(7);
    assert.equal(((await r5.json()) as { throttled: boolean }).throttled, true);
    assert.equal(pushed.length, 3);
  } finally {
    sqlite.close();
  }
});

// Review Item 2 (P2): real DaemonRunner slow T3/queue poll with a Stop in between must NOT trigger a clock step-back.
test("real DaemonRunner slow T3 and queue reads with a Stop in between use body-build sent_at and raise no clock change", async () => {
  const sqlite = createSqliteStorage();
  const home = mkdtempSync(join(tmpdir(), "agent-board-item2-"));
  try {
    writeFileSync(join(home, "token"), "tok");
    mkdirSync(join(home, "spool"), { recursive: true });
    const doInstance = new BoardDurableObject({
      acceptWebSocket() {
        return;
      },
      getWebSockets() {
        return [];
      },
      storage: { sql: sqlite },
    });

    const recordedPosts: Array<{ observedAt?: string; path: string; sentAt: string; seq: number }> =
      [];
    const routeToDo: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const mappedPath =
        url.pathname === "/api/ingest"
          ? "/internal/ingest"
          : url.pathname === "/api/heartbeat"
            ? "/internal/heartbeat"
            : url.pathname === "/api/ingest/t3"
              ? "/internal/t3"
              : url.pathname === "/api/ingest/queues"
                ? "/internal/queues"
                : url.pathname;
      if (typeof body.sent_at === "string" && typeof body.seq === "number") {
        const obs =
          mappedPath === "/internal/t3"
            ? ((body.source as { observed_at?: string } | undefined)?.observed_at ?? undefined)
            : mappedPath === "/internal/queues"
              ? ((body.snapshots as Array<{ observed_at?: string }> | undefined)?.[0]
                  ?.observed_at ?? undefined)
              : undefined;
        recordedPosts.push({
          ...(obs ? { observedAt: obs } : {}),
          path: mappedPath,
          sentAt: body.sent_at,
          seq: body.seq,
        });
      }
      return doInstance.fetch(
        new Request(`https://board.internal${mappedPath}`, {
          body: JSON.stringify({ ...body, machine_id: "machine-slow" }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );
    };

    let releaseReads!: () => void;
    let t3Started!: () => void;
    let queueStarted!: () => void;
    const t3Ready = new Promise<void>((resolve) => {
      t3Started = resolve;
    });
    const queueReady = new Promise<void>((resolve) => {
      queueStarted = resolve;
    });
    const readsGate = new Promise<void>((resolve) => {
      releaseReads = resolve;
    });

    const daemon = new DaemonRunner(
      {
        configPath: join(home, "config.json"),
        dialogueEnabled: true,
        endpoint: "https://board.invalid",
        githubEnabled: false,
        home,
        machineId: "machine-slow",
        queues: [],
        spoolDir: join(home, "spool"),
        statePath: join(home, "state.json"),
        t3Bin: "fake-t3",
        t3Enabled: true,
        t3Projects: ["/example/demo"],
        tokenPath: join(home, "token"),
      },
      {
        fetchFn: routeToDo,
        queueOptions: {
          adapters: [
            {
              adapterName: "goccha-places",
              read: async (nowMs) => {
                queueStarted();
                await readsGate;
                return {
                  adapter: "goccha-places",
                  jobs: [],
                  lanes: [
                    { id: "long", reserved_slots: 0, running: 0, total_slots: 14, waiting: 0 },
                  ],
                  observed_at: new Date(nowMs).toISOString(),
                  source_id: "goccha-places",
                  status: "ok",
                  truncated: false,
                };
              },
              sourceId: "goccha-places",
            },
          ],
        },
        t3Options: {
          runner: async () => {
            t3Started();
            await readsGate;
            return { code: 0, stderr: "", stdout: "[]", timedOut: false };
          },
        },
      },
    );

    const t0 = new Date().toISOString();
    await daemon.heartbeat();
    writeFileSync(
      join(home, "spool", "sess-slow.jsonl"),
      `${JSON.stringify(
        envelope("sl-1", "UserPromptSubmit", {
          occurred_at: t0,
          prompt: "Work",
          session_id: "sess-slow",
        }),
      )}\n${JSON.stringify(
        envelope("sl-2", "PermissionRequest", {
          occurred_at: t0,
          session_id: "sess-slow",
          tool_name: "Bash",
        }),
      )}\n`,
    );
    await daemon.flushAll();

    // Start slow T3 and queue polls WITHOUT explicit nowMs (real production call path)
    const t3Poll = daemon.pollT3Once();
    const queuePoll = daemon.pollQueuesOnce();
    await Promise.all([t3Ready, queueReady]);

    // Wait >1,000 ms (past CLOCK_STEP_BACK_TOLERANCE_MS), then flush Stop while reads are still running
    await new Promise((resolve) => setTimeout(resolve, 1_150));
    const tStop = new Date().toISOString();
    writeFileSync(
      join(home, "spool", "sess-slow.jsonl"),
      `${JSON.stringify(
        envelope("sl-3", "Stop", {
          background_tasks: [],
          occurred_at: tStop,
          session_id: "sess-slow",
        }),
      )}\n`,
    );
    await daemon.flushAll();

    // Release slow reads; their POST bodies must take sent_at NOW (>= Stop's sent_at), while keeping observed_at at poll start
    releaseReads();
    await Promise.all([t3Poll, queuePoll]);

    const t3Post = recordedPosts.find((p) => p.path === "/internal/t3");
    const queuePost = recordedPosts.find((p) => p.path === "/internal/queues");
    const stopPost = recordedPosts.filter((p) => p.path === "/internal/ingest").at(-1);
    assert.ok(t3Post?.observedAt && queuePost?.observedAt && stopPost);
    assert.ok(Date.parse(t3Post.sentAt) >= Date.parse(stopPost.sentAt));
    assert.ok(Date.parse(queuePost.sentAt) >= Date.parse(stopPost.sentAt));
    assert.ok(Date.parse(t3Post.observedAt) < Date.parse(t3Post.sentAt) - 500);
    assert.ok(Date.parse(queuePost.observedAt) < Date.parse(queuePost.sentAt) - 500);

    // Verify clock_epoch stayed 0 (no false clock step-back!)
    const clockRow = sqlite
      .exec<{ row_json: string }>(
        "SELECT row_json FROM machine_clocks WHERE machine_id = ?",
        "machine-slow",
      )
      .toArray()[0];
    assert.ok(clockRow);
    const clockState = JSON.parse(clockRow.row_json) as { clock_epoch?: number };
    assert.equal(clockState.clock_epoch ?? 0, 0);

    // Replaying an older PermissionRequest after the slow reads must NOT revive the cleared wait
    writeFileSync(
      join(home, "spool", "sess-slow.jsonl"),
      `${JSON.stringify(
        envelope("sl-4", "PermissionRequest", {
          occurred_at: t0,
          session_id: "sess-slow",
          tool_name: "Bash",
        }),
      )}\n`,
    );
    await daemon.flushAll();
    const sess = new SqlBoardBackend(sqlite).getSession("sess-slow");
    assert.equal(sess?.attention, "none");
    assert.deepEqual(sess?.waiters, []);
  } finally {
    sqlite.close();
    rmSync(home, { force: true, recursive: true });
  }
});

// Review Item 3 (P2): cross-stream snapshots keep order by aligned observation time on Memory and SQLite.
test("older T3 and queue snapshots from a different stream are dropped by aligned observation time, including across SQLite reopen", () => {
  const sqlite = createSqliteStorage();
  try {
    for (const makeService of [
      () => new BoardService(new MemoryBoardBackend()),
      () => new BoardService(new SqlBoardBackend(sqlite)),
    ]) {
      const service = makeService();
      const postT3 = (
        state: "idle" | "running",
        obsMs: number,
        stream: string,
        seq: number,
        svc = service,
      ) => {
        const obs = at(obsMs);
        const offsetMs = svc.observeMachineClock("m-xstream-t3", obs, obs, { seq, stream });
        const parsed = parseT3IngestBody(
          {
            sent_at: obs,
            seq,
            source: {
              observed_at: obs,
              projects: [{ name: "p", project_id: "p-1" }],
              status: "ok",
            },
            stream,
            threads: [
              {
                project_id: "p-1",
                provider: "codex",
                state,
                thread_id: "th-xs",
                title: "Cross-stream",
                updated_at: at(60_000),
              },
            ],
          },
          "m-xstream-t3",
          obs,
          offsetMs,
        );
        return svc.ingestT3(
          "m-xstream-t3",
          parsed.source,
          parsed.threads,
          parsed.rawTimesByThread,
          Boolean(parsed.skewed),
          parsed.postOrder,
        );
      };

      assert.equal(postT3("idle", 60_000, "stream-A", 1).changed, true);
      assert.equal(postT3("idle", 662_000, "stream-B", 1).observed?.observed_at, at(662_000));
      // Delayed older observation from stream-A (650s < 662s) MUST be dropped
      const staleCross = postT3("running", 650_000, "stream-A", 2);
      assert.equal(staleCross.changed, false);
      assert.equal(staleCross.observed, null);
      assert.equal(service.listT3().threads[0]?.state, "idle");
      assert.equal(service.listT3().sources[0]?.observed_at, at(662_000));

      // Queue cross-stream ordering: A@60s (0) -> B@662s (0) -> A@650s (1) dropped
      const postQ = (
        running: number,
        obsMs: number,
        stream: string,
        seq: number,
        svc = service,
      ) => {
        const obs = at(obsMs);
        const offsetMs = svc.observeMachineClock("m-xstream-q", obs, obs, { seq, stream });
        return svc.ingestQueues(
          "m-xstream-q",
          parseQueueIngestBody(
            {
              intervals: [],
              records: [],
              sent_at: obs,
              seq,
              snapshots: [
                {
                  adapter: "goccha-places",
                  jobs: [],
                  lanes: [
                    {
                      id: "long",
                      reserved_slots: running * 4,
                      running,
                      total_slots: 14,
                      waiting: 0,
                    },
                  ],
                  observed_at: obs,
                  source_id: "goccha-places",
                  status: "ok",
                  truncated: false,
                },
              ],
              stream,
            },
            "m-xstream-q",
            obs,
            offsetMs,
          ),
        );
      };

      assert.equal(postQ(0, 60_000, "q-A", 1).changed.length, 1);
      assert.equal(postQ(0, 662_000, "q-B", 1).observed[0]?.observed_at, at(662_000));
      const staleQ = postQ(1, 650_000, "q-A", 2);
      assert.equal(staleQ.changed.length, 0);
      assert.equal(staleQ.observed.length, 0);
      assert.equal(service.listQueueSources()[0]?.lanes[0]?.running, 0);
      assert.equal(service.listQueueSources()[0]?.observed_at, at(662_000));

      // Newer observation from stream-A (700s > 662s) IS accepted
      assert.equal(postT3("running", 700_000, "stream-A", 3).changed, true);
      assert.equal(service.listT3().threads[0]?.state, "running");
    }

    // Reopen SQLite and verify older cross-stream observation is STILL dropped
    const reopened = new BoardService(new SqlBoardBackend(sqlite));
    const staleAfterReopen = parseT3IngestBody(
      {
        sent_at: at(680_000),
        seq: 1,
        source: {
          observed_at: at(680_000),
          projects: [{ name: "p", project_id: "p-1" }],
          status: "ok",
        },
        stream: "stream-C",
        threads: [
          {
            project_id: "p-1",
            provider: "codex",
            state: "idle",
            thread_id: "th-xs",
            title: "Cross-stream",
            updated_at: at(680_000),
          },
        ],
      },
      "m-xstream-t3",
      at(680_000),
      0,
    );
    const out = reopened.ingestT3(
      "m-xstream-t3",
      staleAfterReopen.source,
      staleAfterReopen.threads,
      staleAfterReopen.rawTimesByThread,
      false,
      staleAfterReopen.postOrder,
    );
    assert.equal(out.changed, false);
    assert.equal(reopened.listT3().threads[0]?.state, "running");
  } finally {
    sqlite.close();
  }
});

// Review Item 5(b) (P2): advancing only subagents_cleared_at persists without broadcast so delayed subagent waits stay blocked.
test("repeated zero-subagent Stop within write throttle persists advanced subagents_cleared_at without broadcasting", () => {
  const sqlite = createSqliteStorage();
  try {
    const service = new BoardService(new SqlBoardBackend(sqlite));
    service.ingest(
      "m-clear",
      [
        envelope("cl-0", "UserPromptSubmit", {
          occurred_at: at(0),
          prompt: "Run",
          session_id: "sess-clear-persist",
        }),
      ],
      at(0),
      at(0),
    );
    const firstStop = service.ingest(
      "m-clear",
      [
        envelope("cl-1", "Stop", {
          background_tasks: [],
          occurred_at: at(1_000),
          session_id: "sess-clear-persist",
        }),
      ],
      at(1_000),
      at(1_000),
    );
    assert.equal(firstStop.changed.length, 1);
    const seqAfterFirstStop = firstStop.changed[0]?.board_seq;

    // Second Stop(0 subagents) at t=10s (within 30s throttle): only subagents_cleared_at moves forward
    const secondStop = service.ingest(
      "m-clear",
      [
        envelope("cl-2", "Stop", {
          background_tasks: [],
          occurred_at: at(10_000),
          session_id: "sess-clear-persist",
        }),
      ],
      at(10_000),
      at(10_000),
    );
    assert.equal(secondStop.changed.length, 0, "must persist without broadcasting");

    // Reopen SQLite to confirm subagents_cleared_at=10s was persisted without advancing board_seq
    const reopened = new BoardService(new SqlBoardBackend(sqlite));
    const stored = reopened.getSession("sess-clear-persist");
    assert.equal(stored?.board_seq, seqAfterFirstStop);
    assert.equal(stored?.subagents_cleared_at, at(10_000));

    // Delayed PermissionRequest from t=5s for an unknown subagent arriving at t=12s MUST be blocked
    const lateUnknown = reopened.ingest(
      "m-clear",
      [
        envelope("cl-3", "PermissionRequest", {
          agent_id: "sub-late-unknown",
          occurred_at: at(5_000),
          session_id: "sess-clear-persist",
          tool_name: "Bash",
        }),
      ],
      at(12_000),
      at(12_000),
    );
    assert.equal(lateUnknown.changed.length, 0);
    const finalRow = reopened.getSession("sess-clear-persist");
    assert.equal(finalRow?.attention, "none");
    assert.deepEqual(finalRow?.waiters, []);
    assert.equal(finalRow?.subagents.length, 0);
  } finally {
    sqlite.close();
  }
});

// Review Item 7 (P2): 25 h sleep where Worker already expired the T3 instruction (HTTP 409) runs CLI 0 times
// and settles locally without further reports; 5xx/network/429 keeps today's behaviour.
test("definitive 4xx refusal (25h sleep HTTP 409) on pre-CLI running report skips CLI and settles locally, while 5xx/network keeps running", async () => {
  const sqlite = createSqliteStorage();
  const home = mkdtempSync(join(tmpdir(), "agent-board-item7-"));
  try {
    writeFileSync(join(home, "token"), "tok");
    mkdirSync(join(home, "spool"), { recursive: true });
    const service = new BoardService(new SqlBoardBackend(sqlite));
    const t0 = Date.parse("2026-06-01T00:00:00.000Z");
    const iso = (offsetMs: number) => new Date(t0 + offsetMs).toISOString();

    service.heartbeat("machine-sleep", "0.2.0", 0, iso(0), ["t3"], iso(0));
    const t3Seed = parseT3IngestBody(
      {
        sent_at: iso(0),
        source: { observed_at: iso(0), projects: [{ name: "p", project_id: "p-1" }], status: "ok" },
        threads: [
          {
            project_id: "p-1",
            provider: "codex",
            state: "idle",
            thread_id: "th-sleep",
            title: "Sleep",
            updated_at: iso(0),
          },
        ],
      },
      "machine-sleep",
      iso(0),
    );
    service.ingestT3("machine-sleep", t3Seed.source, t3Seed.threads, t3Seed.rawTimesByThread);

    const created = service.createT3Message("machine-sleep", "th-sleep", "wake up", iso(1_000));
    const offered = service.offerCommands("machine-sleep", iso(2_000));
    assert.equal(offered.length, 1);

    // 25 hours pass while machine is asleep; Worker sweeps and expires the offered command
    const after25h = iso(25 * 60 * 60 * 1000);
    const swept = service.sweepDialogueDeadlines(after25h);
    assert.equal(
      swept.some((m) => m.message_id === created.message_id && m.status === "expired"),
      true,
    );

    const reportCalls: Array<{ status: number; body: Record<string, unknown> }> = [];
    let cliCalls = 0;
    const cfg = {
      configPath: join(home, "config.json"),
      dialogueEnabled: true,
      endpoint: "https://board.invalid",
      githubEnabled: false,
      home,
      machineId: "machine-sleep",
      queues: [],
      spoolDir: join(home, "spool"),
      statePath: join(home, "state.json"),
      t3Bin: "fake-t3",
      t3Enabled: true,
      t3Projects: [],
      tokenPath: join(home, "token"),
    };
    const daemon = new DaemonRunner(cfg, {
      fetchFn: async (input, init) => {
        const url = new URL(String(input));
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const match = url.pathname.match(/^\/api\/commands\/([^/]+)\/result$/);
        if (match) {
          try {
            service.reportResult(
              "machine-sleep",
              decodeURIComponent(match[1] as string),
              body as unknown as Parameters<BoardService["reportResult"]>[2],
              after25h,
            );
            reportCalls.push({ body, status: 200 });
            return new Response("{}", { status: 200 });
          } catch (err) {
            const status = err instanceof Error && err.message === "invalid transition" ? 409 : 400;
            reportCalls.push({ body, status });
            return new Response(JSON.stringify({ error: String(err) }), { status });
          }
        }
        return new Response("{}", { status: 200 });
      },
      t3Options: {
        runner: async () => {
          cliCalls += 1;
          return {
            code: 0,
            stderr: "",
            stdout: JSON.stringify({
              delivery: "started",
              runId: "run-never",
              threadId: "th-sleep",
            }),
            timedOut: false,
          };
        },
      },
    });

    // Machine wakes up and processes the command it had received before sleeping
    await daemon.processCommands(offered);
    assert.equal(cliCalls, 0, "expired command refused with 409 must NEVER start the T3 CLI");
    assert.equal(reportCalls.length, 1, "must settle locally without any further report");
    assert.equal(reportCalls[0]?.status, 409);
    assert.equal(service.listThread(created.thread_id, 10)[0]?.status, "expired");

    // Verify local record is settled on disk
    const runFiles = readdirSync(join(home, "t3-runs")).filter((f) => f.endsWith(".json"));
    assert.equal(runFiles.length, 1);
    const saved = JSON.parse(
      readFileSync(join(home, "t3-runs", runFiles[0] as string), "utf8"),
    ) as {
      accepted: boolean;
      settled?: boolean;
    };
    assert.equal(saved.accepted, false);
    assert.equal(saved.settled, true);

    // Asleep between the question and the answer, and still without a network after waking up
    const offline = new DaemonRunner(cfg, {
      fetchFn: async () => {
        throw new Error("offline");
      },
      t3Options: {
        runner: async () => {
          cliCalls += 1;
          const thread = { latestRunId: "r-0", status: "completed" };
          return { code: 0, stderr: "", stdout: JSON.stringify({ thread }), timedOut: false };
        },
      },
    });
    await offline.processCommands(
      [{ body: "late", kind: "t3_send", message_id: "msg-late", thread_id: "th-sleep" }],
      Date.now() - 25 * 3_600_000,
    );
    assert.equal(cliCalls, 1, "one read of the thread, no send");
    const late = readdirSync(join(home, "t3-runs"))
      .map((file) => readFileSync(join(home, "t3-runs", file), "utf8"))
      .find((text) => text.includes("msg-late"));
    assert.match(late ?? "", /not_sent/u);

    // Retryable statuses (503, 429, network error) keep today's behaviour and STILL run the CLI
    for (const [idx, mode] of (["503", "429", "network"] as const).entries()) {
      let sendsForMode = 0;
      const modeDaemon = new DaemonRunner(cfg, {
        fetchFn: async (input) => {
          const url = new URL(String(input));
          if (url.pathname.includes("/result")) {
            if (mode === "network") throw new Error("offline");
            return new Response("{}", { status: Number(mode) });
          }
          return new Response("{}", { status: 200 });
        },
        t3Options: {
          runner: async (_bin, args) => {
            if (args[1] === "send") {
              sendsForMode += 1;
              return {
                code: 0,
                stderr: "",
                stdout: JSON.stringify({
                  delivery: "started",
                  runId: `r-${idx}`,
                  threadId: "th-sleep",
                }),
                timedOut: false,
              };
            }
            return {
              code: 0,
              stderr: "",
              stdout: JSON.stringify({
                messages: [],
                thread: {
                  activeRunId: null,
                  latestRunId: "r-0",
                  projectId: "p-1",
                  status: "completed",
                  threadId: "th-sleep",
                },
              }),
              timedOut: false,
            };
          },
        },
      });
      await modeDaemon.processCommands([
        {
          body: `retry-${mode}`,
          kind: "t3_send",
          message_id: `msg-retry-${mode}`,
          thread_id: "th-sleep",
        },
      ]);
      assert.equal(sendsForMode, 1, `pre-CLI ${mode} must keep today's behaviour and start CLI`);
    }
  } finally {
    sqlite.close();
    rmSync(home, { force: true, recursive: true });
  }
});
