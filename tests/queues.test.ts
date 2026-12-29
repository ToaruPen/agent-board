import assert from "node:assert/strict";
import {
  type Stats,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SenderConfig } from "../src/sender/config.js";
import {
  GocchaPlacesAdapter,
  type QueueAdapter,
  QueueMonitor,
  classifyJobWhat,
  createDarwinLsofChecker,
  sanitizeWorktree,
} from "../src/sender/queue.js";
import { PERF } from "../src/shared/perf.js";
import { parseQueueIngestBody } from "../src/shared/queue-wire.js";
import { waitReason } from "../src/shared/queue.js";
import { BoardDurableObject } from "../src/worker/board-do.js";
import { handleMcpRequest } from "../src/worker/mcp.js";
import { BoardService, MemoryBoardBackend, SqlBoardBackend } from "../src/worker/store.js";
import { createSqliteStorage } from "./sqlite-helper.js";

function makeTempDir(prefix = "agent-board-queue-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeConfig(home: string, endpoint = "https://board.invalid"): SenderConfig {
  writeFileSync(join(home, "token"), "test-token");
  return {
    configPath: join(home, "config.json"),
    dialogueEnabled: true,
    endpoint,
    githubEnabled: false,
    home,
    machineId: "machine-a",
    queues: [],
    spoolDir: join(home, "spool"),
    statePath: join(home, "state.json"),
    t3Bin: "t3",
    t3Enabled: false,
    t3Projects: [],
    tokenPath: join(home, "token"),
  };
}

test("label allowlist never leaks paths or secret-like strings, and worktree sanitizes unsafe values", () => {
  const plantedSecret = ["tok", "en", "_secret_", "998877"].join("");
  const cases: Array<[string, string, string]> = [
    [`cargo test --manifest-path /Users/private/${plantedSecret}/Cargo.toml`, "test", "cargo test"],
    [`cargo build --release --env KEY=${plantedSecret}`, "build", "cargo build"],
    ["cargo clippy --all-targets", "check", "cargo clippy"],
    [`uv run pytest /home/dev/${plantedSecret}/tests`, "test", "Python tests"],
    [`/usr/local/bin/custom-script --auth ${plantedSecret}`, "other", "Queued job"],
  ];
  for (const [raw, kind, label] of cases) {
    const out = classifyJobWhat(raw);
    assert.equal(out.kind, kind);
    assert.equal(out.label, label);
    assert.equal(out.label.includes(plantedSecret), false);
    assert.equal(out.label.includes("/Users/"), false);
  }
  assert.equal(sanitizeWorktree("feat-live-1"), "feat-live-1");
  assert.equal(sanitizeWorktree("../escape"), null);
  assert.equal(sanitizeWorktree("/abs/path"), null);
  assert.equal(sanitizeWorktree("?"), null);
});

test("goccha-places adapter: 11 of 14 long slots reserved, 5-slot test waiting with 3 short slots free, partial JSON, dead ticket, unconfigured", async () => {
  const root = makeTempDir();
  try {
    const queueDir = join(root, "queue");
    const coresFile = join(root, "queue-cores");
    const longDir = join(queueDir, "long");
    const shortDir = join(queueDir, "short");
    mkdirSync(longDir, { recursive: true });
    mkdirSync(shortDir, { recursive: true });

    // Missing cores_file -> status "unconfigured"
    const unconfiguredAdapter = new GocchaPlacesAdapter({ coresFile, queueDir });
    const uncfgSnap = await unconfiguredAdapter.read(Date.now());
    assert.equal(uncfgSnap.status, "unconfigured");
    assert.deepEqual(uncfgSnap.lanes, []);

    // 17 total cores => 3 short, 14 long
    writeFileSync(coresFile, "17\n");
    const nowSec = Math.floor(Date.now() / 1000);
    const t1 = join(longDir, "000000001");
    const t2 = join(longDir, "000000002");
    const t3 = join(longDir, "000000003");
    const tDead = join(longDir, "000000004");
    writeFileSync(
      t1,
      JSON.stringify({
        cores: 6,
        started: nowSec - 120,
        what: "cargo build --release",
        who: "wt-a",
      }),
    );
    writeFileSync(
      t2,
      JSON.stringify({ cores: 5, started: nowSec - 60, what: "cargo test --lib", who: "wt-b" }),
    );
    writeFileSync(t3, JSON.stringify({ cores: 5, what: "cargo test --workspace", who: "wt-c" }));
    writeFileSync(
      tDead,
      JSON.stringify({ cores: 5, started: nowSec - 300, what: "cargo build", who: "wt-dead" }),
    );

    const aliveSet = new Set([t1, t2, t3]); // tDead is NOT held by any live process
    const adapter = new GocchaPlacesAdapter({
      coresFile,
      deadCheckIntervalMs: 0,
      deadMinAgeMs: 0,
      livenessChecker: async () => aliveSet,
      queueDir,
    });
    const snap = await adapter.read(Date.now());
    assert.equal(snap.status, "ok");
    const longLane = snap.lanes.find((l) => l.id === "long");
    const shortLane = snap.lanes.find((l) => l.id === "short");
    assert.deepEqual(shortLane, {
      id: "short",
      reserved_slots: 0,
      running: 0,
      total_slots: 3,
      waiting: 0,
    });
    assert.deepEqual(longLane, {
      id: "long",
      reserved_slots: 11,
      running: 2,
      total_slots: 14,
      waiting: 1,
    });
    const waitingJob = snap.jobs.find((j) => j.worktree === "wt-c");
    assert.ok(waitingJob);
    assert.equal(waitingJob.started_at, null);
    assert.deepEqual(waitReason(waitingJob, snap), {
      free: 3,
      kind: "slots",
      needed: 5,
      otherFree: [{ free: 3, lane: "short" }],
    });

    // Partial JSON mid-rewrite preserves previous observation instead of dropping or failing
    writeFileSync(t2, '{"cores": 5, "started":');
    const snapPartial = await adapter.read(Date.now() + 1000);
    assert.equal(snapPartial.jobs.filter((j) => j.worktree === "wt-b").length, 1);
    assert.equal(snapPartial.lanes.find((l) => l.id === "long")?.reserved_slots, 11);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("a ticket that is being rewritten when the daemon starts is still the job seen before", async () => {
  const root = makeTempDir();
  try {
    const longDir = join(root, "queue", "long");
    const home = join(root, "home");
    const coresFile = join(root, "queue-cores");
    mkdirSync(longDir, { recursive: true });
    mkdirSync(home);
    writeFileSync(coresFile, "17\n");
    const ticket = join(longDir, "000000001");
    const good = JSON.stringify({ cores: 5, what: "cargo test", who: "wt-a" });
    const outcomes: string[] = [];
    const start = () =>
      new QueueMonitor(makeConfig(home), {
        adapters: [new GocchaPlacesAdapter({ coresFile, queueDir: join(root, "queue") })],
        fetchFn: async (_url, init) => {
          const body = JSON.parse(String(init?.body)) as { records: Array<{ outcome: string }> };
          outcomes.push(...body.records.map((record) => record.outcome));
          return new Response("{}");
        },
      });
    writeFileSync(ticket, good);
    const nowMs = Date.now();
    const [before] = (await start().pollOnce(nowMs)).snapshots;
    writeFileSync(ticket, '{"cores": 5,');
    const restarted = start();
    const [during] = (await restarted.pollOnce(nowMs + 5_000)).snapshots;
    writeFileSync(ticket, good);
    const [after] = (await restarted.pollOnce(nowMs + 10_000)).snapshots;
    assert.equal(before?.jobs.length, 1);
    assert.deepEqual(during?.jobs, before?.jobs);
    assert.deepEqual(after?.jobs, before?.jobs);
    assert.deepEqual(outcomes, []);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("QueueMonitor handles recycled ticket number, job started between polls, restart, polling gap, and 404 backoff", async () => {
  const root = makeTempDir();
  const home = join(root, "home");
  const queueDir = join(root, "queue");
  const coresFile = join(root, "queue-cores");
  const longDir = join(queueDir, "long");
  mkdirSync(home, { recursive: true });
  mkdirSync(longDir, { recursive: true });
  writeFileSync(coresFile, "17\n");

  const posted: Array<Record<string, unknown>> = [];
  let statusCode = 200;
  const fakeFetch: typeof fetch = async (_url, init) => {
    if (statusCode === 200 && typeof init?.body === "string") {
      posted.push(JSON.parse(init.body) as Record<string, unknown>);
    }
    return new Response("{}", { status: statusCode });
  };

  try {
    const cfg = makeConfig(home);
    const makeAdapter = () =>
      new GocchaPlacesAdapter({
        coresFile,
        deadMinAgeMs: 60_000,
        livenessChecker: async (ts) => new Set(ts.map((t) => t.path)),
        queueDir,
      });

    const t0 = Date.now();
    // Job 1 first seen already running (started between polls) -> still emits exact wait sample
    const ticketPath = join(longDir, "000000001");
    writeFileSync(
      ticketPath,
      JSON.stringify({
        cores: 5,
        started: Math.floor(t0 / 1000) + 1,
        what: "cargo test",
        who: "wt-1",
      }),
    );

    const monitor1 = new QueueMonitor(cfg, {
      activePollMs: 2_000,
      adapters: [makeAdapter()],
      fetchFn: fakeFetch,
      gapThresholdMs: 10_000,
      idlePollMs: 10_000,
    });
    const r1 = await monitor1.pollOnce(t0 + 2_000);
    assert.equal(r1.posted, true);
    const job1Id = r1.snapshots[0]?.jobs[0]?.job_id;
    assert.ok(job1Id);
    const recs1 = posted[0]?.records as Array<{
      ended_at: string | null;
      job_id: string;
      outcome: string;
    }>;
    assert.equal(recs1.length, 1);
    assert.equal(recs1[0]?.job_id, job1Id);
    assert.equal(recs1[0]?.outcome, "started");
    assert.equal(recs1[0]?.ended_at, null);

    // Job 1 ends normally on next poll (within gap threshold) -> ended_at is set
    unlinkSync(ticketPath);
    const r2 = await monitor1.pollOnce(t0 + 4_000);
    assert.equal(r2.posted, true);
    const recs2 = posted[1]?.records as Array<{
      ended_at: string | null;
      job_id: string;
      outcome: string;
    }>;
    assert.equal(recs2[0]?.job_id, job1Id);
    assert.ok(recs2[0]?.ended_at !== null);

    // Recycled ticket number "000000001" after slight delay gets a DIFFERENT job_id
    await new Promise((resolve) => setTimeout(resolve, 25));
    writeFileSync(
      ticketPath,
      JSON.stringify({
        cores: 5,
        started: Math.floor((t0 + 6_000) / 1000),
        what: "cargo build",
        who: "wt-2",
      }),
    );
    const r3 = await monitor1.pollOnce(t0 + 6_000);
    const job2Id = r3.snapshots[0]?.jobs[0]?.job_id;
    assert.ok(job2Id && job2Id !== job1Id, "recycled ticket number must produce a distinct job_id");

    // Daemon restart + polling gap (> gapThresholdMs): job 2 disappeared during outage -> ended_at stays null for good!
    unlinkSync(ticketPath);
    const monitorAfterRestart = new QueueMonitor(cfg, {
      activePollMs: 2_000,
      adapters: [makeAdapter()],
      fetchFn: fakeFetch,
      gapThresholdMs: 10_000,
      idlePollMs: 10_000,
    });
    const r4 = await monitorAfterRestart.pollOnce(t0 + 60_000);
    assert.equal(r4.posted, true);
    const recs4 = posted[posted.length - 1]?.records as Array<{
      ended_at: string | null;
      job_id: string;
      outcome: string;
    }>;
    const job2End = recs4.find((r) => r.job_id === job2Id);
    assert.ok(job2End);
    assert.equal(job2End.outcome, "started");
    assert.equal(job2End.ended_at, null);

    // 404 from old Worker triggers long backoff without failing
    statusCode = 404;
    let calls404 = 0;
    const monitor404 = new QueueMonitor(cfg, {
      adapters: [makeAdapter()],
      fetchFn: async () => {
        calls404 += 1;
        return new Response("not found", { status: 404 });
      },
      unsupportedBackoffMs: 600_000,
    });
    assert.equal((await monitor404.pollOnce(t0 + 70_000)).posted, false);
    assert.equal((await monitor404.pollOnce(t0 + 75_000)).posted, false);
    assert.equal(calls404, 1);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("jobs beyond the snapshot cap stay in the history, and a refused report does not stall it", async () => {
  const root = makeTempDir();
  const home = join(root, "home");
  const longDir = join(root, "queue", "long");
  mkdirSync(home);
  mkdirSync(longDir, { recursive: true });
  writeFileSync(join(root, "cores"), "17");
  const ticket = (n: number, started: number | null) =>
    writeFileSync(
      join(longDir, String(n).padStart(9, "0")),
      JSON.stringify({ cores: 1, started, what: "cargo test", who: "wt" }),
    );
  const bodies: Array<{
    records: unknown[];
    snapshots: Array<{ jobs: unknown[]; truncated: boolean }>;
  }> = [];
  let status = 200;
  try {
    const now = Date.now();
    for (let n = 1; n <= 120; n += 1) ticket(n, null);
    const monitor = new QueueMonitor(makeConfig(home), {
      adapters: [
        new GocchaPlacesAdapter({
          coresFile: join(root, "cores"),
          livenessChecker: async (tickets) => new Set(tickets.map((t) => t.path)),
          queueDir: join(root, "queue"),
        }),
      ],
      fetchFn: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response("{}", { status });
      },
    });
    await monitor.pollOnce(now);
    assert.equal(bodies[0]?.snapshots[0]?.jobs.length, 100);
    assert.equal(bodies[0]?.snapshots[0]?.truncated, true);
    // A priority change reorders the capped list; nobody left the queue.
    ticket(120, Math.floor(now / 1000) + 1);
    status = 400;
    await monitor.pollOnce(now + 2_000);
    assert.equal(bodies[1]?.records.length, 1);
    status = 200;
    await monitor.pollOnce(now + 4_000);
    assert.equal(bodies[2]?.records.length, 0);
    // A login page is not the board: the record waits until the path is let through.
    ticket(119, Math.floor(now / 1000) + 5);
    status = 302;
    await monitor.pollOnce(now + 6_000);
    status = 200;
    await monitor.pollOnce(now + 20 * 60_000);
    assert.equal(bodies[4]?.records.length, 1);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("Worker queues endpoints, idempotent duplicate posts, coverage cap, stats, WS broadcast, and MCP get_machine_queues", async () => {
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

    const nowMs = Date.now();
    const tEnq = new Date(nowMs - 20_000).toISOString();
    const tStart = new Date(nowMs - 15_000).toISOString();
    const tEnd = new Date(nowMs - 5_000).toISOString();
    const tNow = new Date(nowMs).toISOString();

    const body = {
      intervals: [
        { from: new Date(nowMs - 120_000).toISOString(), source_id: "goccha-places", to: tNow },
      ],
      records: [
        {
          ended_at: tEnd,
          enqueued_at: tEnq,
          enqueued_basis: "file_time",
          job_id: "job-1",
          kind: "test",
          label: "cargo test",
          lane: "long",
          outcome: "started",
          priority: false,
          slots: 5,
          source_id: "goccha-places",
          started_at: tStart,
          worktree: "wt-a",
        },
        {
          ended_at: tStart,
          enqueued_at: tEnq,
          enqueued_basis: "file_time",
          job_id: "job-left",
          kind: "build",
          label: "cargo build",
          lane: "long",
          outcome: "left",
          priority: false,
          slots: 5,
          source_id: "goccha-places",
          started_at: null,
          worktree: "wt-b",
        },
      ],
      sent_at: tNow,
      snapshots: [
        {
          adapter: "goccha-places",
          jobs: [],
          lanes: [
            { id: "short", reserved_slots: 0, running: 0, total_slots: 3, waiting: 0 },
            { id: "long", reserved_slots: 0, running: 0, total_slots: 14, waiting: 0 },
          ],
          observed_at: tNow,
          source_id: "goccha-places",
          status: "ok",
          truncated: false,
        },
      ],
    };

    const r1 = await doInstance.fetch(
      new Request("https://board.internal/internal/queues", {
        body: JSON.stringify({ ...body, machine_id: "machine-a" }),
        method: "POST",
      }),
    );
    assert.equal(r1.status, 200);
    assert.equal(pushed.length, 1);
    assert.equal((JSON.parse(pushed[0] as string) as { type: string }).type, "queues");

    // Duplicate post with out-of-order started_at=null must NOT unset started_at, double coverage, or re-broadcast full queues
    const dupBody = {
      ...body,
      records: [
        {
          ...body.records[0],
          ended_at: null,
          outcome: "left",
          started_at: null,
        },
      ],
    };
    const r2 = await doInstance.fetch(
      new Request("https://board.internal/internal/queues", {
        body: JSON.stringify({ ...dupBody, machine_id: "machine-a" }),
        method: "POST",
      }),
    );
    assert.equal(r2.status, 200);
    assert.equal(
      pushed.filter((msg) => (JSON.parse(msg) as { type: string }).type === "queues").length,
      1,
    );

    // Queue history did not consume board_seq
    const metricsRes = await doInstance.fetch(
      new Request("https://board.internal/internal/metrics"),
    );
    const metricsBody = (await metricsRes.json()) as { metrics: { sequence: number } };
    assert.equal(metricsBody.metrics.sequence, 0);

    // GET /internal/queue-stats
    const statsRes = await doInstance.fetch(
      new Request("https://board.internal/internal/queue-stats?hours=24"),
    );
    const stats = (await statsRes.json()) as {
      coverage: Array<{ observed_ms: number }>;
      lanes: Array<{
        avg_wait_ms: number;
        lane: string;
        left: number;
        samples: number;
        waited: number;
      }>;
    };
    assert.equal(stats.lanes.length, 1);
    assert.equal(stats.lanes[0]?.samples, 1);
    assert.equal(stats.lanes[0]?.waited, 1);
    assert.equal(stats.lanes[0]?.left, 1);
    assert.equal(stats.lanes[0]?.avg_wait_ms, 5000);
    // Coverage deduplicated duplicate interval: ~120_000 ms, never 240_000 ms
    assert.ok((stats.coverage[0]?.observed_ms ?? 0) <= 121_000);
    assert.ok((stats.coverage[0]?.observed_ms ?? 0) >= 119_000);

    // GET /internal/queue-jobs preserves started_at from first post
    const jobsRes = await doInstance.fetch(
      new Request("https://board.internal/internal/queue-jobs?machine=machine-a&limit=10"),
    );
    const jobsData = (await jobsRes.json()) as {
      jobs: Array<{ job_id: string; outcome: string; started_at: string | null }>;
    };
    const j1 = jobsData.jobs.find((j) => j.job_id === "job-1");
    assert.equal(j1?.outcome, "started");
    assert.ok(j1?.started_at !== null);

    // Memory backend parity + MCP get_machine_queues
    const memService = new BoardService(new MemoryBoardBackend());
    const parsedPayload = parseQueueIngestBody(body, "machine-a", tNow);
    memService.ingestQueues("machine-a", parsedPayload);
    const mcpRes = await handleMcpRequest(
      new Request("https://example.invalid/mcp", {
        body: JSON.stringify({
          id: 1,
          jsonrpc: "2.0",
          method: "tools/call",
          params: { arguments: { hours: 24 }, name: "get_machine_queues" },
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      memService,
    );
    const mcpJson = (await mcpRes.json()) as {
      result: { structuredContent: { queues: unknown[]; stats: { lanes: unknown[] } } };
    };
    assert.equal(mcpJson.result.structuredContent.queues.length, 1);
    assert.equal(mcpJson.result.structuredContent.stats.lanes.length, 1);

    // SqlBoardBackend also matches
    const sqlService = new BoardService(new SqlBoardBackend(sqlite));
    assert.equal(sqlService.listQueueSources().length, 1);
  } finally {
    sqlite.close();
  }
});

test("QueueMonitor does not count unreadable periods as observed and leaves ended_at null on recovery", async () => {
  const root = makeTempDir();
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const posted: Array<{
    intervals: Array<{ from: string; to: string }>;
    records: Array<{ ended_at: string | null; job_id: string; outcome: string }>;
  }> = [];
  const t0 = Date.parse("2026-01-01T00:00:00.000Z");
  const runningJob = {
    enqueued_at: new Date(t0 - 5_000).toISOString(),
    enqueued_basis: "file_time" as const,
    job_id: "job-unreadable",
    kind: "test" as const,
    label: "cargo test",
    lane: "long",
    priority: false,
    slots: 5,
    started_at: new Date(t0 - 2_000).toISOString(),
    worktree: "wt-a",
  };
  let phase: "ok-job" | "unreadable" | "ok-empty" = "ok-job";
  const adapter: QueueAdapter = {
    adapterName: "goccha-places",
    async read(nowMs: number) {
      const observed_at = new Date(nowMs).toISOString();
      if (phase === "unreadable") {
        return {
          adapter: "goccha-places",
          jobs: [],
          lanes: [],
          observed_at,
          source_id: "goccha-places",
          status: "unreadable",
          truncated: false,
        };
      }
      const jobs = phase === "ok-job" ? [runningJob] : [];
      return {
        adapter: "goccha-places",
        jobs,
        lanes: [
          { id: "short", reserved_slots: 0, running: 0, total_slots: 3, waiting: 0 },
          {
            id: "long",
            reserved_slots: jobs.length ? 5 : 0,
            running: jobs.length,
            total_slots: 14,
            waiting: 0,
          },
        ],
        observed_at,
        source_id: "goccha-places",
        status: "ok",
        truncated: false,
      };
    },
    sourceId: "goccha-places",
  };

  try {
    const monitor = new QueueMonitor(makeConfig(home), {
      activePollMs: 2_000,
      adapters: [adapter],
      fetchFn: async (_url, init) => {
        posted.push(JSON.parse(String(init?.body)));
        return new Response("{}", { status: 200 });
      },
      gapThresholdMs: 10_000,
      idlePollMs: 10_000,
    });

    // t0: healthy poll sees running job
    await monitor.pollOnce(t0);
    // t0+2s, t0+4s: queue unreadable
    phase = "unreadable";
    await monitor.pollOnce(t0 + 2_000);
    await monitor.pollOnce(t0 + 4_000);
    // t0+6s: recovers, job is gone -> must emit NO interval across the unreadable period and ended_at must be null
    phase = "ok-empty";
    await monitor.pollOnce(t0 + 6_000);
    const recovery = posted[posted.length - 1];
    assert.deepEqual(recovery?.intervals, []);
    const endedRec = recovery?.records.find((r) => r.job_id === "job-unreadable");
    assert.ok(endedRec);
    assert.equal(endedRec.ended_at, null);

    // t0+8s: two consecutive healthy polls now record an observed interval [t0+6s, t0+8s]
    await monitor.pollOnce(t0 + 8_000);
    // Force a post via keepalive at t0+10s? Trigger keepalive via a fresh monitor poll after keepaliveMs
    await monitor.pollOnce(t0 + 10_000);
    // Advance past default keepalive (60s) with consecutive healthy polls to flush pending intervals
    for (let t = t0 + 12_000; t <= t0 + 70_000; t += 4_000) {
      await monitor.pollOnce(t);
    }
    const allIntervals = posted.flatMap((p) => p.intervals);
    assert.ok(allIntervals.length > 0);
    for (const iv of allIntervals) {
      assert.ok(
        Date.parse(iv.from) >= t0 + 6_000,
        `interval ${iv.from}..${iv.to} must not include unreadable period`,
      );
    }
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("a ticket that cannot be read makes the queue unreadable, one that is gone does not", async () => {
  const root = makeTempDir();
  try {
    const lane = join(root, "queue", "long");
    mkdirSync(lane, { recursive: true });
    writeFileSync(join(root, "queue-cores"), "8");
    const ticket = join(lane, "000000001");
    writeFileSync(ticket, JSON.stringify({ cores: 2, what: "cargo test", who: "wt-a" }));
    let code: string | null = null;
    const adapter = new GocchaPlacesAdapter({
      coresFile: join(root, "queue-cores"),
      livenessChecker: async () => null,
      queueDir: join(root, "queue"),
      statFn: ((path: string) => {
        if (code && path === ticket) throw Object.assign(new Error(code), { code });
        return statSync(path);
      }) as typeof statSync,
    });
    const look = async () => {
      const { jobs, status } = await adapter.read(Date.now());
      return [status, jobs.length];
    };
    assert.deepEqual(await look(), ["ok", 1]);
    code = "EACCES";
    assert.deepEqual(await look(), ["unreadable", 0]);
    code = "ENOENT";
    assert.deepEqual(await look(), ["ok", 0]);
    code = null;
    writeFileSync(ticket, JSON.stringify({ cores: 2, what: "x".repeat(20_000), who: "wt-a" }));
    assert.deepEqual(await look(), ["unreadable", 0]);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("GocchaPlacesAdapter without queue-cores reports elsewhere tickets with places.py lane limits, and unconfigured when empty", async () => {
  const root = makeTempDir();
  try {
    const queueDir = join(root, "queue");
    const longDir = join(queueDir, "long");
    const coresFile = join(root, "missing-queue-cores");
    mkdirSync(longDir, { recursive: true });

    const adapter = new GocchaPlacesAdapter({
      coresFile,
      cpuCount: () => 12,
      deadCheckIntervalMs: 0,
      deadMinAgeMs: 0,
      livenessChecker: async (tickets) => new Set(tickets.map((t) => t.path)),
      queueDir,
    });

    // No queue-cores and no tickets -> unconfigured
    const emptySnap = await adapter.read(Date.now());
    assert.equal(emptySnap.status, "unconfigured");
    assert.deepEqual(emptySnap.lanes, []);

    // Ticket queued via elsewhere -> ok, with short=3 and long=cpuCount (12)
    const ticket = join(longDir, "000000001");
    writeFileSync(
      ticket,
      JSON.stringify({
        cores: 5,
        started: Math.floor(Date.now() / 1000),
        what: "capture scene",
        who: "wt-cap",
      }),
    );
    const activeSnap = await adapter.read(Date.now() + 1000);
    assert.equal(activeSnap.status, "ok");
    assert.equal(activeSnap.jobs.length, 1);
    assert.deepEqual(activeSnap.lanes, [
      { id: "short", reserved_slots: 0, running: 0, total_slots: 3, waiting: 0 },
      { id: "long", reserved_slots: 5, running: 1, total_slots: 12, waiting: 0 },
    ]);

    // Ticket finishes -> back to unconfigured
    unlinkSync(ticket);
    const afterSnap = await adapter.read(Date.now() + 2000);
    assert.equal(afterSnap.status, "unconfigured");
    assert.deepEqual(afterSnap.lanes, []);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("hashJobId stays stable across in-place ticket rewrites on filesystems without birthtime", async () => {
  const root = makeTempDir();
  try {
    const queueDir = join(root, "queue");
    const longDir = join(queueDir, "long");
    const coresFile = join(root, "queue-cores");
    mkdirSync(longDir, { recursive: true });
    writeFileSync(coresFile, "17\n");

    const ticket = join(longDir, "000000001");
    writeFileSync(ticket, JSON.stringify({ cores: 5, what: "cargo test", who: "wt-a" }));
    let fakeCtimeMs = 1_700_000_000_000;
    let fakeMtimeMs = 1_700_000_000_000;
    const noBirthStat = (path: string): Stats => {
      const real = statSync(path);
      if (path === ticket) {
        return Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
          birthtimeMs: 0,
          ctimeMs: fakeCtimeMs,
          mtimeMs: fakeMtimeMs,
        }) as Stats;
      }
      return real;
    };

    const adapter = new GocchaPlacesAdapter({
      coresFile,
      deadMinAgeMs: 60_000,
      livenessChecker: async (tickets) => new Set(tickets.map((t) => t.path)),
      queueDir,
      statFn: noBirthStat,
    });

    const t0 = Date.parse("2026-01-01T00:00:00.000Z");
    const waitingSnap = await adapter.read(t0);
    const idBefore = waitingSnap.jobs[0]?.job_id;
    assert.ok(idBefore);
    assert.equal(waitingSnap.jobs[0]?.started_at, null);
    assert.equal(waitingSnap.jobs[0]?.enqueued_basis, "first_seen");

    // Ticket is rewritten in place when job starts: ctime and mtime advance, inode stays same
    fakeCtimeMs += 5_000;
    fakeMtimeMs += 5_000;
    writeFileSync(
      ticket,
      JSON.stringify({
        cores: 5,
        started: Math.floor((t0 + 5_000) / 1000),
        what: "cargo test",
        who: "wt-a",
      }),
    );
    const runningSnap = await adapter.read(t0 + 5_000);
    assert.equal(runningSnap.jobs[0]?.job_id, idBefore);
    assert.ok(runningSnap.jobs[0]?.started_at !== null);

    // Ticket unlinked and recreated later gets a distinct job_id even if inode is reused
    unlinkSync(ticket);
    await adapter.read(t0 + 10_000);
    fakeCtimeMs += 5_000;
    fakeMtimeMs += 5_000;
    writeFileSync(ticket, JSON.stringify({ cores: 5, what: "cargo test", who: "wt-a" }));
    const recycledSnap = await adapter.read(t0 + 15_000);
    assert.ok(recycledSnap.jobs[0]?.job_id);
    assert.notEqual(recycledSnap.jobs[0]?.job_id, idBefore);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("macOS lsof liveness checker uses a positive control and treats missing control as unknown", async () => {
  const root = makeTempDir();
  try {
    const ticketPath = join(root, "000000001");
    writeFileSync(ticketPath, "{}");
    const ticketIno = statSync(ticketPath).ino;

    // Failing lsof returning exit code 1 with empty stdout (control missing) -> null (unknown), never empty set
    const failingChecker = createDarwinLsofChecker(async () => ({ code: 1, stdout: "" }));
    const unknown = await failingChecker([{ ino: ticketIno, path: ticketPath }]);
    assert.equal(unknown, null);

    // Working lsof that reports only the control file -> empty set (ticket confirmed dead)
    const deadChecker = createDarwinLsofChecker(async (paths) => {
      const controlIno = statSync(paths[0] as string).ino;
      return { code: 0, stdout: `p123\ni${controlIno}\n` };
    });
    const dead = await deadChecker([{ ino: ticketIno, path: ticketPath }]);
    assert.ok(dead !== null);
    assert.equal(dead.size, 0);

    // Real lsof on darwin sees an open ticket and reports a closed ticket as dead
    if (process.platform === "darwin") {
      const openTicket = join(root, "000000002");
      writeFileSync(openTicket, "{}");
      const openFd = openSync(openTicket, "r");
      try {
        const realChecker = createDarwinLsofChecker();
        const alive = await realChecker([
          { ino: ticketIno, path: ticketPath },
          { ino: statSync(openTicket).ino, path: openTicket },
        ]);
        assert.ok(alive !== null);
        assert.equal(alive.has(openTicket), true);
        assert.equal(alive.has(ticketPath), false);
      } finally {
        closeSync(openFd);
      }
    }
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

// Item L: queue reports split by actual JSON bytes under server limit; 413 halves & retries; drops only unfittable single record
test("QueueMonitor splits large multi-source reports under byte limit and halves on 413 without losing fitting records", async () => {
  const root = makeTempDir();
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  try {
    const now = Date.parse("2026-06-01T12:00:00.000Z");
    const makeFakeJobs = (prefix: string, count: number, started: string | null) =>
      Array.from({ length: count }, (_, i) => ({
        enqueued_at: new Date(now - 60_000 + i * 10).toISOString(),
        enqueued_basis: "file_time" as const,
        job_id: `${prefix}-job-${String(i).padStart(4, "0")}-${"x".repeat(40)}`,
        kind: "test" as const,
        label: "cargo test",
        lane: "long",
        priority: false,
        slots: 2,
        started_at: started,
        worktree: `worktree-${prefix}-${String(i).padStart(3, "0")}`,
      }));

    // Part 1: 3 sources x 100 jobs + 200 newly started records (> 143 KB combined) -> split under 131,072 bytes, 0 dropped
    const adapters = [1, 2, 3].map((n) => ({
      adapterName: "goccha-places",
      async read(nowMs: number) {
        return {
          adapter: "goccha-places",
          jobs: makeFakeJobs(`s${n}`, 100, new Date(nowMs - 5_000).toISOString()),
          lanes: [{ id: "long", reserved_slots: 10, running: 100, total_slots: 14, waiting: 0 }],
          observed_at: new Date(nowMs).toISOString(),
          source_id: `src-${n}`,
          status: "ok" as const,
          truncated: false,
        };
      },
      sourceId: `src-${n}`,
    }));

    const sentBytes: number[] = [];
    const receivedRecords: string[] = [];
    const monitor1 = new QueueMonitor(makeConfig(home), {
      adapters,
      fetchFn: async (_url, init) => {
        const raw = String(init?.body ?? "");
        const bytes = Buffer.byteLength(raw);
        sentBytes.push(bytes);
        if (bytes > PERF.queueMaxPostBytes) return new Response("too large", { status: 413 });
        const parsed = JSON.parse(raw) as { records: Array<{ job_id: string }> };
        for (const rec of parsed.records) receivedRecords.push(rec.job_id);
        return new Response("{}", { status: 200 });
      },
    });
    const out1 = await monitor1.pollOnce(now);
    assert.equal(out1.posted, true);
    assert.ok(sentBytes.length >= 2, `expected multi-POST split, got ${sentBytes.length}`);
    for (const b of sentBytes) {
      assert.ok(b <= PERF.queueMaxPostBytes, `POST exceeded server limit: ${b}`);
    }
    assert.equal(receivedRecords.length, 300);

    // Part 2: Server enforces a stricter limit (returns 413) -> halve batch and retry; drop only 1 oversized record
    const home2 = join(root, "home2");
    mkdirSync(home2, { recursive: true });
    let phase = 0;
    const adapter2 = {
      adapterName: "goccha-places",
      async read(nowMs: number) {
        phase += 1;
        const jobs =
          phase === 1
            ? [
                ...Array.from({ length: 10 }, (_, i) => ({
                  enqueued_at: new Date(nowMs - 10_000).toISOString(),
                  enqueued_basis: "file_time" as const,
                  job_id: `fit-${i}`,
                  kind: "test" as const,
                  label: "cargo test",
                  lane: "long",
                  priority: false,
                  slots: 1,
                  started_at: new Date(nowMs - 5_000).toISOString(),
                  worktree: "wt",
                })),
                {
                  enqueued_at: new Date(nowMs - 10_000).toISOString(),
                  enqueued_basis: "file_time" as const,
                  job_id: `oversized-${"z".repeat(120)}`,
                  kind: "test" as const,
                  label: "cargo test",
                  lane: "long",
                  priority: false,
                  slots: 1,
                  started_at: new Date(nowMs - 5_000).toISOString(),
                  worktree: "w".repeat(120),
                },
              ]
            : [];
        return {
          adapter: "goccha-places",
          jobs,
          lanes: [
            { id: "long", reserved_slots: 1, running: jobs.length, total_slots: 14, waiting: 0 },
          ],
          observed_at: new Date(nowMs).toISOString(),
          source_id: "src-small",
          status: "ok" as const,
          truncated: false,
        };
      },
      sourceId: "src-small",
    };
    const deliveredSmall: string[] = [];
    let saw413 = false;
    const monitor2 = new QueueMonitor(makeConfig(home2), {
      adapters: [adapter2],
      fetchFn: async (_url, init) => {
        const raw = String(init?.body ?? "");
        const bytes = Buffer.byteLength(raw);
        // Reject payloads over 520 bytes so the batch of 11 records triggers 413 halving,
        // and the single oversized record (~540+ bytes) cannot fit alone while every fit-i (~260 bytes) fits!
        if (bytes > 520) {
          saw413 = true;
          return new Response("too large", { status: 413 });
        }
        const parsed = JSON.parse(raw) as { records: Array<{ job_id: string }> };
        for (const rec of parsed.records) deliveredSmall.push(rec.job_id);
        return new Response("{}", { status: 200 });
      },
    });
    await monitor2.pollOnce(now);
    assert.equal(saw413, true);
    assert.equal(deliveredSmall.length, 10);
    assert.ok(deliveredSmall.every((id) => id.startsWith("fit-")));
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

// Item O: without birthtime, persist first-seen time + path + inode in queue-state.json so job_id survives restart
test("job_id without birthtime survives QueueMonitor restart via persisted first-seen path and inode", async () => {
  const root = makeTempDir();
  const home = join(root, "home");
  const longDir = join(root, "queue", "long");
  mkdirSync(home, { recursive: true });
  mkdirSync(longDir, { recursive: true });
  writeFileSync(join(root, "cores"), "17");
  const ticket = join(longDir, "000000001");
  writeFileSync(ticket, JSON.stringify({ cores: 5, what: "cargo test", who: "wt-a" }));

  const fakeStat = (path: string) => {
    const real = statSync(path);
    return Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
      birthtimeMs: 0,
      ino: 77777,
    });
  };

  try {
    const t0 = Date.parse("2026-06-01T12:00:00.000Z");
    const makeAdapter = () =>
      new GocchaPlacesAdapter({
        coresFile: join(root, "cores"),
        livenessChecker: async (tickets) => new Set(tickets.map((t) => t.path)),
        queueDir: join(root, "queue"),
        statFn: fakeStat,
      });

    const monitor1 = new QueueMonitor(makeConfig(home), {
      adapters: [makeAdapter()],
      fetchFn: async () => new Response("{}", { status: 200 }),
    });
    const r1 = await monitor1.pollOnce(t0);
    const jobBefore = r1.snapshots[0]?.jobs[0];
    assert.ok(jobBefore);
    assert.equal(jobBefore.enqueued_basis, "first_seen");
    assert.equal(jobBefore.enqueued_at, new Date(t0).toISOString());

    // Simulate daemon restart: brand new QueueMonitor and fresh GocchaPlacesAdapter 30 seconds later
    const monitor2 = new QueueMonitor(makeConfig(home), {
      adapters: [makeAdapter()],
      fetchFn: async () => new Response("{}", { status: 200 }),
    });
    const r2 = await monitor2.pollOnce(t0 + 30_000);
    const jobAfter = r2.snapshots[0]?.jobs[0];
    assert.ok(jobAfter);
    assert.equal(jobAfter.job_id, jobBefore.job_id);
    assert.equal(jobAfter.enqueued_at, jobBefore.enqueued_at);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
