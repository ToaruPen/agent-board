import assert from "node:assert/strict";
import test from "node:test";
import type { MachineRow, SessionRow, SubagentInfo } from "../src/shared/envelope.js";
import {
  QUIET_MS,
  STALE_MS,
  joinThreads,
  lastActivityAt,
  sessionState,
  summarizeBoard,
} from "../src/shared/status.js";
import type { T3ThreadRow } from "../src/shared/t3.js";

const NOW = Date.parse("2026-01-02T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();

function agent(id: string, seenMs: number, status: SubagentInfo["status"] = "running") {
  return {
    agent_id: id,
    agent_type: "reviewer",
    last_event_at: ago(seenMs),
    last_tool: null,
    started_at: ago(seenMs + 1000),
    status,
    stop_basis: null,
    stopped_at: null,
  } satisfies SubagentInfo;
}

function row(id: string, over: Partial<SessionRow> = {}): SessionRow {
  return {
    activity: "running",
    attention: "none",
    attention_evidence: null,
    background_tasks: [],
    board_seq: 1,
    cli: "claude-code",
    cwd: "/example/demo",
    dropped_tool_events: 0,
    last_event_at: ago(1000),
    last_message: "",
    last_prompt: "",
    last_run: null,
    last_tool: null,
    last_tool_phase: null,
    lifecycle: "active",
    machine_id: "machine-a",
    model: null,
    observed_at: null,
    parent_session_id: null,
    repo: null,
    run: null,
    session_id: id,
    subagent_count: 0,
    subagents: [],
    t3_thread_id: null,
    title: "",
    tool_pulses: 0,
    ...over,
  };
}

function machine(id: string, beatMs: number): MachineRow {
  return { last_heartbeat_at: ago(beatMs), machine_id: id, sender_version: "0", spool_depth: 0 };
}

test("a silent run is quiet, not working, unless one of its subagents moves", () => {
  const silent = row("a", { last_event_at: ago(QUIET_MS + 1000) });
  assert.equal(sessionState(silent, true, NOW), "quiet");
  const helped = { ...silent, subagents: [agent("s", 1000)] };
  assert.equal(sessionState(helped, true, NOW), "working");
  assert.equal(lastActivityAt(helped), ago(1000));
});

test("an offline machine makes every active state unconfirmed, and never an ended one", () => {
  assert.equal(sessionState(row("a"), false, NOW), "unconfirmed");
  assert.equal(sessionState(row("a", { attention: "needs_input" }), false, NOW), "unconfirmed");
  assert.equal(sessionState(row("a", { lifecycle: "ended" }), false, NOW), "ended");
});

test("a session silent for a day is stale, but a person can still be waited for", () => {
  const old = { last_event_at: ago(STALE_MS + 1000) };
  assert.equal(sessionState(row("a", { ...old, activity: "idle" }), true, NOW), "stale");
  assert.equal(sessionState(row("a", { ...old, attention: "needs_input" }), true, NOW), "waiting");
});

test("the headline counts distinct working agents and leaves out everything else", () => {
  const sum = summarizeBoard(
    [
      row("main", {
        background_tasks: [
          { count: 2, type: "monitor" },
          { count: 1, type: "subagent" },
        ],
        subagents: [agent("s1", 1000), agent("s2", QUIET_MS + 1000), agent("s3", 0, "stopped")],
      }),
      // The parent finished its turn; its background subagent still works.
      row("parent-idle", { activity: "idle", subagents: [agent("s4", 1000)] }),
      row("waits", { attention: "needs_approval" }),
      row("quiet", { last_event_at: ago(QUIET_MS + 1000), machine_id: "machine-b" }),
      row("gone", { machine_id: "offline", subagents: [agent("s5", 1000)] }),
      row("never-seen-machine", { machine_id: "unlisted" }),
      row("ended", { lifecycle: "ended" }),
    ],
    [machine("machine-a", 1000), machine("machine-b", 1000), machine("offline", 600_000)],
    NOW,
  );
  assert.equal(sum.working, 3);
  assert.equal(sum.working_main, 1);
  assert.equal(sum.working_subagents, 2);
  assert.equal(sum.waiting, 1);
  assert.equal(sum.quiet, 1);
  assert.equal(sum.idle, 1);
  assert.equal(sum.unconfirmed, 2);
  assert.deepEqual(
    sum.machines.map((m) => [m.machine_id, m.online, m.working]),
    [
      ["machine-a", true, 3],
      ["machine-b", true, 0],
      ["offline", false, 0],
    ],
  );
});

function thread(id: string, over: Partial<T3ThreadRow> = {}): T3ThreadRow {
  return {
    cwd: "/example/demo",
    link: null,
    machine_id: "machine-a",
    model: null,
    parent_thread_id: null,
    project_id: "p",
    provider: "claudeAgent",
    repo: null,
    running_since: ago(60_000),
    settled: false,
    state: "running",
    thread_id: id,
    title: "",
    updated_at: ago(1000),
    waiting_since: null,
    ...over,
  };
}

test("a T3 thread counts only when no hook session can stand for it", () => {
  const ids = (threads: T3ThreadRow[], sessions: SessionRow[]) =>
    joinThreads(sessions, threads, NOW).threads.map((each) => each.thread_id);
  const known = row("known", { t3_thread_id: "t1" });
  assert.deepEqual(ids([thread("t1"), thread("t2")], [known]), ["t2"]);
  // Ended after the run was seen: the thread list is only behind.
  assert.deepEqual(ids([thread("t1")], [{ ...known, lifecycle: "ended" }]), []);
  // Ended before the run was seen: the thread went on in a session that no hook reports.
  const over = row("old", {
    last_event_at: ago(600_000),
    lifecycle: "ended",
    t3_thread_id: "t1",
  });
  assert.deepEqual(ids([thread("t1")], [over]), ["t1"]);
  // The hook session rests, but the thread began to run or to ask after its last event.
  const rests = row("rests", { activity: "idle", last_event_at: ago(600_000), t3_thread_id: "t1" });
  assert.deepEqual(ids([thread("t1")], [rests]), ["t1"]);
  // Same folder and CLI without a thread id may be the same agent, so it is not counted twice.
  assert.deepEqual(ids([thread("t1")], [row("maybe")]), []);
  assert.deepEqual(ids([thread("t1", { provider: "antigravity" })], [row("other")]), ["t1"]);
  assert.deepEqual(ids([thread("t1", { state: "idle" })], []), []);
});

test("threads join the headline of an online machine only", () => {
  const sum = summarizeBoard(
    [row("main")],
    [machine("machine-a", 1000), machine("offline", 600_000)],
    NOW,
    undefined,
    [
      thread("t1", { provider: "antigravity" }),
      thread("t2", { provider: "antigravity", state: "waiting" }),
      thread("t3", { machine_id: "offline" }),
    ],
  );
  assert.equal(sum.working, 2);
  assert.equal(sum.working_threads, 1);
  assert.equal(sum.waiting, 1);
});

test("one unnamed session stands for one T3 thread, not for all in its folder", () => {
  const thread = (id: string): T3ThreadRow => ({
    cwd: "/example/demo",
    link: null,
    machine_id: "machine-a",
    model: null,
    parent_thread_id: null,
    project_id: "p",
    provider: "claudeAgent",
    repo: null,
    running_since: ago(5000),
    settled: false,
    state: "running",
    thread_id: id,
    title: "",
    updated_at: ago(1000),
    waiting_since: null,
  });
  const alone = (sessions: SessionRow[]) =>
    joinThreads(sessions, [thread("t1"), thread("t2")], NOW).threads.length;
  assert.equal(alone([row("a")]), 1);
  const named = row("b", { t3_thread_id: "t2" });
  assert.equal(alone([row("a"), named]), 0);
});

test("a subagent that waits for a person is not at work", () => {
  const waiting = row("a", {
    attention: "needs_approval",
    attention_evidence: { agent_id: "asks", at: ago(1000), event_name: "PermissionRequest" },
    subagents: [agent("asks", 1000), agent("works", 1000)],
  });
  const summary = summarizeBoard([waiting], [machine("machine-a", 0)], NOW);
  assert.equal(summary.waiting, 1);
  assert.equal(summary.working, 1);
});

test("several subagents can wait at once", () => {
  const wait = (agent_id: string) => ({
    agent_id,
    at: ago(1000),
    event_name: "PermissionRequest",
    kind: "needs_approval" as const,
    tool_name: "Bash",
  });
  const waiting = row("a", {
    attention: "needs_approval",
    attention_evidence: { agent_id: "first", at: ago(1000), event_name: "PermissionRequest" },
    subagents: [agent("first", 1000), agent("second", 1000), agent("works", 1000)],
    waiters: [wait("first"), wait("second")],
  });
  const summary = summarizeBoard([waiting], [machine("machine-a", 0)], NOW);
  assert.equal(summary.waiting, 1);
  assert.equal(summary.working_subagents, 1);
});

const told = (sessions: SessionRow[], threads: T3ThreadRow[]) => {
  const { idle, stale, waiting, working } = summarizeBoard(
    sessions,
    [machine("machine-a", 0)],
    NOW,
    undefined,
    threads,
  );
  return { idle, stale, waiting, working };
};
const asks = thread("t1", { state: "waiting", waiting_since: ago(5000) });

test("a question only T3 Code knows about makes its session wait, and counts once", () => {
  const silent = row("a", { last_event_at: ago(60_000), t3_thread_id: "t1" });
  const waits = { idle: 0, stale: 0, waiting: 1, working: 0 };
  assert.deepEqual(told([silent], [asks]), waits);
  assert.deepEqual(told([{ ...silent, activity: "idle" }], [asks]), waits);
  assert.deepEqual(told([{ ...silent, t3_thread_id: null }], [asks]), waits);
  const [joined] = joinThreads([silent], [asks], NOW).sessions;
  assert.equal(joined?.attention, "needs_input");
  assert.equal(joined?.attention_evidence?.at, asks.waiting_since);
  // The main agent was heard after the question: it was answered, and the thread list is behind.
  const answered = { ...silent, last_event_at: ago(1000) };
  assert.deepEqual(told([answered], [asks]), { ...waits, waiting: 0, working: 1 });
  const helped = { ...answered, subagents: [agent("sub", 1000)] };
  assert.deepEqual(told([helped], [asks]), { ...waits, waiting: 0, working: 2 });
  // A subagent that goes on working, or that stops, is not an answer.
  const busy = { ...silent, subagents: [agent("sub", 1000)] };
  assert.deepEqual(told([busy], [asks]), { ...waits, working: 1 });
  const stopped = { ...silent, subagents: [agent("sub", 1000, "stopped")] };
  assert.deepEqual(told([stopped], [asks]), waits);
});

test("a session its thread has left behind is not counted next to the thread", () => {
  const runs = thread("t1");
  const only = { idle: 0, stale: 0, waiting: 0, working: 1 };
  const old = row("a", { last_event_at: ago(STALE_MS + 60_000), t3_thread_id: "t1" });
  assert.deepEqual(told([old], [runs]), only);
  assert.deepEqual(told([{ ...old, t3_thread_id: null }], [runs]), { ...only, stale: 1 });
  const rests = row("a", { activity: "idle", last_event_at: ago(600_000), t3_thread_id: "t1" });
  assert.deepEqual(told([rests], [runs]), only);
  // Its subagent still works, before and after its own next event.
  for (const seen of [120_000, 1000]) {
    const parent = { ...rests, subagents: [agent("sub", seen)] };
    assert.deepEqual(told([parent], [runs]), { ...only, working: 2 });
  }
  // A subagent waits for an approval while the main agent begins a run that only T3 Code reports.
  const wait = { agent_id: "sub", at: ago(300_000), event_name: "PermissionRequest" };
  const asked = {
    ...rests,
    attention: "needs_approval" as const,
    attention_evidence: wait,
    subagents: [agent("sub", 300_000)],
    waiters: [{ ...wait, kind: "needs_approval" as const, tool_name: "Bash" }],
  };
  assert.deepEqual(told([asked], [runs]), { ...only, waiting: 1, working: 0 });
  const [both] = joinThreads([asked], [runs], NOW).sessions;
  assert.equal(both?.run?.started_at, runs.running_since);
  assert.equal(both?.waiters?.[0]?.agent_id, "sub");
  // The turn just ended and the thread list is behind.
  assert.deepEqual(told([{ ...rests, last_event_at: ago(1000) }], [runs]), {
    ...only,
    idle: 1,
    working: 0,
  });
  // A long tool call is silent, but it is the same run.
  const quiet = row("a", { last_event_at: ago(QUIET_MS + 60_000), t3_thread_id: "t1" });
  assert.deepEqual(told([quiet], [runs]), { ...only, working: 0 });
  // An approval that the hooks reported stays, whatever the thread list says.
  const approval = row("a", {
    attention: "needs_approval",
    attention_evidence: { at: ago(600_000), event_name: "PermissionRequest" },
    last_event_at: ago(600_000),
    t3_thread_id: "t1",
  });
  assert.deepEqual(told([approval], [runs]), { ...only, waiting: 1, working: 0 });
});
