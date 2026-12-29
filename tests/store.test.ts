import assert from "node:assert/strict";
import test from "node:test";
import type { EventEnvelope } from "../src/shared/envelope.js";
import { BoardDurableObject } from "../src/worker/board-do.js";
import { BoardService, MemoryBoardBackend, SqlBoardBackend } from "../src/worker/store.js";
import { createSqliteStorage } from "./sqlite-helper.js";

function envelope(id: string, name: string, extra: Partial<EventEnvelope> = {}): EventEnvelope {
  return {
    cli: "claude-code",
    cli_version: "test",
    event_id: id,
    event_name: name,
    occurred_at: "2026-01-01T00:00:00.000Z",
    sender_version: "test",
    session_id: "session-1",
    v: 1,
    ...extra,
  };
}

test("duplicate event ids do not duplicate events or session writes", () => {
  const backend = new MemoryBoardBackend();
  const service = new BoardService(backend);
  const event = envelope("event-1", "SessionStart");
  const first = service.ingest("machine-a", [event], "2026-01-01T00:00:00.000Z");
  const second = service.ingest("machine-a", [event], "2026-01-01T00:00:01.000Z");
  assert.equal(first.accepted, 1);
  assert.equal(second.duplicates, 1);
  assert.equal(service.recentEvents("session-1", 10).length, 1);
  assert.equal(backend.metrics.sessionWrites, 1);
});

test("a batch writes each changed session once", () => {
  const backend = new MemoryBoardBackend();
  const service = new BoardService(backend);
  const events = Array.from({ length: 200 }, (_, i) =>
    envelope(`pulse-${i}`, i % 2 ? "PostToolUse" : "PreToolUse", { tool_name: "Bash" }),
  );
  const result = service.ingest("machine-a", events, "2026-01-01T00:00:00.000Z");
  assert.equal(result.accepted, 200);
  assert.equal(backend.metrics.sessionWrites, 1);
  assert.equal(backend.metrics.eventWrites, 200);
  assert.equal(service.getSession("session-1")?.tool_pulses, 200);
});

test("no-change events do not write a session row before the last seen throttle", () => {
  const backend = new MemoryBoardBackend();
  const service = new BoardService(backend);
  service.ingest(
    "machine-a",
    [envelope("event-1", "SessionStart", { occurred_at: "2026-01-01T00:00:00.000Z" })],
    "2026-01-01T00:00:00.000Z",
  );
  const before = backend.metrics.sessionWrites;
  service.ingest(
    "machine-a",
    [envelope("event-2", "SessionStart", { occurred_at: "2026-01-01T00:00:10.000Z" })],
    "2026-01-01T00:00:10.000Z",
  );
  assert.equal(backend.metrics.sessionWrites, before);
  service.ingest(
    "machine-a",
    [envelope("event-3", "SessionStart", { occurred_at: "2026-01-01T00:00:31.000Z" })],
    "2026-01-01T00:00:31.000Z",
  );
  assert.equal(backend.metrics.sessionWrites, before + 1);
  assert.equal(service.getSession("session-1")?.last_event_at, "2026-01-01T00:00:31.000Z");
  assert.equal(service.getSession("session-1")?.observed_at, "2026-01-01T00:00:31.000Z");
});

test("event windows are rings with per session and global caps", () => {
  const backend = new MemoryBoardBackend();
  const service = new BoardService(backend);
  const events = Array.from({ length: 205 }, (_, i) =>
    envelope(`event-${i}`, "PreToolUse", { pulse_count: 1, tool_name: "Bash" }),
  );
  service.ingest("machine-a", events, "2026-01-01T00:00:00.000Z");
  assert.equal(service.recentEvents("session-1", 500).length, 200);
});

test("retention pruning deletes rows", () => {
  const backend = new MemoryBoardBackend();
  const service = new BoardService(backend);
  service.ingest(
    "machine-a",
    [envelope("old-1", "SessionStart"), envelope("old-2", "SessionEnd")],
    "2026-01-01T00:00:00.000Z",
  );
  const pruned = service.prune(new Date("2026-03-01T00:00:00.000Z"), 7, 30);
  assert.equal(pruned.events, 2);
  assert.equal(pruned.sessions, 1);
  assert.equal(service.getSession("session-1"), null);
  assert.equal(service.recentEvents("session-1", 10).length, 0);
});

test("heartbeat writes are throttled except on spool empty transitions", () => {
  const backend = new MemoryBoardBackend();
  const service = new BoardService(backend);
  assert.equal(
    service.heartbeat("machine-a", "test", 0, "2026-01-01T00:00:00.000Z").throttled,
    false,
  );
  // Same empty state within throttle window -> throttled
  assert.equal(
    service.heartbeat("machine-a", "test", 0, "2026-01-01T00:00:05.000Z").throttled,
    true,
  );
  assert.equal(backend.metrics.heartbeatWrites, 1);
  // Empty -> non-empty transition is NOT throttled
  assert.equal(
    service.heartbeat("machine-a", "test", 3, "2026-01-01T00:00:10.000Z").throttled,
    false,
  );
  assert.equal(backend.metrics.heartbeatWrites, 2);
  // Non-empty -> non-empty within throttle window -> throttled
  assert.equal(
    service.heartbeat("machine-a", "test", 5, "2026-01-01T00:00:15.000Z").throttled,
    true,
  );
  assert.equal(backend.metrics.heartbeatWrites, 2);
  // After throttle window -> persisted
  assert.equal(
    service.heartbeat("machine-a", "test", 5, "2026-01-01T00:00:41.000Z").throttled,
    false,
  );
  assert.equal(backend.metrics.heartbeatWrites, 3);
});

test("outage replay aligns timestamps via sent_at and old stored rows hydrate on both backends", () => {
  const sqlite = createSqliteStorage();
  try {
    const sqlBackend = new SqlBoardBackend(sqlite);
    const memBackend = new MemoryBoardBackend();
    for (const backend of [memBackend, sqlBackend]) {
      const service = new BoardService(backend);
      // Outage: event occurred 2 hours ago, sent now with +10m machine clock skew
      service.ingest(
        "machine-a",
        [
          envelope("outage-1", "UserPromptSubmit", {
            occurred_at: "2026-01-02T10:10:00.000Z",
            prompt: "Old work",
          }),
        ],
        "2026-01-02T12:00:00.000Z",
        "2026-01-02T12:10:00.000Z",
      );
      const row = service.getSession("session-1");
      assert.equal(row?.last_event_at, "2026-01-02T10:00:00.000Z");
      assert.equal(row?.run?.started_at, "2026-01-02T10:00:00.000Z");

      // Out-of-order older Stop does not clobber newer UserPromptSubmit
      service.ingest(
        "machine-a",
        [
          envelope("ev-new", "UserPromptSubmit", {
            occurred_at: "2026-01-02T12:05:00.000Z",
            prompt: "New work",
          }),
        ],
        "2026-01-02T12:05:00.000Z",
        "2026-01-02T12:05:00.000Z",
      );
      service.ingest(
        "machine-a",
        [
          envelope("ev-old-stop", "Stop", {
            occurred_at: "2026-01-02T11:00:00.000Z",
          }),
        ],
        "2026-01-02T12:06:00.000Z",
        "2026-01-02T12:06:00.000Z",
      );
      assert.equal(service.getSession("session-1")?.activity, "running");
      // Still stored in events table
      assert.ok(
        service.recentEvents("session-1", 10).some((e) => e.envelope.event_id === "ev-old-stop"),
      );

      // Backwards clock step detected via sent_at < observed_at does not freeze session
      service.ingest(
        "machine-a",
        [
          envelope("ev-after-step", "Stop", {
            occurred_at: "2026-01-02T11:55:00.000Z",
          }),
        ],
        "2026-01-02T12:07:00.000Z",
        "2026-01-02T11:55:01.000Z",
      );
      assert.equal(service.getSession("session-1")?.activity, "idle");
    }

    // Legacy row_json missing new fields hydrates cleanly on read
    const legacyJson = JSON.stringify({
      activity: "running",
      attention: "none",
      attention_evidence: null,
      board_seq: 1,
      cli: "claude-code",
      cwd: "/legacy",
      dropped_tool_events: 0,
      last_event_at: "2026-01-01T00:00:00.000Z",
      last_message: "",
      last_prompt: "legacy",
      last_tool: null,
      lifecycle: "active",
      machine_id: "machine-a",
      session_id: "legacy-1",
      subagent_count: 1,
      subagents: [{ agent_id: "a1", agent_type: "worker", status: "running" }],
      title: "legacy",
      tool_pulses: 0,
    });
    sqlite.exec(
      "INSERT INTO sessions (session_id, machine_id, lifecycle, last_event_at, board_seq, row_json) VALUES (?, ?, ?, ?, ?, ?)",
      "legacy-1",
      "machine-a",
      "active",
      "2026-01-01T00:00:00.000Z",
      1,
      legacyJson,
    );
    const hydrated = sqlBackend.getSession("legacy-1");
    assert.deepEqual(hydrated?.background_tasks, []);
    assert.equal(hydrated?.run, null);
    assert.equal(hydrated?.last_run, null);
    assert.equal(hydrated?.repo, null);
    assert.equal(hydrated?.model, null);
    assert.equal(hydrated?.subagents[0]?.last_event_at, null);
    assert.equal(hydrated?.subagents[0]?.stop_basis, null);
  } finally {
    sqlite.close();
  }
});

test("board view keeps all active sessions behind many ended ones, and prune/cap handle active rows", async () => {
  const sqlite = createSqliteStorage();
  try {
    const doInstance = new BoardDurableObject({
      acceptWebSocket() {
        return;
      },
      getWebSockets() {
        return [];
      },
      storage: { sql: sqlite },
    });
    const nowMs = Date.now();
    const baseMs = nowMs - 2 * 60 * 60 * 1000;
    const nowIso = new Date(nowMs).toISOString();
    // One older active waiting session
    const activeRes = await doInstance.fetch(
      new Request("https://board.internal/internal/ingest", {
        body: JSON.stringify({
          events: [
            envelope("wait-1", "PermissionRequest", {
              occurred_at: new Date(baseMs).toISOString(),
              session_id: "waiting-active",
              tool_name: "Bash",
            }),
          ],
          machine_id: "machine-a",
          sent_at: nowIso,
        }),
        method: "POST",
      }),
    );
    assert.equal(activeRes.status, 200);

    // 110 newer ended sessions
    for (let batch = 0; batch < 3; batch += 1) {
      const batchEvents = [];
      for (let i = 0; i < 40 && batch * 40 + i < 110; i += 1) {
        const idx = batch * 40 + i;
        const ts = new Date(baseMs + 3_600_000 + idx * 1000).toISOString();
        batchEvents.push(
          envelope(`end-${idx}`, "SessionEnd", {
            occurred_at: ts,
            session_id: `ended-${idx}`,
          }),
        );
      }
      const res = await doInstance.fetch(
        new Request("https://board.internal/internal/ingest", {
          body: JSON.stringify({
            events: batchEvents,
            machine_id: "machine-a",
            sent_at: nowIso,
          }),
          method: "POST",
        }),
      );
      assert.equal(res.status, 200);
    }

    const boardRes = await doInstance.fetch(
      new Request("https://board.internal/internal/sessions?view=board"),
    );
    const boardBody = (await boardRes.json()) as {
      server_time: string;
      sessions: Array<{ session_id: string }>;
    };
    assert.ok(typeof boardBody.server_time === "string");
    assert.equal(boardBody.sessions.length, 101); // 1 active + 100 newest ended
    assert.ok(boardBody.sessions.some((s) => s.session_id === "waiting-active"));

    const resyncRes = await doInstance.fetch(
      new Request("https://board.internal/internal/resync?since=0"),
    );
    const resyncBody = (await resyncRes.json()) as { server_time: string };
    assert.ok(typeof resyncBody.server_time === "string");

    // Global cap deletes ended first, then oldest active
    const backend = new SqlBoardBackend(sqlite);
    const deleted = backend.deleteOldestSessions(50);
    assert.equal(deleted, 61);
    assert.ok(backend.getSession("waiting-active") !== null);
    // Pruning by age deletes even active rows without faking "ended"
    const service = new BoardService(backend);
    const pruned = service.prune(new Date(Date.now() + 35 * 24 * 60 * 60 * 1000), 7, 30);
    assert.equal(pruned.sessions, 50);
    assert.equal(backend.getSession("waiting-active"), null);
  } finally {
    sqlite.close();
  }
});

test("runs table persists closed runs once, caps per session, avoids duplicates after event pruning, and broadcasts runs without consuming board_seq", async () => {
  const sqlite = createSqliteStorage();
  try {
    const sentMessages: string[] = [];
    const fakeSocket = {
      close() {
        return;
      },
      send(data: string) {
        sentMessages.push(data);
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

    const t1 = new Date(Date.now() - 10_000).toISOString();
    const t2 = new Date(Date.now() - 5_000).toISOString();
    const res1 = await doInstance.fetch(
      new Request("https://board.internal/internal/ingest", {
        body: JSON.stringify({
          events: [
            envelope("open-1", "UserPromptSubmit", {
              occurred_at: t1,
              prompt: "Build run history",
              session_id: "run-hist-1",
            }),
            envelope("stop-1", "Stop", {
              occurred_at: t2,
              session_id: "run-hist-1",
            }),
          ],
          machine_id: "machine-a",
          sent_at: t2,
        }),
        method: "POST",
      }),
    );
    assert.equal(res1.status, 200);
    assert.equal(sentMessages.length, 1);
    const wsMsg = JSON.parse(sentMessages[0] as string) as {
      runs?: Array<{ outcome: string; run_id: string }>;
      sequence: number;
      type: string;
    };
    assert.equal(wsMsg.type, "session");
    assert.equal(wsMsg.sequence, 1); // Run history did not consume an extra board_seq
    assert.equal(wsMsg.runs?.length, 1);
    assert.equal(wsMsg.runs?.[0]?.run_id, "run-hist-1:open-1");
    assert.equal(wsMsg.runs?.[0]?.outcome, "completed");

    // GET /internal/runs returns newest first with truncated flag
    const runsRes = await doInstance.fetch(
      new Request("https://board.internal/internal/runs?session_id=run-hist-1&limit=10"),
    );
    const runsData = (await runsRes.json()) as {
      runs: Array<{ run_id: string }>;
      truncated: boolean;
    };
    assert.equal(runsData.truncated, false);
    assert.equal(runsData.runs.length, 1);
    assert.equal(runsData.runs[0]?.run_id, "run-hist-1:open-1");

    // Replay after event pruning must not create duplicate runs
    const sqlBackend = new SqlBoardBackend(sqlite);
    const service = new BoardService(sqlBackend);
    const beforeSeq = service.metrics().sequence;
    // Prune events only (eventRetentionDays = 0), keeping session & runs
    service.prune(new Date(Date.now() + 60_000), 0, 30);
    assert.equal(sqlBackend.countEvents(), 0);
    assert.equal(sqlBackend.countRuns(), 1);
    // Re-ingest the exact same events after event pruning: ordering guard ignores stale replay
    // (sequence stays unchanged) and even a forced replay with clock step does not duplicate runs.
    const replayGuarded = service.ingest(
      "machine-a",
      [
        envelope("open-1", "UserPromptSubmit", {
          occurred_at: t1,
          prompt: "Build run history",
          session_id: "run-hist-1",
        }),
        envelope("stop-1", "Stop", {
          occurred_at: t2,
          session_id: "run-hist-1",
        }),
      ],
      new Date().toISOString(),
      new Date().toISOString(),
    );
    assert.equal(replayGuarded.closedRuns["run-hist-1"], undefined);
    assert.equal(sqlBackend.countRuns(), 1);
    assert.equal(service.metrics().sequence, beforeSeq);

    // Even if events were pruned AND the replay runs with a backwards clock step, deterministic run_id prevents duplicate runs.
    service.prune(new Date(Date.now() + 60_000), 0, 30);
    const replayForced = service.ingest(
      "machine-a",
      [
        envelope("open-1", "UserPromptSubmit", {
          occurred_at: t1,
          prompt: "Build run history",
          session_id: "run-hist-1",
        }),
        envelope("stop-1", "Stop", {
          occurred_at: t2,
          session_id: "run-hist-1",
        }),
      ],
      new Date().toISOString(),
      t1,
    );
    assert.equal(replayForced.closedRuns["run-hist-1"], undefined);
    assert.equal(sqlBackend.countRuns(), 1);

    // Per-session cap of 50 runs on both Memory and SQL backends
    for (const backend of [new MemoryBoardBackend(), sqlBackend]) {
      const svc = new BoardService(backend);
      const baseMs = Date.parse("2026-01-01T00:00:00.000Z");
      for (let i = 0; i < 60; i += 1) {
        const start = new Date(baseMs + i * 2000).toISOString();
        const end = new Date(baseMs + i * 2000 + 1000).toISOString();
        svc.ingest(
          "machine-a",
          [
            envelope(`cap-open-${i}`, "UserPromptSubmit", {
              occurred_at: start,
              prompt: `Run ${i}`,
              session_id: "run-cap-session",
            }),
            envelope(`cap-stop-${i}`, "Stop", {
              occurred_at: end,
              session_id: "run-cap-session",
            }),
          ],
          end,
          end,
        );
      }
      const listed = svc.listRuns({ limit: 100, sessionId: "run-cap-session" });
      assert.equal(listed.runs.length, 50);
      assert.equal(listed.truncated, false);
      assert.equal(listed.runs[0]?.run_id, "run-cap-session:cap-open-59");
      const limited = svc.listRuns({ limit: 10, sessionId: "run-cap-session" });
      assert.equal(limited.runs.length, 10);
      assert.equal(limited.truncated, true);
    }
  } finally {
    sqlite.close();
  }
});

test("1,000-session snapshot stays bounded and N changed sessions cause exactly N*C broadcasts", async () => {
  const sqlite = createSqliteStorage();
  try {
    const client1: string[] = [];
    const client2: string[] = [];
    const mkSocket = (buf: string[]) =>
      ({
        close() {
          return;
        },
        send(data: string) {
          buf.push(data);
        },
      }) as unknown as WebSocket;

    const doInstance = new BoardDurableObject({
      acceptWebSocket() {
        return;
      },
      getWebSockets() {
        return [mkSocket(client1), mkSocket(client2)];
      },
      storage: { sql: sqlite },
    });

    const baseMs = Date.parse("2026-01-01T00:00:00.000Z");
    sqlite.db.exec("BEGIN");
    for (let i = 0; i < 1000; i += 1) {
      const ts = new Date(baseMs + i * 1000).toISOString();
      const lifecycle = i < 500 ? "active" : "ended";
      const row = {
        activity: lifecycle === "active" ? "running" : "idle",
        attention: "none",
        attention_evidence: null,
        background_tasks: [],
        board_seq: i + 1,
        cli: "claude-code",
        cwd: `/workspace/repo-${i % 10}`,
        dropped_tool_events: 0,
        last_event_at: ts,
        last_message: "",
        last_prompt: `Task ${i}`,
        last_run: null,
        last_tool: "Bash",
        last_tool_phase: "started",
        lifecycle,
        machine_id: `machine-${i % 4}`,
        model: "claude-opus-4",
        observed_at: ts,
        parent_session_id: null,
        repo: null,
        run: null,
        session_id: `s-${i}`,
        subagent_count: 0,
        subagents: [],
        t3_thread_id: null,
        title: `Task ${i}`,
        tool_pulses: 1,
      };
      sqlite.exec(
        "INSERT INTO sessions (session_id, machine_id, lifecycle, last_event_at, board_seq, row_json) VALUES (?, ?, ?, ?, ?, ?)",
        row.session_id,
        row.machine_id,
        row.lifecycle,
        row.last_event_at,
        row.board_seq,
        JSON.stringify(row),
      );
    }
    sqlite.exec(
      "INSERT OR REPLACE INTO meta (key, value) VALUES ('sessions_count', '1000'), ('board_seq', '1000')",
    );
    sqlite.db.exec("COMMIT");

    const t0 = performance.now();
    const boardRes = await doInstance.fetch(
      new Request("https://board.internal/internal/sessions?view=board"),
    );
    const bodyText = await boardRes.text();
    const elapsedMs = performance.now() - t0;
    const parsed = JSON.parse(bodyText) as { sessions: unknown[] };
    assert.equal(parsed.sessions.length, 600); // 500 active + 100 newest ended
    assert.ok(
      Buffer.byteLength(bodyText) < 1_000_000,
      `snapshot size ${Buffer.byteLength(bodyText)}`,
    );
    assert.ok(elapsedMs < 250, `snapshot took ${elapsedMs.toFixed(1)}ms`);

    // Change N=3 sessions out of 1,000 owned by machine-0 -> exactly 3 messages per client (6 total broadcasts)
    const nowIso = new Date().toISOString();
    const res = await doInstance.fetch(
      new Request("https://board.internal/internal/ingest", {
        body: JSON.stringify({
          events: [
            envelope("chg-0", "Stop", { occurred_at: nowIso, session_id: "s-0" }),
            envelope("chg-1", "Stop", { occurred_at: nowIso, session_id: "s-4" }),
            envelope("chg-2", "Stop", { occurred_at: nowIso, session_id: "s-8" }),
          ],
          machine_id: "machine-0",
          sent_at: nowIso,
        }),
        method: "POST",
      }),
    );
    assert.equal(res.status, 200);
    assert.equal(client1.length, 3);
    assert.equal(client2.length, 3);
  } finally {
    sqlite.close();
  }
});

test("POST /internal/pulls enforces machine_id, rejects url, broadcasts on change only, and prunes with sessions", async () => {
  const sqlite = createSqliteStorage();
  try {
    const pushed: string[] = [];
    const fakeSocket = {
      close() {
        return;
      },
      send(data: string) {
        pushed.push(data);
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

    // URL field is rejected
    const badRes = await doInstance.fetch(
      new Request("https://board.internal/internal/pulls", {
        body: JSON.stringify({
          machine_id: "machine-a",
          pulls: [
            {
              branch: "feat/x",
              checked_at: "2026-01-01T00:00:00.000Z",
              checks: { failed: 0, passed: 1, pending: 0 },
              is_draft: false,
              issues: [],
              number: 7,
              repo: "org/repo",
              review: null,
              state: "open",
              title: "PR",
              url: "https://github.com/org/repo/pull/7",
            },
          ],
        }),
        method: "POST",
      }),
    );
    assert.equal(badRes.status, 400);

    // Valid pull ignores spoofed machine_id in item and broadcasts once
    const pr = {
      branch: "feat/x",
      checked_at: "2026-01-01T00:00:00.000Z",
      checks: { failed: 0, passed: 1, pending: 0 },
      is_draft: false,
      issues: [12],
      machine_id: "spoofed-machine",
      number: 7,
      repo: "org/repo",
      review: "approved",
      state: "open",
      title: "Add feature",
    };
    const ok1 = await doInstance.fetch(
      new Request("https://board.internal/internal/pulls", {
        body: JSON.stringify({ machine_id: "machine-a", pulls: [pr] }),
        method: "POST",
      }),
    );
    assert.equal(ok1.status, 200);
    assert.equal(pushed.length, 1);
    const msg1 = JSON.parse(pushed[0] as string) as {
      pulls: Array<{ machine_id: string }>;
      type: string;
    };
    assert.equal(msg1.type, "pulls");
    assert.equal(msg1.pulls[0]?.machine_id, "machine-a");

    // Re-posting same PR with only newer checked_at updates checked_at without re-broadcasting
    const ok2 = await doInstance.fetch(
      new Request("https://board.internal/internal/pulls", {
        body: JSON.stringify({
          machine_id: "machine-a",
          pulls: [{ ...pr, checked_at: "2026-01-01T00:05:00.000Z" }],
        }),
        method: "POST",
      }),
    );
    assert.equal(ok2.status, 200);
    assert.equal(pushed.length, 1);

    const resyncRes = await doInstance.fetch(
      new Request("https://board.internal/internal/resync?since=0"),
    );
    const resync = (await resyncRes.json()) as {
      pulls: Array<{ checked_at: string; number: number }>;
    };
    assert.equal(resync.pulls.length, 1);
    assert.equal(resync.pulls[0]?.checked_at, "2026-01-01T00:05:00.000Z");

    // Pruned with session retention
    const backend = new SqlBoardBackend(sqlite);
    const svc = new BoardService(backend);
    const pruned = svc.prune(new Date("2026-03-01T00:00:00.000Z"), 7, 30);
    assert.equal(pruned.pulls, 1);
    assert.equal(svc.listPulls().length, 0);
  } finally {
    sqlite.close();
  }
});
