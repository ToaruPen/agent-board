import assert from "node:assert/strict";
import test from "node:test";
import type { EventEnvelope } from "../src/shared/envelope.js";
import type { T3ThreadRow } from "../src/shared/t3.js";
import { handleMcpRequest } from "../src/worker/mcp.js";
import { BoardService, MemoryBoardBackend } from "../src/worker/store.js";

function service(): BoardService {
  const board = new BoardService(new MemoryBoardBackend());
  const now = new Date().toISOString();
  board.heartbeat("machine-a", "0.2.0", 0, now);
  const events: EventEnvelope[] = [
    {
      cli: "codex",
      cli_version: "test",
      cwd: "/workspace/alpha",
      event_id: "mcp-1",
      event_name: "UserPromptSubmit",
      occurred_at: now,
      prompt: "Write the demo docs",
      repo: {
        branch: "main",
        host: "github.com",
        name: "alpha",
        slug: "org/alpha",
        worktree: false,
      },
      sender_version: "0.2.0",
      session_id: "mcp-session",
      v: 1,
    },
    {
      cli: "claude-code",
      cli_version: "test",
      cwd: "/workspace/beta",
      event_id: "mcp-2",
      event_name: "PermissionRequest",
      occurred_at: now,
      prompt: "Deploy beta",
      sender_version: "0.2.0",
      session_id: "mcp-waiting",
      tool_name: "Bash",
      v: 1,
    },
    {
      cli: "claude-code",
      cli_version: "test",
      cwd: "/workspace/alpha",
      event_id: "mcp-3",
      event_name: "UserPromptSubmit",
      occurred_at: now,
      prompt: "Finish run",
      repo: {
        branch: "main",
        host: "github.com",
        name: "alpha",
        slug: "org/alpha",
        worktree: false,
      },
      sender_version: "0.2.0",
      session_id: "mcp-done",
      v: 1,
    },
    {
      cli: "claude-code",
      cli_version: "test",
      cwd: "/workspace/alpha",
      event_id: "mcp-4",
      event_name: "Stop",
      occurred_at: now,
      sender_version: "0.2.0",
      session_id: "mcp-done",
      v: 1,
    },
  ];
  board.ingest("machine-a", events, now, now);
  return board;
}

async function call(board: BoardService, body: unknown): Promise<Record<string, unknown>> {
  const response = await handleMcpRequest(
    new Request("https://example.invalid/mcp", {
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
      method: "POST",
    }),
    board,
  );
  const parsed: unknown = await response.json();
  if (typeof parsed !== "object" || parsed === null) throw new Error("bad MCP response");
  return parsed as Record<string, unknown>;
}

test("MCP lists read-only tools and answers session, summary, filter, and run queries", async () => {
  const board = service();
  const init = await call(board, { id: 1, jsonrpc: "2.0", method: "initialize", params: {} });
  assert.ok(init.result);
  const list = await call(board, { id: 2, jsonrpc: "2.0", method: "tools/list" });
  const tools = (list.result as { tools: Array<{ description: string; name: string }> }).tools;
  assert.deepEqual(
    tools.map((tool) => tool.name),
    [
      "get_board_summary",
      "list_sessions",
      "get_session",
      "get_recent_events",
      "list_runs",
      "get_machine_queues",
      "list_t3_threads",
    ],
  );
  // Tool descriptions state what is inferred.
  const summaryTool = tools.find((t) => t.name === "get_board_summary");
  assert.ok(summaryTool?.description.toLowerCase().includes("inferred"));
  const runsTool = tools.find((t) => t.name === "list_runs");
  assert.ok(runsTool?.description.toLowerCase().includes("inferred"));

  const got = await call(board, {
    id: 3,
    jsonrpc: "2.0",
    method: "tools/call",
    params: { arguments: { session_id: "mcp-session" }, name: "get_session" },
  });
  const result = got.result as { structuredContent: { session: { title: string } } };
  assert.equal(result.structuredContent.session.title, "Write the demo docs");

  const events = await call(board, {
    id: 4,
    jsonrpc: "2.0",
    method: "tools/call",
    params: {
      arguments: { limit: 9999, session_id: "mcp-session" },
      name: "get_recent_events",
    },
  });
  const eventResult = events.result as { structuredContent: { events: unknown[] } };
  assert.equal(eventResult.structuredContent.events.length, 1);

  // get_board_summary
  const summaryRes = await call(board, {
    id: 5,
    jsonrpc: "2.0",
    method: "tools/call",
    params: { arguments: {}, name: "get_board_summary" },
  });
  const summary = (
    summaryRes.result as {
      structuredContent: {
        projects: Array<{ basis: string; key: string; waiting: number; working: number }>;
        waiting: Array<{ session_id: string }>;
        working: number;
      };
    }
  ).structuredContent;
  assert.equal(summary.working, 1);
  assert.equal(summary.waiting.length, 1);
  assert.equal(summary.waiting[0]?.session_id, "mcp-waiting");
  const alphaProj = summary.projects.find((p) => p.key === "org/alpha");
  assert.equal(alphaProj?.basis, "git");
  assert.equal(alphaProj?.working, 1);
  const betaProj = summary.projects.find((p) => p.key === "beta");
  assert.equal(betaProj?.basis, "path");
  assert.equal(betaProj?.waiting, 1);

  // list_sessions with state and project filters
  const waitingSessions = await call(board, {
    id: 6,
    jsonrpc: "2.0",
    method: "tools/call",
    params: { arguments: { state: "waiting" }, name: "list_sessions" },
  });
  const waitingList = (
    waitingSessions.result as { structuredContent: { sessions: Array<{ session_id: string }> } }
  ).structuredContent.sessions;
  assert.deepEqual(
    waitingList.map((s) => s.session_id),
    ["mcp-waiting"],
  );

  const alphaSessions = await call(board, {
    id: 7,
    jsonrpc: "2.0",
    method: "tools/call",
    params: { arguments: { project: "org/alpha" }, name: "list_sessions" },
  });
  const alphaList = (
    alphaSessions.result as { structuredContent: { sessions: Array<{ session_id: string }> } }
  ).structuredContent.sessions;
  assert.equal(alphaList.length, 2);

  // list_runs
  const runsRes = await call(board, {
    id: 8,
    jsonrpc: "2.0",
    method: "tools/call",
    params: { arguments: { session_id: "mcp-done" }, name: "list_runs" },
  });
  const runsBody = (
    runsRes.result as {
      structuredContent: {
        runs: Array<{ outcome: string; session_id: string }>;
        truncated: boolean;
      };
    }
  ).structuredContent;
  assert.equal(runsBody.truncated, false);
  assert.equal(runsBody.runs.length, 1);
  assert.equal(runsBody.runs[0]?.outcome, "completed");
});

test("MCP get_board_summary includes T3-only running and waiting threads in projects and waiting", async () => {
  const board = new BoardService(new MemoryBoardBackend());
  const now = new Date().toISOString();
  board.heartbeat("machine-t3", "0.2.0", 0, now, ["t3"]);
  board.ingestT3(
    "machine-t3",
    {
      machine_id: "machine-t3",
      observed_at: now,
      projects: [
        { name: "gamma", project_id: "proj-gamma" },
        { name: "delta", project_id: "proj-delta" },
      ],
      status: "ok",
    },
    [
      {
        cwd: "/workspace/gamma",
        link: "https://app.t3.codes/threads/th-run",
        machine_id: "machine-t3",
        model: "claude-opus-4",
        parent_thread_id: null,
        project_id: "proj-gamma",
        provider: "claude-agent",
        repo: {
          branch: "feat/x",
          host: "github.com",
          name: "gamma",
          slug: "org/gamma",
          worktree: false,
        },
        running_since: now,
        settled: false,
        state: "running",
        thread_id: "th-run",
        title: "Running T3 task",
        updated_at: now,
        waiting_since: null,
      },
      {
        cwd: null,
        link: "https://app.t3.codes/threads/th-wait",
        machine_id: "machine-t3",
        model: "gpt-5",
        parent_thread_id: null,
        project_id: "proj-delta",
        provider: "codex",
        repo: null,
        running_since: null,
        settled: false,
        state: "waiting",
        thread_id: "th-wait",
        title: "Waiting T3 task",
        updated_at: now,
        waiting_since: now,
      },
    ],
  );

  const listRes = await call(board, { id: 1, jsonrpc: "2.0", method: "tools/list" });
  const tools = (listRes.result as { tools: Array<{ description: string; name: string }> }).tools;
  const summaryDesc = tools.find((t) => t.name === "get_board_summary")?.description ?? "";
  assert.ok(summaryDesc.includes("T3 Code"), "tool description must explain T3-only rows");

  const summaryRes = await call(board, {
    id: 2,
    jsonrpc: "2.0",
    method: "tools/call",
    params: { arguments: {}, name: "get_board_summary" },
  });
  const sc = (
    summaryRes.result as {
      structuredContent: {
        projects: Array<{
          key: string;
          threads: number;
          waiting: number;
          working: number;
          working_threads: number;
        }>;
        waiting: Array<{
          machine_id: string;
          project: { key: string };
          source: string;
          thread_id?: string;
          title: string;
        }>;
        working: number;
        working_threads: number;
      };
    }
  ).structuredContent;

  assert.equal(sc.working, 1);
  assert.equal(sc.working_threads, 1);
  assert.equal(sc.waiting.length, 1);
  assert.equal(sc.waiting[0]?.source, "t3");
  assert.equal(sc.waiting[0]?.thread_id, "th-wait");
  assert.equal(sc.waiting[0]?.project.key, "delta");

  const gamma = sc.projects.find((p) => p.key === "org/gamma");
  const delta = sc.projects.find((p) => p.key === "delta");
  assert.ok(gamma);
  assert.equal(gamma.working, 1);
  assert.equal(gamma.working_threads, 1);
  assert.equal(gamma.threads, 1);
  assert.ok(delta);
  assert.equal(delta.waiting, 1);
  assert.equal(delta.working, 0);
  assert.equal(delta.threads, 1);
});

test("the waiting filter finds a session whose question only T3 Code reported", async () => {
  const board = service();
  const now = new Date().toISOString();
  const row: T3ThreadRow = {
    cwd: "/workspace/alpha",
    link: null,
    machine_id: "machine-a",
    model: null,
    parent_thread_id: null,
    project_id: "p",
    provider: "codex",
    repo: null,
    running_since: null,
    settled: false,
    state: "waiting",
    thread_id: "t1",
    title: "",
    updated_at: now,
    waiting_since: new Date(Date.now() + 1000).toISOString(),
  };
  board.ingestT3(
    "machine-a",
    { machine_id: "machine-a", observed_at: now, projects: [], status: "ok" },
    [row],
  );
  const read = async (args: Record<string, string>) => {
    const reply = await call(board, {
      id: 1,
      jsonrpc: "2.0",
      method: "tools/call",
      params: { arguments: args, name: "list_sessions" },
    });
    const body = reply.result as { structuredContent: { sessions: { session_id: string }[] } };
    return body.structuredContent.sessions.map((each) => each.session_id).sort();
  };
  assert.deepEqual(await read({ state: "waiting" }), ["mcp-session", "mcp-waiting"]);
  assert.deepEqual(await read({ state: "working" }), []);
  assert.equal((await read({ project: "org/alpha" })).length, 2);
});
