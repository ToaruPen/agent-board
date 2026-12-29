import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SenderConfig } from "../src/sender/config.js";
import { type T3CliRunner, T3Manager } from "../src/sender/t3.js";
import type { CommandResult } from "../src/shared/dialogue.js";
import type { EventEnvelope } from "../src/shared/envelope.js";
import { applyEvent } from "../src/shared/normalizer.js";
import { PERF } from "../src/shared/perf.js";
import { joinThreads } from "../src/shared/status.js";
import { parseT3IngestBody, t3DialogueThreadId } from "../src/shared/t3-wire.js";
import { BoardDurableObject } from "../src/worker/board-do.js";
import workerEntry, { type Env } from "../src/worker/index.js";
import { handleMcpRequest } from "../src/worker/mcp.js";
import { BoardService, MemoryBoardBackend, SqlBoardBackend } from "../src/worker/store.js";
import { createSqliteStorage } from "./sqlite-helper.js";

function makeTempDir(prefix = "agent-board-t3-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeConfig(home: string, extra: Partial<SenderConfig> = {}): SenderConfig {
  writeFileSync(join(home, "token"), "test-token");
  return {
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
    ...extra,
  };
}

test("T3Manager polls list/show, reads repo from worktreePath, validates links, executes send/start via stdin without shell, and survives restart between running and reply", async () => {
  const root = makeTempDir();
  const home = join(root, "home");
  const repoDir = join(root, "alpha-main");
  const wtGitDir = join(repoDir, ".git", "worktrees", "wt-1");
  const wtDir = join(root, "wt-1-checkout");
  mkdirSync(home, { recursive: true });
  mkdirSync(wtGitDir, { recursive: true });
  mkdirSync(wtDir, { recursive: true });
  writeFileSync(join(repoDir, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(
    join(repoDir, ".git", "config"),
    '[remote "origin"]\n\turl = git@github.com:org/alpha-main.git\n',
  );
  writeFileSync(join(wtDir, ".git"), `gitdir: ${wtGitDir}\n`);
  writeFileSync(join(wtGitDir, "commondir"), "../..\n");
  writeFileSync(join(wtGitDir, "HEAD"), "ref: refs/heads/feat/t3-branch\n");

  const postedPayloads: Array<Record<string, unknown>> = [];
  const fakeFetch: typeof fetch = async (_url, init) => {
    if (typeof init?.body === "string") {
      postedPayloads.push(JSON.parse(init.body) as Record<string, unknown>);
    }
    return new Response("{}", { status: 200 });
  };

  try {
    const cfg = makeConfig(home, { t3Projects: [wtDir] });
    const spawnCalls: Array<{ args: string[]; stdin?: string }> = [];
    const results: Array<{ messageId: string; result: CommandResult }> = [];
    let runComplete = false;
    let threadWaiting = false;

    const fakeRunner: T3CliRunner = async (_bin, args, options) => {
      spawnCalls.push({ args, ...(options.stdin !== undefined ? { stdin: options.stdin } : {}) });
      if (args[0] === "thread" && args[1] === "list") {
        return {
          code: 0,
          stderr: "",
          stdout: JSON.stringify([
            {
              link: "https://app.t3.codes/threads/th-1",
              model: "claude-opus-4",
              parentThreadId: null,
              projectId: "proj-1",
              providerInstanceId: "claude-agent",
              settled: false,
              status: "running",
              threadId: "th-1",
              title: "Active thread",
              updatedAt: "2026-01-01T00:00:00.000Z",
              waitingForInput: false,
            },
            {
              link: "https://evil.invalid/phish",
              model: "gpt-5",
              parentThreadId: null,
              projectId: "proj-1",
              providerInstanceId: "codex",
              settled: false,
              status: "completed",
              threadId: "th-2",
              title: "Idle thread",
              updatedAt: "2026-01-01T00:00:00.000Z",
              waitingForInput: false,
            },
          ]),
          timedOut: false,
        };
      }
      if (args[0] === "thread" && args[1] === "show") {
        const tid = args[args.length - 1];
        if (tid === "th-1") {
          return {
            code: 0,
            stderr: "",
            stdout: JSON.stringify({
              error: null,
              messages: [
                { role: "assistant", runId: "r-1", text: "Private msg must not leak in poll" },
              ],
              thread: {
                activeRunId: "r-1",
                branch: "feat/t3-branch",
                latestRunId: "r-1",
                link: "https://app.t3.codes/threads/th-1",
                model: "claude-opus-4",
                pendingRequestCount: 0,
                projectId: "proj-1",
                providerInstanceId: "claude-agent",
                settled: false,
                status: "running",
                threadId: "th-1",
                title: "Active thread",
                updatedAt: "2026-01-01T00:00:05.000Z",
                worktreePath: wtDir,
              },
            }),
            timedOut: false,
          };
        }
        if (tid === "th-new") {
          return {
            code: 0,
            stderr: "",
            stdout: JSON.stringify({
              error: null,
              messages: [
                { role: "user", runId: "run-new", text: "prompt" },
                { role: "assistant", runId: "run-new", text: "All tests pass now." },
              ],
              thread: {
                activeRunId: runComplete ? null : "run-new",
                latestRunId: "run-new",
                link: "https://app.t3.codes/threads/th-new",
                pendingRequestCount: threadWaiting ? 1 : 0,
                projectId: "proj-1",
                providerInstanceId: "claude-agent",
                settled: false,
                status: threadWaiting ? "waiting" : runComplete ? "completed" : "running",
                threadId: "th-new",
                title: "Started thread",
                updatedAt: "2026-01-01T00:01:00.000Z",
                waitingForInput: threadWaiting,
                worktreePath: wtDir,
              },
            }),
            timedOut: false,
          };
        }
      }
      if (args[0] === "thread" && args[1] === "start") {
        return {
          code: 0,
          stderr: "",
          stdout: JSON.stringify({ runId: "run-new", threadId: "th-new" }),
          timedOut: false,
        };
      }
      if (args[0] === "thread" && args[1] === "send") {
        return {
          code: 0,
          stderr: "",
          stdout: JSON.stringify({ runId: "run-new", threadId: "th-new" }),
          timedOut: false,
        };
      }
      return { code: 1, stderr: "unknown", stdout: "", timedOut: false };
    };

    const mgr1 = new T3Manager(cfg, {
      fetchFn: fakeFetch,
      reportResult: async (messageId, result) => {
        results.push({ messageId, result });
        return true;
      },
      runner: fakeRunner,
    });

    const poll = await mgr1.pollOnce(Date.parse("2026-01-01T00:00:10.000Z"));
    assert.equal(poll.posted, true);
    // Project name is the main checkout folder name ("alpha-main"), not the worktree folder!
    assert.equal(poll.source.projects[0]?.name, "alpha-main");
    assert.equal(poll.source.projects[0]?.project_id, "proj-1");
    const th1 = poll.threads.find((t) => t.thread_id === "th-1");
    const th2 = poll.threads.find((t) => t.thread_id === "th-2");
    assert.equal(th1?.repo?.slug, "org/alpha-main");
    assert.equal(th1?.repo?.branch, "feat/t3-branch");
    assert.equal(th1?.repo?.worktree, true);
    assert.equal(th1?.running_since, "2026-01-01T00:00:10.000Z");
    // Bad link rejected to null
    assert.equal(th2?.link, null);
    // Message texts NEVER leave in poll report
    assert.equal(JSON.stringify(postedPayloads[0]).includes("Private msg must not leak"), false);

    // Injection attempts in ids are rejected before spawning
    await mgr1.executeCommand({
      body: "hello",
      kind: "t3_send",
      message_id: "msg-inj-1",
      thread_id: "--evil-flag",
    });
    assert.equal(results[results.length - 1]?.result.reason, "invalid_thread_id");

    // Start with an unknown project is rejected before spawning
    await mgr1.executeCommand({
      body: "hello",
      kind: "t3_start",
      message_id: "msg-unk-proj",
      project_id: "proj-not-reported",
    });
    assert.equal(results[results.length - 1]?.result.reason, "unknown_project");

    // Valid t3_start with shell metacharacters in body passes body via stdin ("-") with no shell
    const injectionBody = "$(touch /tmp/pwned) && --wait `whoami`";
    await mgr1.executeCommand({
      body: injectionBody,
      kind: "t3_start",
      message_id: "msg-start-1",
      project_id: "proj-1",
    });
    const startCall = spawnCalls.find((c) => c.args[1] === "start");
    assert.deepEqual(startCall?.args, ["thread", "start", "--json", "proj-1", "-"]);
    assert.equal(startCall?.stdin, injectionBody);
    // Reported running first, then running with thread_id
    assert.ok(
      results.some(
        (r) =>
          r.messageId === "msg-start-1" && r.result.status === "running" && !r.result.thread_id,
      ),
    );
    assert.ok(
      results.some(
        (r) =>
          r.messageId === "msg-start-1" &&
          r.result.status === "running" &&
          r.result.thread_id === "th-new",
      ),
    );

    // Simulate daemon RESTART between running and reply!
    const mgr2 = new T3Manager(cfg, {
      fetchFn: fakeFetch,
      reportResult: async (messageId, result) => {
        results.push({ messageId, result });
        return true;
      },
      runner: fakeRunner,
    });
    const spawnsBeforeReexec = spawnCalls.length;
    // Re-executing the same message_id after restart must NOT spawn again
    await mgr2.executeCommand({
      body: injectionBody,
      kind: "t3_start",
      message_id: "msg-start-1",
      project_id: "proj-1",
    });
    assert.equal(spawnCalls.length, spawnsBeforeReexec);

    // Run finishes -> next poll reads final assistant reply and reports answered
    runComplete = true;
    await mgr2.pollOnce(Date.parse("2026-01-01T00:02:00.000Z"));
    const finalRes = results.find(
      (r) => r.messageId === "msg-start-1" && r.result.status === "answered",
    );
    assert.equal(finalRes?.result.reply, "All tests pass now.");

    // The thread waits for an answer, and this board does not show the question: nothing is sent.
    runComplete = false;
    threadWaiting = true;
    await mgr2.executeCommand({
      body: "follow up",
      kind: "t3_send",
      message_id: "msg-wait-1",
      thread_id: "th-new",
    });
    const waitRes = results.find(
      (r) => r.messageId === "msg-wait-1" && r.result.status === "failed",
    );
    assert.equal(waitRes?.result.reason, "question_waiting");
    assert.equal(
      spawnCalls.some((call) => call.args[1] === "send"),
      false,
    );
    assert.equal(
      results.some((r) => r.messageId === "msg-wait-1" && r.result.status === "answered"),
      false,
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

// A T3 Code stand-in with one thread whose runs the test moves by hand.
function fakeT3() {
  const t3 = {
    accepts: true as boolean | ((result: CommandResult) => boolean),
    afterSend: null as Record<string, unknown> | null,
    list: [] as unknown[],
    error: null as string | null,
    messages: [] as Array<{ role: string; runId: string; text: string }>,
    sendResult: { delivery: "started", runId: "run-2", threadId: "th-1" } as Record<
      string,
      unknown
    >,
    sends: 0,
    thread: { activeRunId: null, latestRunId: "run-1", status: "completed" } as Record<
      string,
      unknown
    >,
  };
  const runner: T3CliRunner = async (_bin, args) => {
    const ok = (value: unknown) => ({
      code: 0,
      stderr: "",
      stdout: JSON.stringify(value),
      timedOut: false,
    });
    if (args[1] === "send" || args[1] === "start") {
      t3.sends += 1;
      if (t3.afterSend) t3.thread = t3.afterSend;
      return ok(t3.sendResult);
    }
    if (args[1] === "show") {
      return ok({
        error: t3.error,
        messages: t3.messages,
        thread: { projectId: "proj-1", threadId: "th-1", title: "Demo", ...t3.thread },
      });
    }
    return ok(t3.list);
  };
  const results: CommandResult[] = [];
  const reportResult = async (_id: string, result: CommandResult) => {
    const taken = typeof t3.accepts === "function" ? t3.accepts(result) : t3.accepts;
    if (taken) results.push(result);
    return taken;
  };
  return { reportResult, results, runner, t3 };
}

async function withHome(run: (cfg: SenderConfig) => Promise<void>): Promise<void> {
  const home = makeTempDir();
  try {
    await run(makeConfig(home));
  } finally {
    rmSync(home, { force: true, recursive: true });
  }
}

const hookEvent = (event_name: EventEnvelope["event_name"], occurred_at: string): EventEnvelope =>
  ({
    cli: "claude-code",
    cwd: "/example/demo",
    event_id: `e-${occurred_at}`,
    event_name,
    occurred_at,
    session_id: "sess-1",
    t3_thread_id: "th-1",
    tool_name: "AskUserQuestion",
  }) as EventEnvelope;

const okFetch: typeof fetch = async () => new Response("{}", { status: 200 });
const SEND = { body: "go on", kind: "t3_send", message_id: "m-1", thread_id: "th-1" } as const;

test("a T3 reply always comes from the instructed run, never from the one before it", () =>
  withHome(async (cfg) => {
    const { reportResult, results, runner, t3 } = fakeT3();
    t3.messages = [{ role: "assistant", runId: "run-1", text: "Old answer" }];
    const manager = new T3Manager(cfg, { fetchFn: okFetch, reportResult, runner });
    await manager.executeCommand(SEND);
    assert.deepEqual(
      results.map((r) => [r.status, r.accepted ?? false]),
      [
        ["running", false],
        ["running", true],
      ],
    );
    t3.thread = { activeRunId: null, latestRunId: "run-2", status: "completed" };
    t3.messages.push({ role: "assistant", runId: "run-2", text: "New answer" });
    await manager.pollOnce();
    assert.deepEqual(results.at(-1), { reply: "New answer", status: "answered" });
  }));

test("a thread that asks something gets no instruction, and an answer by accident is told", () =>
  withHome(async (cfg) => {
    const { reportResult, results, runner, t3 } = fakeT3();
    const manager = new T3Manager(cfg, { fetchFn: okFetch, reportResult, runner });
    t3.thread = { activeRunId: "run-1", latestRunId: "run-1", status: "waiting" };
    await manager.executeCommand(SEND);
    assert.deepEqual(results.at(-1), { reason: "question_waiting", status: "failed" });
    t3.thread = {};
    const silent: T3CliRunner = async (bin, args, options) =>
      args[1] === "show"
        ? { code: 1, stderr: "", stdout: "", timedOut: false }
        : runner(bin, args, options);
    await new T3Manager(cfg, { fetchFn: okFetch, reportResult, runner: silent }).executeCommand({
      ...SEND,
      message_id: "m-2",
    });
    assert.deepEqual(results.at(-1), { reason: "thread_unreadable", status: "failed" });
    assert.equal(t3.sends, 0);
    // The question comes up between the look and the send.
    t3.thread = { activeRunId: "run-1", latestRunId: "run-1", status: "running" };
    t3.sendResult = { delivery: "answered", requestId: "req-1", threadId: "th-1" };
    t3.messages = [{ role: "assistant", runId: "run-1", text: "private" }];
    await manager.executeCommand({ ...SEND, message_id: "m-3" });
    assert.equal(t3.sends, 1);
    assert.deepEqual(results.at(-1), { reason: "answered_question", status: "failed" });
  }));

test("a T3 result the Worker missed is reported again after a restart, without a second send", () =>
  withHome(async (cfg) => {
    const { reportResult, results, runner, t3 } = fakeT3();
    const options = { fetchFn: okFetch, reportResult, runner };
    t3.accepts = false;
    t3.afterSend = { activeRunId: null, latestRunId: "run-2", status: "completed" };
    t3.messages = [{ role: "assistant", runId: "run-2", text: "Finished" }];
    await new T3Manager(cfg, options).executeCommand(SEND);
    assert.deepEqual(results, []);
    t3.accepts = true;
    const restarted = new T3Manager(cfg, options);
    await restarted.executeCommand(SEND);
    assert.deepEqual(results, [{ reply: "Finished", status: "answered" }]);
    assert.equal(t3.sends, 1);
    await restarted.pollOnce();
    assert.equal(results.length, 1);
  }));

test("a reply is never taken from a run that cannot be tied to the instruction", () =>
  withHome(async (cfg) => {
    const { reportResult, results, runner, t3 } = fakeT3();
    t3.sendResult = { delivery: "started", runId: "run-9", threadId: "th-1" };
    t3.messages = [{ role: "assistant", runId: "run-9", text: "For somebody else" }];
    t3.thread = { activeRunId: null, latestRunId: "run-9", status: "completed" };
    const manager = new T3Manager(cfg, { fetchFn: okFetch, reportResult, runner });
    await manager.executeCommand(SEND);
    assert.deepEqual(results.at(-1), { reason: "reply_not_found", status: "failed" });
  }));

test("an instruction is not sent when its record cannot be written first", () =>
  withHome(async (cfg) => {
    const { reportResult, results, runner, t3 } = fakeT3();
    writeFileSync(join(cfg.home, "t3-runs"), "not a folder");
    const manager = new T3Manager(cfg, { fetchFn: okFetch, reportResult, runner });
    await manager.executeCommand(SEND);
    assert.deepEqual(results, [{ reason: "state_unwritable", status: "failed" }]);
    assert.equal(t3.sends, 0);
  }));

test("two daemons on one home never send the same instruction twice", () =>
  withHome(async (cfg) => {
    const { reportResult, runner, t3 } = fakeT3();
    t3.thread = { activeRunId: "run-2", latestRunId: "run-2", status: "running" };
    const options = { fetchFn: okFetch, reportResult, runner };
    const resident = new T3Manager(cfg, options);
    const once = new T3Manager(cfg, options);
    await resident.executeCommand(SEND);
    await once.pollOnce();
    await once.executeCommand(SEND);
    await new T3Manager(cfg, options).executeCommand(SEND);
    assert.equal(t3.sends, 1);
    const other = { ...SEND, message_id: "m-both" };
    await Promise.all([resident.executeCommand(other), once.executeCommand(other)]);
    assert.equal(t3.sends, 2);
  }));

test("an instruction offered again after its result was refused is reported, not sent", () =>
  withHome(async (cfg) => {
    const { reportResult, results, runner, t3 } = fakeT3();
    t3.afterSend = { activeRunId: null, latestRunId: "run-2", status: "completed" };
    t3.messages = [{ role: "assistant", runId: "run-2", text: "Finished" }];
    // The daemon counts a 409 as final, so the Worker may still offer the instruction later.
    const manager = new T3Manager(cfg, { fetchFn: okFetch, reportResult, runner });
    await manager.executeCommand(SEND);
    await manager.executeCommand(SEND);
    await new T3Manager(cfg, { fetchFn: okFetch, reportResult, runner }).executeCommand(SEND);
    assert.equal(t3.sends, 1);
    assert.deepEqual(results.at(-1), { reply: "Finished", status: "answered" });
  }));

test("settled instructions do not use up the room for open ones", () =>
  withHome(async (cfg) => {
    const { reportResult, results, runner, t3 } = fakeT3();
    const manager = new T3Manager(cfg, { fetchFn: okFetch, reportResult, runner });
    for (let i = 0; i < 70; i += 1) {
      const runId = `run-${i + 2}`;
      t3.sendResult = { delivery: "started", runId, threadId: "th-1" };
      t3.afterSend = { activeRunId: null, latestRunId: runId, status: "completed" };
      t3.messages = [{ role: "assistant", runId, text: "Finished" }];
      await manager.executeCommand({ ...SEND, message_id: `m-${i}` });
    }
    assert.equal(t3.sends, 70);
    assert.deepEqual(results.at(-1), { reply: "Finished", status: "answered" });
  }));

test("the Worker takes a result for a T3 instruction it had put back in the queue", () => {
  const at = (minutes: number) =>
    new Date(Date.parse("2026-01-01T00:00:00.000Z") + minutes * 60_000).toISOString();
  const service = new BoardService(new MemoryBoardBackend());
  service.heartbeat("machine-a", "0.2.0", 0, at(0), ["t3"]);
  const { source, threads } = parseT3IngestBody(
    {
      source: { observed_at: at(0), projects: [{ name: "demo", project_id: "p-1" }], status: "ok" },
      threads: [
        { project_id: "p-1", state: "idle", thread_id: "th-1", title: "", updated_at: at(0) },
      ],
    },
    "machine-a",
    at(0),
  );
  service.ingestT3("machine-a", source, threads);
  const sent = service.createT3Message("machine-a", "th-1", "go on", at(0));
  assert.equal(service.offerCommands("machine-a", at(1)).length, 1);
  // The report of the handover is lost, and a sender without T3 support beats next.
  service.heartbeat("machine-a", "0.1.0", 0, at(60));
  assert.equal(service.listThread(sent.thread_id, 10)[0]?.status, "queued");
  const result: CommandResult = { reply: "Finished", status: "answered" };
  const done = service.reportResult("machine-a", sent.message_id, result, at(61));
  assert.equal(done.message.status, "answered");
  assert.equal(done.replyMessage?.body, "Finished");
});

test("a record that cannot be read still stops a second send", () =>
  withHome(async (cfg) => {
    const { reportResult, results, runner, t3 } = fakeT3();
    t3.thread = { activeRunId: "run-2", latestRunId: "run-2", status: "running" };
    const options = { fetchFn: okFetch, reportResult, runner };
    await new T3Manager(cfg, options).executeCommand(SEND);
    const dir = join(cfg.home, "t3-runs");
    for (const name of readdirSync(dir)) writeFileSync(join(dir, name), "{");
    await new T3Manager(cfg, options).executeCommand(SEND);
    assert.equal(t3.sends, 1);
    assert.deepEqual(results.at(-1), { reason: "delivery_unknown", status: "failed" });
  }));

test("what the T3 CLI prints on failure stays on the machine", () =>
  withHome(async (cfg) => {
    const { reportResult, results, runner, t3 } = fakeT3();
    const failing: T3CliRunner = async (bin, args, options) =>
      args[1] === "send"
        ? {
            code: 1,
            stderr: "denied: /example/private demo-credential",
            stdout: "",
            timedOut: false,
          }
        : runner(bin, args, options);
    const manager = new T3Manager(cfg, { fetchFn: okFetch, reportResult, runner: failing });
    await manager.executeCommand(SEND);
    assert.deepEqual(results.at(-1), { reason: "t3_failed", status: "failed" });
    t3.error = "crashed in /example/private";
    t3.afterSend = { activeRunId: null, latestRunId: "run-2", status: "failed" };
    await new T3Manager(cfg, { fetchFn: okFetch, reportResult, runner }).executeCommand({
      ...SEND,
      message_id: "m-err",
    });
    assert.deepEqual(results.at(-1), { reason: "run_failed", status: "failed" });
  }));

test("every open instruction gets its turn when there are more than one poll can check", () =>
  withHome(async (cfg) => {
    const { reportResult, runner, t3 } = fakeT3();
    const shown = new Set<string>();
    const watching: T3CliRunner = (bin, args, options) => {
      if (args[1] === "show") shown.add(args.at(-1) ?? "");
      return runner(bin, args, options);
    };
    t3.thread = { activeRunId: "run-1", latestRunId: "run-1", status: "running" };
    const manager = new T3Manager(cfg, { fetchFn: okFetch, reportResult, runner: watching });
    for (let i = 0; i < 20; i += 1) {
      await manager.executeCommand({ ...SEND, message_id: `m-${i}`, thread_id: `th-${i}` });
    }
    shown.clear();
    await manager.pollOnce(Date.now() + 60_000);
    assert.equal(shown.size, PERF.t3MaxShowsPerPoll);
    await manager.pollOnce(Date.now() + 120_000);
    assert.equal(shown.size, 20);
  }));

test("an answer of an unknown shape is not an empty thread list", () =>
  withHome(async (cfg) => {
    const { runner, t3 } = fakeT3();
    cfg.t3Projects = ["/example/demo"];
    const manager = new T3Manager(cfg, { fetchFn: okFetch, runner });
    for (const answer of [{}, null]) {
      t3.list = answer as unknown as unknown[];
      assert.equal((await manager.pollOnce()).source.status, "unavailable");
    }
    t3.list = [];
    assert.equal((await manager.pollOnce()).source.status, "ok");
  }));

test("a new thread is reported until the Worker knows it, and with the reply", () =>
  withHome(async (cfg) => {
    const { reportResult, results, runner, t3 } = fakeT3();
    writeFileSync(
      join(cfg.home, "t3-state.json"),
      JSON.stringify({ projects: [{ name: "demo", project_id: "proj-1" }] }),
    );
    let lost = 1;
    t3.accepts = (result) => {
      if (result.thread_id && lost > 0) {
        lost -= 1;
        return false;
      }
      return true;
    };
    t3.thread = { activeRunId: "run-2", latestRunId: "run-2", status: "running" };
    const manager = new T3Manager(cfg, { fetchFn: okFetch, reportResult, runner });
    await manager.executeCommand({
      body: "begin",
      kind: "t3_start",
      message_id: "m-2",
      project_id: "proj-1",
    });
    assert.deepEqual(results.at(-1), { accepted: true, status: "running", thread_id: "th-1" });
    t3.thread = { activeRunId: null, latestRunId: "run-2", status: "completed" };
    t3.messages = [{ role: "assistant", runId: "run-2", text: "Begun" }];
    await manager.pollOnce();
    assert.deepEqual(results.at(-1), { reply: "Begun", status: "answered", thread_id: "th-1" });
  }));

test("a new run of a thread starts its own clock", () =>
  withHome(async (cfg) => {
    const { runner, t3 } = fakeT3();
    cfg.t3Projects = ["/example/demo"];
    const at = Date.parse("2026-01-01T00:00:00.000Z");
    const running = (run: string) => {
      t3.thread = { activeRunId: run, latestRunId: run, status: "running" };
      t3.list = [{ projectId: "proj-1", status: "running", threadId: "th-1", title: "Demo" }];
    };
    const manager = new T3Manager(cfg, { fetchFn: okFetch, runner });
    const since = async (ms: number) =>
      (await manager.pollOnce(at + ms)).threads.find((t) => t.thread_id === "th-1")?.running_since;
    running("run-1");
    const first = await since(0);
    assert.equal(await since(60_000), first);
    running("run-2");
    assert.equal(await since(120_000), new Date(at + 120_000).toISOString());
  }));

// Hook-known threads that `list` leaves out, each with the answer `show` gives for it.
function unlistedThreads(
  cfg: SenderConfig,
  count: number,
  { hooks = true, now }: { hooks?: boolean; now?: () => number } = {},
) {
  const shown: Record<string, Record<string, unknown>> = {};
  const fails = new Set<string>();
  const looks: string[] = [];
  const runner: T3CliRunner = async (_bin, args) => {
    const id = String(args.at(-1));
    looks.push(id);
    const thread = { projectId: "proj-1", threadId: id, title: "Demo", ...shown[id] };
    const code = fails.has(id) ? 1 : 0;
    return { code, stderr: "", stdout: JSON.stringify({ messages: [], thread }), timedOut: false };
  };
  const manager = new T3Manager(cfg, { fetchFn: okFetch, runner, ...(now ? { now } : {}) });
  for (let i = 1; i <= count; i += 1) {
    shown[`th-${i}`] = { latestRunId: "run-1", pendingRequestCount: 0, status: "completed" };
    if (hooks) manager.observeEnvelope({ t3_thread_id: `th-${i}` } as EventEnvelope, T0);
  }
  const asks = (id: string, ...questions: string[]) => {
    shown[id] = {
      activeRunId: "run-1",
      latestRunId: "run-1",
      pendingQuestionRequestIds: questions,
      pendingRequestCount: Math.max(1, questions.length),
      status: "running",
    };
  };
  return { asks, fails, looks, manager, shown };
}
const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const iso = (ms: number) => new Date(T0 + ms).toISOString();

test("a question that takes the place of an answered one starts its own wait", () =>
  withHome(async (cfg) => {
    const { asks, manager } = unlistedThreads(cfg, 1);
    const poll = async (ms: number) => (await manager.pollOnce(T0 + ms)).threads[0];
    asks("th-1", "q1");
    assert.equal((await poll(0))?.waiting_since, iso(0));
    assert.equal((await poll(60_000))?.waiting_since, iso(0));
    // The answer to q1 reaches the hooks, then the same run asks q2.
    const session = {
      ...applyEvent(null, hookEvent("PostToolUse", iso(95_000)), iso(95_000), "machine-a"),
    };
    assert.equal(session.attention, "none");
    asks("th-1", "q2");
    for (const ms of [120_000, 180_000, 420_000]) {
      const thread = await poll(ms);
      assert.ok(thread);
      assert.equal(thread.waiting_since, iso(120_000));
      const [joined] = joinThreads([session], [thread], T0 + ms).sessions;
      assert.equal(joined?.attention, "needs_input");
    }
    // Another question joins and nothing is settled. Then the older one is answered.
    asks("th-1", "q2", "q3");
    assert.equal((await poll(480_000))?.waiting_since, iso(120_000));
    asks("th-1", "q3");
    assert.equal((await poll(540_000))?.waiting_since, iso(540_000));
    // An approval instead of a question, and back.
    asks("th-1");
    assert.equal((await poll(600_000))?.waiting_since, iso(600_000));
    assert.equal((await poll(660_000))?.waiting_since, iso(600_000));
    asks("th-1", "q4");
    assert.equal((await poll(720_000))?.waiting_since, iso(720_000));
  }));

test("threads only the hooks know, and what they wait for, survive a restart", () =>
  withHome(async (cfg) => {
    // More than one poll can look at, and no hook after the restart.
    const count = PERF.t3MaxShowsPerPoll + 10;
    const first = unlistedThreads(cfg, count);
    for (let i = 1; i <= count; i += 1) first.asks(`th-${i}`, "q1");
    for (let minute = 0; minute < 5; minute += 1)
      await first.manager.pollOnce(T0 + minute * 60_000);
    const second = unlistedThreads(cfg, count, { hooks: false });
    for (let i = 1; i <= count; i += 1) second.asks(`th-${i}`, "q1");
    for (let minute = 5; minute < 10; minute += 1) {
      const { threads } = await second.manager.pollOnce(T0 + minute * 60_000);
      assert.equal(threads.filter((thread) => thread.state === "waiting").length, count);
      assert.ok(threads.every((thread) => String(thread.waiting_since) < iso(5 * 60_000)));
    }
  }));

test("a hook-known thread is remembered even when the daemon stops before the first poll", () =>
  withHome(async (cfg) => {
    unlistedThreads(cfg, 1);
    const { manager } = unlistedThreads(cfg, 1, { hooks: false });
    assert.equal((await manager.pollOnce(T0 + 60_000)).threads.length, 1);
  }));

// Every status T3 Code has, as `show` and `list` give it. Only a pending request means a person.
const T3_STATES: Array<[status: string, withRun: string, withoutRun: string, listed: string]> = [
  ["idle", "running", "idle", "idle"],
  ["preparing", "running", "running", "running"],
  ["queued", "running", "running", "running"],
  ["starting", "running", "running", "running"],
  ["running", "running", "running", "running"],
  ["waiting", "running", "idle", "running"],
  ["completed", "running", "idle", "idle"],
  ["interrupted", "running", "idle", "idle"],
  ["cancelled", "running", "idle", "idle"],
  ["rolled_back", "running", "idle", "idle"],
  ["failed", "running", "failed", "failed"],
];

test("every status of T3 Code has one meaning, and a pending request always means waiting", () =>
  withHome(async (cfg) => {
    for (const [status, withRun, withoutRun, listed] of T3_STATES) {
      for (const pendingRequestCount of [0, 1]) {
        const expected = (value: string) => (pendingRequestCount ? "waiting" : value);
        // Threads that `list` leaves out are read with `show`.
        const { manager, shown } = unlistedThreads(cfg, 1);
        for (const [activeRunId, value] of [
          ["run-1", withRun],
          [null, withoutRun],
        ] as const) {
          shown["th-1"] = { activeRunId, latestRunId: "run-1", pendingRequestCount, status };
          const { threads } = await manager.pollOnce(T0);
          assert.equal(threads[0]?.state, expected(value), `${status}, run ${activeRunId}`);
        }
        const { runner, t3 } = fakeT3();
        t3.thread = { projectId: null };
        const waitingForInput = pendingRequestCount > 0;
        t3.list = [{ projectId: "proj-1", status, threadId: "th-2", title: "", waitingForInput }];
        const lister = new T3Manager(
          { ...cfg, t3Projects: ["/example/demo"] },
          { fetchFn: okFetch, runner },
        );
        const { threads } = await lister.pollOnce(T0);
        const row = threads.find((thread) => thread.thread_id === "th-2");
        assert.equal(row?.state, expected(listed), `${status} from the list`);
      }
    }
  }));

test("a thread that waits for its background work asks nobody", () =>
  withHome(async (cfg) => {
    const { reportResult, results, runner, t3 } = fakeT3();
    cfg.t3Projects = ["/example/demo"];
    const manager = new T3Manager(cfg, { fetchFn: okFetch, reportResult, runner });
    const state = async () => (await manager.pollOnce()).threads[0]?.state;
    const watch = {
      pendingBackgroundTasks: [{ awaited: true, kind: "pull_request_watch", taskId: "w-1" }],
      status: "waiting",
    };
    const due = { ...watch, activeRunId: null, latestRunId: "run-1", pendingRequestCount: 0 };
    const item = { ...watch, projectId: "proj-1", threadId: "th-1", title: "Demo" };
    t3.list = [{ ...item, waitingForInput: false }];
    t3.thread = due;
    assert.equal(await state(), "idle");
    // The run itself goes on next to it.
    t3.thread = { ...due, activeRunId: "run-1" };
    assert.equal(await state(), "running");
    // An instruction is sent, and its reply counts.
    t3.thread = due;
    t3.afterSend = { ...due, latestRunId: "run-2" };
    t3.messages = [{ role: "assistant", runId: "run-2", text: "Watching" }];
    await manager.executeCommand(SEND);
    assert.equal(t3.sends, 1);
    await manager.pollOnce();
    assert.deepEqual(results.at(-1), { reply: "Watching", status: "answered" });
    // A real question next to the watch still counts, in either answer.
    t3.thread = { ...due, pendingRequestCount: 1 };
    assert.equal(await state(), "waiting");
    await manager.executeCommand({ ...SEND, message_id: "m-2" });
    assert.deepEqual(results.at(-1), { reason: "question_waiting", status: "failed" });
    t3.list = [{ ...item, waitingForInput: true }];
    t3.thread = { projectId: null };
    assert.equal(await state(), "waiting");
  }));

test("a run next to background work keeps its start while other threads take the looks", () =>
  withHome(async (cfg) => {
    cfg.t3Projects = ["/example/demo"];
    const count = PERF.t3MaxShowsPerPoll + 1;
    const task = { awaited: true, kind: "subagent", taskId: "w-1" };
    const base = { pendingBackgroundTasks: [task], projectId: "proj-1", status: "waiting" };
    let works = true;
    let readable = true;
    const runner: T3CliRunner = async (_bin, args) => {
      const id = String(args.at(-1));
      const active = id === "th-0" && works ? "run-1" : null;
      const thread = { ...base, activeRunId: active, pendingRequestCount: 0, threadId: id };
      const list = Array.from({ length: count }, (_, i) => ({
        ...base,
        threadId: `th-${i}`,
        waitingForInput: false,
      }));
      const value = args[1] === "list" ? list : { messages: [], thread };
      const timedOut = args[1] === "show" && !readable;
      return { code: timedOut ? null : 0, stderr: "", stdout: JSON.stringify(value), timedOut };
    };
    const manager = new T3Manager(cfg, { fetchFn: okFetch, runner });
    const running = async (minute: number) =>
      (await manager.pollOnce(T0 + minute * 60_000)).threads
        .filter((thread) => thread.state === "running")
        .map((thread) => [thread.thread_id, thread.running_since]);
    for (let minute = 0; minute < 8; minute += 1) {
      assert.deepEqual(await running(minute), [["th-0", iso(0)]]);
    }
    // Without a look for long, nobody can say that it still runs.
    readable = false;
    assert.equal((await running(20)).length, 1);
    assert.equal((await running(30)).length, 0);
    readable = true;
    await running(31);
    assert.deepEqual(await running(32), [["th-0", iso(31 * 60_000)]]);
    works = false;
    await running(33);
    assert.equal((await running(34)).length, 0);
  }));

test("an instruction queued behind a run does not restart the clock of that run", () =>
  withHome(async (cfg) => {
    const { runner, t3 } = fakeT3();
    cfg.t3Projects = ["/example/demo"];
    const manager = new T3Manager(cfg, { fetchFn: okFetch, runner });
    const since = async (ms: number, active: string, latest: string) => {
      const item = { projectId: "proj-1", threadId: "th-1", title: "Demo", status: "running" };
      t3.list = [{ ...item, latestRunId: latest }];
      t3.thread = { activeRunId: active, latestRunId: latest, status: "running" };
      return (await manager.pollOnce(T0 + ms)).threads[0]?.running_since;
    };
    assert.equal(await since(0, "run-1", "run-1"), iso(0));
    for (const ms of [60_000, 540_000]) assert.equal(await since(ms, "run-1", "run-2"), iso(0));
    assert.equal(await since(600_000, "run-2", "run-2"), iso(600_000));
  }));

test("what a slow poll finds late is not older than an event during that poll", () =>
  withHome(async (cfg) => {
    let clock = T0;
    const now = () => {
      clock += 5_000;
      return clock;
    };
    const { asks, manager, shown } = unlistedThreads(cfg, 1, { now });
    asks("th-1", "q1");
    const { source, threads } = await manager.pollOnce();
    assert.ok(String(threads[0]?.waiting_since) > source.observed_at);
    // A turn ends during the poll, then a run begins that no hook reports.
    shown["th-1"] = { activeRunId: "run-2", latestRunId: "run-2", status: "running" };
    const next = await manager.pollOnce();
    const stopAt = new Date(Date.parse(next.source.observed_at) + 1_000).toISOString();
    const session = applyEvent(null, hookEvent("Stop", stopAt), stopAt, "machine-a");
    assert.equal(joinThreads([session], next.threads, clock).threads.length, 1);
  }));

test("a waiting thread stays while more threads want a look than one poll allows", () =>
  withHome(async (cfg) => {
    const count = PERF.t3MaxShowsPerPoll + 15;
    const { asks, fails, looks, manager } = unlistedThreads(cfg, count);
    asks("th-15", "q1");
    const poll = async (minute: number) => (await manager.pollOnce(T0 + minute * 60_000)).threads;
    for (let minute = 0; minute < 40; minute += 1) {
      looks.length = 0;
      const threads = await poll(minute);
      assert.ok(looks.length <= PERF.t3MaxShowsPerPoll);
      // Known after one look, and first in line from then on.
      const waiting = threads.find((thread) => thread.thread_id === "th-15");
      assert.equal(waiting?.state, "waiting");
      assert.equal(waiting?.waiting_since, iso(0));
      if (minute >= 2) assert.equal(threads.length, count);
    }
    // More threads at work than looks: every thread still gets its turn, and none goes away.
    for (let i = 1; i <= count; i += 1) if (i !== 20) asks(`th-${i}`, `q-${i}`);
    for (let minute = 40; minute < 60; minute += 1)
      assert.equal((await poll(minute)).length, count);
    asks("th-20", "q-20");
    for (let minute = 60; minute < 70; minute += 1) await poll(minute);
    const all = await poll(70);
    assert.equal(all.filter((thread) => thread.state === "waiting").length, count);
    // T3 Code no longer has it.
    fails.add("th-15");
    for (let minute = 71; minute < 75; minute += 1) await poll(minute);
    assert.equal(
      (await poll(75)).some((thread) => thread.thread_id === "th-15"),
      false,
    );
  }));

test("a thread nobody could look at for long is not reported any more", () =>
  withHome(async (cfg) => {
    let stuck = false;
    const { asks, manager } = unlistedThreads(cfg, 1);
    asks("th-1", "q1");
    const { runner } = manager as unknown as { runner: T3CliRunner };
    Object.assign(manager, {
      runner: (async (...args) =>
        stuck
          ? { code: null, stderr: "", stdout: "", timedOut: true }
          : runner(...args)) as T3CliRunner,
    });
    await manager.pollOnce(T0);
    stuck = true;
    const ids = async (minute: number) =>
      (await manager.pollOnce(T0 + minute * 60_000)).threads.map((thread) => thread.thread_id);
    assert.deepEqual(await ids(15), ["th-1"]);
    assert.deepEqual(await ids(16), []);
  }));

test("a long thread list is cut to what the Worker takes, working threads first", () =>
  withHome(async (cfg) => {
    const { runner, t3 } = fakeT3();
    cfg.t3Projects = ["/example/demo"];
    t3.list = Array.from({ length: 450 }, (_, i) => ({
      projectId: "proj-1",
      status: i === 449 ? "running" : "completed",
      threadId: `th-${i}`,
      title: "長い題名".repeat(30),
      updatedAt: new Date(Date.parse("2026-01-01T00:00:00.000Z") - i * 1000).toISOString(),
    }));
    t3.thread = { activeRunId: "run-1", latestRunId: "run-1", status: "running" };
    let body = "";
    const manager = new T3Manager(cfg, {
      fetchFn: async (_url, init) => {
        body = String(init?.body);
        return new Response("{}");
      },
      runner,
    });
    const { threads } = await manager.pollOnce();
    assert.ok(Buffer.byteLength(body) <= PERF.t3MaxPostBytes);
    assert.ok(threads.length > 50 && threads.length <= PERF.t3MaxThreadsPerMachine);
    assert.equal(threads[0]?.thread_id, "th-449");
    assert.equal(threads[1]?.thread_id, "th-0");
    parseT3IngestBody(JSON.parse(body), "machine-a", new Date().toISOString());
  }));

test("an instruction cut off by a daemon stop is reported as unknown, never sent again", () =>
  withHome(async (cfg) => {
    const { reportResult, results, runner, t3 } = fakeT3();
    // The CLI call never returns, as when the daemon dies around it.
    const hanging: T3CliRunner = (bin, args, options) =>
      args[1] === "send" ? new Promise(() => undefined) : runner(bin, args, options);
    const first = new T3Manager(cfg, { fetchFn: okFetch, reportResult, runner: hanging });
    void first.executeCommand(SEND);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const restarted = new T3Manager(cfg, { fetchFn: okFetch, reportResult, runner });
    await restarted.executeCommand(SEND);
    await restarted.pollOnce(Date.now() + 6 * 60_000);
    assert.deepEqual(results.at(-1), { reason: "delivery_unknown", status: "failed" });
    assert.equal(t3.sends, 0);
  }));

test("a running T3 instruction neither blocks the next one nor is offered twice", () => {
  const at = (ms: number) => new Date(Date.parse("2026-01-01T00:00:00.000Z") + ms).toISOString();
  const service = new BoardService(new MemoryBoardBackend());
  service.heartbeat("machine-a", "0.2.0", 0, at(0), ["t3"]);
  const { source, threads } = parseT3IngestBody(
    {
      source: { observed_at: at(0), projects: [{ name: "demo", project_id: "p-1" }], status: "ok" },
      threads: [
        { project_id: "p-1", state: "idle", thread_id: "th-1", title: "", updated_at: at(0) },
      ],
    },
    "machine-a",
    at(0),
  );
  service.ingestT3("machine-a", source, threads);
  const first = service.createT3Message("machine-a", "th-1", "one", at(1));
  service.offerCommands("machine-a", at(2));
  service.reportResult("machine-a", first.message_id, { status: "running" }, at(3));
  const second = service.createT3Message("machine-a", "th-1", "two", at(4));
  const ids = (ms: number) => service.offerCommands("machine-a", at(ms)).map((c) => c.message_id);
  // Pre-CLI running without acceptance keeps the next instruction blocked
  assert.deepEqual(ids(5), []);
  // Acceptance releases the next instruction immediately
  service.reportResult("machine-a", first.message_id, { accepted: true, status: "running" }, at(5));
  assert.deepEqual(ids(6), [second.message_id]);
  service.reportResult(
    "machine-a",
    second.message_id,
    { accepted: true, status: "running" },
    at(7),
  );
  assert.deepEqual(ids(PERF.dialogueExecTimeoutMs * 2), []);
  assert.deepEqual(ids(PERF.t3ReplyTimeoutMs + 120_000), []);
  const [stale] = service.listThread(first.thread_id, 10);
  assert.equal(stale?.status, "failed");
  assert.equal(stale?.reason, "timeout");
});

test("Worker T3 endpoints, dialogue routing, old sender isolation, expiry, disappeared threads, MCP, and CSRF protection", async () => {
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

    const env: Env = {
      BOARD: {
        get: () => ({ fetch: (req: Request) => doInstance.fetch(req) }),
        idFromName: () => ({ toString: () => "global" }),
      },
      ENVIRONMENT: "local",
      LOCAL_DEV_AUTH_BYPASS: "true",
    };

    const nowIso = new Date().toISOString();
    // Machine A supports t3; Machine B is an old sender (no features)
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
      new Request("https://board.internal/internal/heartbeat", {
        body: JSON.stringify({ machine_id: "machine-b", sender_version: "0.1.0", spool_depth: 0 }),
        method: "POST",
      }),
    );

    // Post T3 threads for machine-a
    const t3Body = {
      sent_at: nowIso,
      source: {
        observed_at: nowIso,
        projects: [{ name: "alpha", project_id: "proj-1" }],
        status: "ok",
      },
      threads: [
        {
          cwd: "/workspace/alpha",
          link: "https://app.t3.codes/threads/th-1",
          model: "claude-opus-4",
          parent_thread_id: null,
          project_id: "proj-1",
          provider: "claude-agent",
          repo: {
            branch: "main",
            host: "github.com",
            name: "alpha",
            slug: "org/alpha",
            worktree: false,
          },
          running_since: nowIso,
          settled: false,
          state: "running",
          thread_id: "th-1",
          title: "Running T3 thread",
          updated_at: nowIso,
          waiting_since: null,
        },
        {
          cwd: "/workspace/alpha",
          link: "https://app.t3.codes/threads/th-vanish",
          model: "claude-opus-4",
          parent_thread_id: null,
          project_id: "proj-1",
          provider: "claude-agent",
          repo: null,
          running_since: null,
          settled: false,
          state: "idle",
          thread_id: "th-vanish",
          title: "Will disappear",
          updated_at: nowIso,
          waiting_since: null,
        },
      ],
    };
    const rPost1 = await doInstance.fetch(
      new Request("https://board.internal/internal/t3", {
        body: JSON.stringify({ ...t3Body, machine_id: "machine-a" }),
        method: "POST",
      }),
    );
    assert.equal(rPost1.status, 200);
    assert.equal(pushed.filter((p) => (JSON.parse(p) as { type: string }).type === "t3").length, 1);

    // Replayed identical post does NOT re-broadcast
    const rPostDup = await doInstance.fetch(
      new Request("https://board.internal/internal/t3", {
        body: JSON.stringify({ ...t3Body, machine_id: "machine-a" }),
        method: "POST",
      }),
    );
    assert.equal(rPostDup.status, 200);
    assert.equal(pushed.filter((p) => (JSON.parse(p) as { type: string }).type === "t3").length, 1);

    // Cross-origin plain-text CSRF POST is rejected on ALL dialogue endpoints!
    for (const path of [
      "/api/sessions/s1/messages",
      "/api/muse/messages",
      "/api/t3/messages?machine=machine-a&thread=th-1",
      "/api/t3/start",
    ]) {
      const plainRes = await workerEntry.fetch(
        new Request(`https://board.example${path}`, {
          body: JSON.stringify({ body: "csrf", machine_id: "machine-a", project_id: "proj-1" }),
          headers: { "content-type": "text/plain", origin: "https://evil.example" },
          method: "POST",
        }),
        env,
      );
      assert.equal(plainRes.status, 415, `${path} must reject text/plain`);

      const crossOriginRes = await workerEntry.fetch(
        new Request(`https://board.example${path}`, {
          body: JSON.stringify({ body: "csrf", machine_id: "machine-a", project_id: "proj-1" }),
          headers: { "content-type": "application/json", origin: "https://evil.example" },
          method: "POST",
        }),
        env,
      );
      assert.equal(crossOriginRes.status, 403, `${path} must reject cross-origin`);
    }

    // Disabled/old machine cannot accept T3 commands
    const disabledStart = await workerEntry.fetch(
      new Request("https://board.example/api/t3/start", {
        body: JSON.stringify({ body: "hi", machine_id: "machine-b", project_id: "proj-1" }),
        headers: { "content-type": "application/json", origin: "https://board.example" },
        method: "POST",
      }),
      env,
    );
    assert.equal(disabledStart.status, 409);

    // Unknown project rejected
    const badProj = await workerEntry.fetch(
      new Request("https://board.example/api/t3/start", {
        body: JSON.stringify({ body: "hi", machine_id: "machine-a", project_id: "nope" }),
        headers: { "content-type": "application/json", origin: "https://board.example" },
        method: "POST",
      }),
      env,
    );
    assert.equal(badProj.status, 404);

    // Valid t3/start queues message, offers t3_start on heartbeat, and moves to new thread once thread_id reported
    const startRes = await workerEntry.fetch(
      new Request("https://board.example/api/t3/start", {
        body: JSON.stringify({
          body: "Start new work",
          machine_id: "machine-a",
          project_id: "proj-1",
        }),
        headers: { "content-type": "application/json", origin: "https://board.example" },
        method: "POST",
      }),
      env,
    );
    assert.equal(startRes.status, 201);
    const createdStart = ((await startRes.json()) as { message: { message_id: string } }).message;

    const startsBefore = await workerEntry.fetch(
      new Request("https://board.example/api/t3/starts"),
      env,
    );
    const startsList = ((await startsBefore.json()) as { messages: Array<{ message_id: string }> })
      .messages;
    assert.equal(startsList.length, 1);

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
    const hb = (await hbRes.json()) as {
      commands: Array<{ kind: string; message_id: string; project_id?: string }>;
    };
    assert.equal(hb.commands.length, 1);
    assert.equal(hb.commands[0]?.kind, "t3_start");
    assert.equal(hb.commands[0]?.project_id, "proj-1");

    // Report running with thread_id moves message out of t3-start into t3:machine-a:th-created
    await doInstance.fetch(
      new Request(`https://board.internal/internal/commands/${createdStart.message_id}/result`, {
        body: JSON.stringify({
          machine_id: "machine-a",
          status: "running",
          thread_id: "th-created",
        }),
        method: "POST",
      }),
    );
    const startsAfter = await workerEntry.fetch(
      new Request("https://board.example/api/t3/starts"),
      env,
    );
    assert.equal(((await startsAfter.json()) as { messages: unknown[] }).messages.length, 0);
    const threadMsgsRes = await workerEntry.fetch(
      new Request("https://board.example/api/t3/messages?machine=machine-a&thread=th-created"),
      env,
    );
    const threadMsgs = ((await threadMsgsRes.json()) as { messages: Array<{ message_id: string }> })
      .messages;
    assert.equal(threadMsgs[0]?.message_id, createdStart.message_id);

    // An instruction for a session in a thread is not passed on to the thread
    const sqlSvc = new BoardService(new SqlBoardBackend(sqlite));
    const hookEv: EventEnvelope = {
      cli: "claude-code",
      cli_version: "1",
      cwd: "/workspace/alpha",
      event_id: "ev-t3-link",
      event_name: "SessionStart",
      occurred_at: nowIso,
      sender_version: "0.2.0",
      session_id: "sess-with-t3",
      t3_thread_id: "th-1",
      v: 1,
    };
    sqlSvc.ingest("machine-a", [hookEv], nowIso, nowIso);
    const sessMsg = sqlSvc.createMessage("sess-with-t3", "Please check", nowIso);
    const offered = sqlSvc.offerCommands("machine-a", nowIso);
    assert.equal(
      offered.some((c) => c.message_id === sessMsg.message_id),
      false,
    );

    // Expiry works for queued T3 messages
    const expMsg = sqlSvc.createT3Message("machine-a", "th-1", "will expire", nowIso);
    const expiredLater = new Date(Date.parse(nowIso) + PERF.dialogueExpiryMs + 1000).toISOString();
    assert.deepEqual(sqlSvc.offerCommands("machine-a", expiredLater), []);
    const expThread = sqlSvc.listThread(t3DialogueThreadId("machine-a", "th-1"), 10);
    assert.equal(expThread.find((m) => m.message_id === expMsg.message_id)?.status, "expired");

    // Thread disappearing on next report removes it from store
    const fewerThreads = { ...t3Body, threads: [t3Body.threads[0]] };
    await doInstance.fetch(
      new Request("https://board.internal/internal/t3", {
        body: JSON.stringify({ ...fewerThreads, machine_id: "machine-a" }),
        method: "POST",
      }),
    );
    const t3Get = await workerEntry.fetch(new Request("https://board.example/api/t3"), env);
    const t3Data = (await t3Get.json()) as { threads: Array<{ thread_id: string }> };
    assert.deepEqual(
      t3Data.threads.map((t) => t.thread_id),
      ["th-1"],
    );

    // MCP list_t3_threads and get_board_summary working_threads (on MemoryBoardBackend too)
    const memSvc = new BoardService(new MemoryBoardBackend());
    memSvc.heartbeat("machine-a", "0.2.0", 0, nowIso, ["t3"]);
    const parsedT3 = parseT3IngestBody(fewerThreads, "machine-a", nowIso);
    memSvc.ingestT3("machine-a", parsedT3.source, parsedT3.threads);
    const mcpSummaryRes = await handleMcpRequest(
      new Request("https://example.invalid/mcp", {
        body: JSON.stringify({
          id: 1,
          jsonrpc: "2.0",
          method: "tools/call",
          params: { arguments: {}, name: "get_board_summary" },
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      memSvc,
    );
    const summaryContent = (
      (await mcpSummaryRes.json()) as {
        result: { structuredContent: { working: number; working_threads: number } };
      }
    ).result.structuredContent;
    assert.equal(summaryContent.working_threads, 1);
    assert.equal(summaryContent.working, 1);

    const mcpT3Res = await handleMcpRequest(
      new Request("https://example.invalid/mcp", {
        body: JSON.stringify({
          id: 2,
          jsonrpc: "2.0",
          method: "tools/call",
          params: { arguments: { state: "running" }, name: "list_t3_threads" },
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      memSvc,
    );
    const t3Mcp = (
      (await mcpT3Res.json()) as {
        result: { structuredContent: { threads: Array<{ thread_id: string }> } };
      }
    ).result.structuredContent;
    assert.deepEqual(
      t3Mcp.threads.map((t) => t.thread_id),
      ["th-1"],
    );
  } finally {
    sqlite.close();
  }
});

// Item 3: a `show` response started before an instruction was accepted must not settle it
test("a look at the thread that began before the send does not settle the instruction", () =>
  withHome(async (cfg) => {
    cfg.t3Projects = ["/example/demo"];
    const results: CommandResult[] = [];
    let releaseStaleShow!: () => void;
    let staleShowStarted!: () => void;
    const staleShowReady = new Promise<void>((resolve) => {
      staleShowStarted = resolve;
    });
    const staleShowGate = new Promise<void>((resolve) => {
      releaseStaleShow = resolve;
    });
    let showCalls = 0;
    let sent = false;

    const runner: T3CliRunner = async (_bin, args) => {
      const ok = (value: unknown) => ({
        code: 0,
        stderr: "",
        stdout: JSON.stringify(value),
        timedOut: false,
      });
      if (args[1] === "list") {
        return ok([
          {
            activeRunId: "run-1",
            latestRunId: "run-1",
            projectId: "proj-1",
            status: "completed",
            threadId: "th-1",
            title: "Demo",
          },
        ]);
      }
      if (args[1] === "send") {
        sent = true;
        return ok({ delivery: "started", runId: "run-1", threadId: "th-1" });
      }
      if (args[1] === "show") {
        showCalls += 1;
        // The background poll looked before the send and hears back after it.
        const stale = showCalls === 1;
        if (stale) {
          staleShowStarted();
          await staleShowGate;
        }
        if (stale || !sent) {
          return ok({
            messages: [],
            thread: {
              activeRunId: null,
              latestRunId: "run-0",
              projectId: "proj-1",
              status: "completed",
              threadId: "th-1",
            },
          });
        }
        return ok({
          messages: [{ role: "assistant", runId: "run-1", text: "Completed" }],
          thread: {
            activeRunId: null,
            latestRunId: "run-1",
            projectId: "proj-1",
            status: "completed",
            threadId: "th-1",
          },
        });
      }
      return ok([]);
    };

    const manager = new T3Manager(cfg, {
      fetchFn: okFetch,
      reportResult: async (_id, result) => {
        results.push(result);
        return true;
      },
      runner,
    });

    const stalePoll = manager.pollOnce();
    await staleShowReady;
    await manager.executeCommand(SEND);
    releaseStaleShow();
    await stalePoll;
    await manager.pollOnce();
    assert.equal(
      results.some((result) => result.status === "failed"),
      false,
    );
    assert.deepEqual(results.at(-1), { reply: "Completed", status: "answered" });
  }));

// Item 4: reply of tracked r1 is recovered even while later r2 runs or asks; partial text is never final
test("a finished reply of r1 is recovered while later r2 runs or asks, and incomplete r1 text is never presented as final", () =>
  withHome(async (cfg) => {
    // 4a. r1 finished with reply in messages while r2 is currently running, then waiting
    const { reportResult, results, runner, t3 } = fakeT3();
    t3.sendResult = { delivery: "started", runId: "run-1", threadId: "th-1" };
    t3.thread = { activeRunId: null, latestRunId: "run-0", status: "completed" };
    t3.afterSend = { activeRunId: "run-1", latestRunId: "run-1", status: "running" };
    const manager = new T3Manager(cfg, { fetchFn: okFetch, reportResult, runner });
    await manager.executeCommand({ ...SEND, message_id: "m-r1" });

    // Now r2 is running (and later waiting), while r1's reply is already in messages
    t3.messages = [{ role: "assistant", runId: "run-1", text: "Answer from r1" }];
    t3.thread = { activeRunId: "run-2", latestRunId: "run-2", status: "running" };
    await manager.pollOnce();
    assert.deepEqual(results.at(-1), { reply: "Answer from r1", status: "answered" });

    // Also recover r1's reply when r2 is waiting for input
    t3.sendResult = { delivery: "started", runId: "run-3", threadId: "th-1" };
    t3.afterSend = { activeRunId: "run-3", latestRunId: "run-3", status: "running" };
    t3.messages = [];
    await manager.executeCommand({ ...SEND, message_id: "m-r3" });
    t3.messages = [{ role: "assistant", runId: "run-3", text: "Answer from r3" }];
    t3.thread = { activeRunId: "run-4", latestRunId: "run-4", status: "waiting" };
    await manager.pollOnce();
    assert.deepEqual(results.at(-1), { reply: "Answer from r3", status: "answered" });

    // 4b. While r1 is active, or the thread status is unknown, its text is not a final reply.
    const partialResults: CommandResult[] = [];
    let partialSent = false;
    let showPayload: Record<string, unknown> = {
      messages: [],
      thread: {
        activeRunId: null,
        latestRunId: "run-prev",
        projectId: "proj-1",
        status: "completed",
        threadId: "th-1",
      },
    };
    const partialManager = new T3Manager(cfg, {
      fetchFn: okFetch,
      reportResult: async (_id, r) => {
        partialResults.push(r);
        return true;
      },
      runner: async (_bin, args) => {
        if (args[1] === "send") {
          partialSent = true;
          showPayload = {
            messages: [{ role: "assistant", runId: "run-p", text: "Partial preamble" }],
            thread: {
              activeRunId: "run-p",
              latestRunId: "run-p",
              projectId: "proj-1",
              status: "running",
              threadId: "th-1",
            },
          };
          return {
            code: 0,
            stderr: "",
            stdout: JSON.stringify({ delivery: "started", runId: "run-p", threadId: "th-1" }),
            timedOut: false,
          };
        }
        return {
          code: 0,
          stderr: "",
          stdout: JSON.stringify(args[1] === "show" ? showPayload : []),
          timedOut: false,
        };
      },
    });
    await partialManager.executeCommand({ ...SEND, message_id: "m-partial" });
    assert.equal(partialSent, true);
    // Unknown thread status
    showPayload = {
      messages: [{ role: "assistant", runId: "run-p", text: "Partial text" }],
      thread: {
        activeRunId: null,
        latestRunId: "run-p",
        projectId: "proj-1",
        status: "mystery_state",
        threadId: "th-1",
      },
    };
    await partialManager.pollOnce();
    assert.equal(
      partialResults.some((r) => r.status === "answered"),
      false,
    );
  }));

// P3(b): non-empty list without valid entries is unavailable; unknown status is "unknown" (not "idle")
test("malformed non-empty T3 thread list is unavailable and unknown thread status is reported as unknown", () =>
  withHome(async (cfg) => {
    const { runner, t3 } = fakeT3();
    cfg.t3Projects = ["/example/demo"];
    const manager = new T3Manager(cfg, { fetchFn: okFetch, runner });

    for (const badList of [{ threads: [{}] }, { threads: [null] }, [{}], [null]]) {
      t3.list = badList as unknown as unknown[];
      const polled = await manager.pollOnce();
      assert.equal(polled.source.status, "unavailable");
    }

    t3.list = [
      {
        projectId: "proj-1",
        status: "future_unrecognized_status",
        threadId: "th-unknown",
        title: "Unknown state",
      },
    ];
    const polled = await manager.pollOnce();
    assert.equal(polled.source.status, "ok");
    assert.equal(polled.threads.length, 1);
    assert.equal(polled.threads[0]?.state, "unknown");

    // Wire parser and MCP accept "unknown" state
    const parsed = parseT3IngestBody(
      {
        sent_at: "2026-06-01T12:00:00.000Z",
        source: polled.source,
        threads: polled.threads,
      },
      "machine-a",
      "2026-06-01T12:00:00.000Z",
    );
    assert.equal(parsed.threads[0]?.state, "unknown");
    const memSvc = new BoardService(new MemoryBoardBackend());
    memSvc.ingestT3("machine-a", parsed.source, parsed.threads, parsed.rawTimesByThread);
    const mcpRes = await handleMcpRequest(
      new Request("https://example.invalid/mcp", {
        body: JSON.stringify({
          id: 9,
          jsonrpc: "2.0",
          method: "tools/call",
          params: { arguments: { state: "unknown" }, name: "list_t3_threads" },
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      memSvc,
    );
    const mcpBody = (
      (await mcpRes.json()) as {
        result: { structuredContent: { threads: Array<{ state: string; thread_id: string }> } };
      }
    ).result.structuredContent;
    assert.deepEqual(
      mcpBody.threads.map((t) => [t.thread_id, t.state]),
      [["th-unknown", "unknown"]],
    );
  }));
