import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { payloadToEnvelope } from "../src/sender/payload.js";
import type { EventEnvelope, SessionRow } from "../src/shared/envelope.js";
import { parseEnvelope } from "../src/shared/envelope.js";
import { MAX_WAITERS } from "../src/shared/limits.js";
import { applyEvent, applyEventDetailed, hydrateSessionRow } from "../src/shared/normalizer.js";
import { summarizeBoard } from "../src/shared/status.js";

function fixture(name: string): unknown[] {
  const parsed: unknown = JSON.parse(
    readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"),
  );
  if (!Array.isArray(parsed)) throw new Error("fixture must be an array");
  return parsed;
}

function runFixture(name: string, cli: EventEnvelope["cli"]): SessionRow {
  let row: SessionRow | null = null;
  let index = 0;
  for (const raw of fixture(name)) {
    index += 1;
    const envelope = payloadToEnvelope(
      raw,
      "test",
      () => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      cli,
    );
    assert.equal(envelope.cli, cli);
    assert.equal("tool_input" in envelope, false);
    row = applyEvent(
      row,
      envelope,
      `2026-01-01T00:00:${String(index).padStart(2, "0")}.000Z`,
      "machine-a",
    );
    if (envelope.event_name === "PermissionRequest") {
      assert.equal(row.attention, "needs_approval");
      assert.equal(row.attention_evidence?.event_name, "PermissionRequest");
    }
    if (envelope.event_name === "Notification" && cli === "codex") {
      assert.equal(row.attention, "needs_input");
    }
  }
  if (!row) throw new Error("fixture produced no row");
  return row;
}

test("claude fixture transitions to ended and rolls up subagents", () => {
  const row = runFixture("claude-session.json", "claude-code");
  assert.equal(row.lifecycle, "ended");
  assert.equal(row.activity, "idle");
  assert.equal(row.attention, "none");
  assert.equal(row.title, "Fix the demo parser and add a regression test");
  assert.equal(row.subagents.length, 1);
  assert.equal(row.subagents[0]?.status, "stopped");
  assert.equal(row.subagent_count, 0);
  assert.ok(row.tool_pulses >= 3);
});

test("codex fixture rolls subagents into the parent and clears input on prompt", () => {
  const row = runFixture("codex-session.json", "codex");
  assert.equal(row.lifecycle, "ended");
  assert.equal(row.subagents.length, 1);
  assert.equal(row.subagents[0]?.agent_id, "sub-codex-demo-1-1");
  assert.equal(row.attention, "none");
});

test("idle notification alone does not set attention", () => {
  const envelope: EventEnvelope = {
    cli: "claude-code",
    cli_version: "test",
    event_id: "idle-1",
    event_name: "Notification",
    notification_type: "idle_prompt",
    occurred_at: "2026-01-01T00:00:00.000Z",
    sender_version: "test",
    session_id: "idle-session",
    v: 1,
  };
  const row = applyEvent(null, envelope, "2026-01-01T00:00:00.000Z", "machine-a");
  assert.equal(row.attention, "none");
});

test("envelope parser rejects unsupported schema and bad pulse counts", () => {
  assert.throws(() => parseEnvelope({ v: 2 }), /v must be 1/);
  assert.throws(
    () =>
      parseEnvelope({
        cli: "claude-code",
        event_id: "x",
        event_name: "Stop",
        occurred_at: "2026-01-01T00:00:00.000Z",
        pulse_count: 0,
        session_id: "s",
        v: 1,
      }),
    /pulse_count/,
  );
});

test("envelope parser keeps valid new fields, drops malformed optional fields and unknown keys", () => {
  const parsed = parseEnvelope({
    background_tasks: [{ count: 2, type: "shell" }],
    cli: "claude-code",
    event_id: "ev-1",
    event_name: "Stop",
    extra_unknown: "dropped",
    model: "claude-opus-4",
    occurred_at: "2026-01-01T00:00:00.000Z",
    parent_session_id: "parent-1",
    repo: {
      branch: "main",
      host: "github.com",
      name: "agent-board",
      slug: "org/repo",
      worktree: false,
    },
    session_id: "sess-1",
    source: "compact",
    t3_thread_id: "thread-1",
    turn_id: "turn-1",
    v: 1,
  });
  assert.equal("extra_unknown" in parsed, false);
  assert.equal(parsed.model, "claude-opus-4");
  assert.equal(parsed.turn_id, "turn-1");
  assert.equal(parsed.parent_session_id, "parent-1");
  assert.equal(parsed.t3_thread_id, "thread-1");
  assert.equal(parsed.source, "compact");
  assert.deepEqual(parsed.background_tasks, [{ count: 2, type: "shell" }]);
  assert.deepEqual(parsed.repo, {
    branch: "main",
    host: "github.com",
    name: "agent-board",
    slug: "org/repo",
    worktree: false,
  });

  // Malformed optional fields are dropped without failing the batch.
  const degraded = parseEnvelope({
    background_tasks: [{ count: -1, type: "shell" }],
    cli: "codex",
    event_id: "ev-2",
    event_name: "Stop",
    model: "x".repeat(500),
    occurred_at: "2026-01-01T00:00:00.000Z",
    repo: { branch: "main", host: "user@github.com", name: "bad", slug: "bad", worktree: "no" },
    session_id: "sess-1",
    t3_thread_id: 12345,
    v: 1,
  });
  assert.equal(degraded.model, undefined);
  assert.equal(degraded.repo, undefined);
  assert.equal(degraded.background_tasks, undefined);
  assert.equal(degraded.t3_thread_id, undefined);

  // Empty background_tasks array is preserved (proves zero subagent tasks on Stop).
  const emptyBg = parseEnvelope({
    background_tasks: [],
    cli: "claude-code",
    event_id: "ev-3",
    event_name: "Stop",
    occurred_at: "2026-01-01T00:00:00.000Z",
    session_id: "sess-1",
    v: 1,
  });
  assert.deepEqual(emptyBg.background_tasks, []);
});

test("runs track prompt vs observed starts, waits, outcomes, Interrupt, and SessionStart compact", () => {
  const base = (
    id: string,
    name: string,
    t: string,
    extra: Partial<EventEnvelope> = {},
  ): EventEnvelope => ({
    cli: "claude-code",
    cli_version: "test",
    event_id: id,
    event_name: name,
    occurred_at: t,
    sender_version: "test",
    session_id: "run-s1",
    v: 1,
    ...extra,
  });

  // Observed run corrected by older delayed prompt
  let row = applyEvent(
    null,
    base("e2", "PreToolUse", "2026-01-01T00:00:10.000Z", { tool_name: "Bash", turn_id: "t1" }),
    "2026-01-01T00:00:10.000Z",
    "machine-a",
  );
  assert.equal(row.run?.start_basis, "observed");
  assert.equal(row.last_tool_phase, "started");
  row = applyEvent(
    row,
    base("e1", "UserPromptSubmit", "2026-01-01T00:00:05.000Z", {
      prompt: "First prompt",
      turn_id: "t1",
    }),
    "2026-01-01T00:00:11.000Z",
    "machine-a",
    { sentAt: "2026-01-01T00:00:11.000Z" },
  );
  assert.equal(row.title, "First prompt");
  assert.equal(row.run?.start_basis, "prompt");
  assert.equal(row.run?.started_at, "2026-01-01T00:00:05.000Z");

  // SessionStart with source "compact" does NOT close open run
  row = applyEvent(
    row,
    base("e3", "SessionStart", "2026-01-01T00:00:15.000Z", { source: "compact" }),
    "2026-01-01T00:00:15.000Z",
    "machine-a",
  );
  assert.equal(row.activity, "running");
  assert.equal(row.run?.start_basis, "prompt");

  // PreToolUse AskUserQuestion raises needs_input, PostToolUseFailure clears it
  row = applyEvent(
    row,
    base("e4", "PreToolUse", "2026-01-01T00:00:20.000Z", { tool_name: "AskUserQuestion" }),
    "2026-01-01T00:00:20.000Z",
    "machine-a",
  );
  assert.equal(row.attention, "needs_input");
  assert.equal(row.attention_evidence?.tool_name, "AskUserQuestion");
  assert.equal(row.run?.waits.length, 1);
  assert.equal(row.run?.waits[0]?.until, null);

  row = applyEvent(
    row,
    base("e5", "PostToolUseFailure", "2026-01-01T00:00:25.000Z", { tool_name: "AskUserQuestion" }),
    "2026-01-01T00:00:25.000Z",
    "machine-a",
  );
  assert.equal(row.attention, "none");
  assert.equal(row.last_tool_phase, "finished");
  assert.equal(row.run?.waits[0]?.until, "2026-01-01T00:00:25.000Z");

  // A tool that an interrupted turn left open does not run in the next one
  let cut = applyEvent(
    row,
    base("x1", "PreToolUse", "2026-01-01T00:00:25.100Z", { tool_name: "Bash" }),
    "2026-01-01T00:00:25.100Z",
    "machine-a",
  );
  assert.equal(cut.last_tool_phase, "started");
  for (const [id, event] of [
    ["x2", "Interrupt"],
    ["x3", "UserPromptSubmit"],
  ] as const) {
    const at = `2026-01-01T00:00:25.${id === "x2" ? 2 : 3}00Z`;
    cut = applyEvent(cut, base(id, event, at, { prompt: "Next" }), at, "machine-a");
  }
  assert.equal(cut.activity, "running");
  assert.equal(cut.last_tool, "Bash");
  assert.equal(cut.last_tool_phase, null);

  // PermissionDenied does NOT raise attention
  row = applyEvent(
    row,
    base("e6", "PermissionDenied", "2026-01-01T00:00:26.000Z", { tool_name: "Bash" }),
    "2026-01-01T00:00:26.000Z",
    "machine-a",
  );
  assert.equal(row.attention, "none");

  // Elicitation raise & Notification(elicitation_complete) clear
  row = applyEvent(
    row,
    base("e7", "Elicitation", "2026-01-01T00:00:27.000Z"),
    "2026-01-01T00:00:27.000Z",
    "machine-a",
  );
  assert.equal(row.attention, "elicitation");
  row = applyEvent(
    row,
    base("e8", "Notification", "2026-01-01T00:00:28.000Z", {
      notification_type: "elicitation_complete",
    }),
    "2026-01-01T00:00:28.000Z",
    "machine-a",
  );
  assert.equal(row.attention, "none");

  // Interrupt closes run with outcome "interrupted" and moves running -> idle
  row = applyEvent(
    row,
    base("e9", "Interrupt", "2026-01-01T00:00:30.000Z"),
    "2026-01-01T00:00:30.000Z",
    "machine-a",
  );
  assert.equal(row.activity, "idle");
  assert.equal(row.run, null);
  assert.equal(row.last_run?.outcome, "interrupted");
  assert.equal(row.last_run?.ended_at, "2026-01-01T00:00:30.000Z");
});

test("subagent events stay isolated from parent state and attention", () => {
  const mk = (
    id: string,
    name: string,
    t: string,
    extra: Partial<EventEnvelope> = {},
  ): EventEnvelope => ({
    cli: "claude-code",
    cli_version: "test",
    event_id: id,
    event_name: name,
    occurred_at: t,
    sender_version: "test",
    session_id: "iso-1",
    v: 1,
    ...extra,
  });
  let row = applyEvent(
    null,
    mk("m1", "SessionStart", "2026-01-01T00:00:00.000Z", {
      cwd: "/parent/repo",
      model: "claude-opus-4",
    }),
    "2026-01-01T00:00:00.000Z",
    "machine-a",
  );
  // Parent is idle and raises approval wait; subagent tool event must not overwrite parent cwd/activity/attention
  row = applyEvent(
    row,
    mk("m2", "PermissionRequest", "2026-01-01T00:00:05.000Z", { tool_name: "Bash" }),
    "2026-01-01T00:00:05.000Z",
    "machine-a",
  );
  assert.equal(row.attention, "needs_approval");
  assert.equal(row.attention_evidence?.tool_name, "Bash");
  assert.equal(row.attention_evidence?.agent_id, null);

  row = applyEvent(
    row,
    mk("s1", "PostToolUse", "2026-01-01T00:00:06.000Z", {
      agent_id: "sub-1",
      agent_type: "explorer",
      cwd: "/subagent/worktree",
      model: "claude-haiku-4",
      tool_name: "Read",
    }),
    "2026-01-01T00:00:06.000Z",
    "machine-a",
  );
  assert.equal(row.activity, "idle");
  assert.equal(row.cwd, "/parent/repo");
  assert.equal(row.model, "claude-opus-4");
  assert.equal(row.last_tool, null);
  assert.equal(row.run, null);
  assert.equal(row.attention, "needs_approval"); // subagent did NOT clear parent attention
  assert.equal(row.subagents.length, 1);
  assert.equal(row.subagents[0]?.agent_id, "sub-1");
  assert.equal(row.subagents[0]?.last_tool, "Read");

  // Subagent raises attention; parent PostToolUse must not clear subagent attention
  row = applyEvent(
    row,
    mk("m3", "PostToolUse", "2026-01-01T00:00:07.000Z", { tool_name: "Bash" }),
    "2026-01-01T00:00:07.000Z",
    "machine-a",
  );
  assert.equal(row.attention, "none");

  row = applyEvent(
    row,
    mk("s2", "PermissionRequest", "2026-01-01T00:00:08.000Z", {
      agent_id: "sub-1",
      tool_name: "Write",
    }),
    "2026-01-01T00:00:08.000Z",
    "machine-a",
  );
  assert.equal(row.attention, "needs_approval");
  assert.equal(row.attention_evidence?.agent_id, "sub-1");
  assert.equal(row.attention_evidence?.tool_name, "Write");

  row = applyEvent(
    row,
    mk("m4", "PostToolUse", "2026-01-01T00:00:09.000Z", { tool_name: "Read" }),
    "2026-01-01T00:00:09.000Z",
    "machine-a",
  );
  assert.equal(row.attention, "needs_approval"); // parent PostToolUse does NOT clear sub-1's wait

  row = applyEvent(
    row,
    mk("s3", "PostToolUse", "2026-01-01T00:00:10.000Z", { agent_id: "sub-1", tool_name: "Write" }),
    "2026-01-01T00:00:10.000Z",
    "machine-a",
  );
  assert.equal(row.attention, "none");

  // Stop without background_tasks does NOT infer subagent stop; Stop with background_tasks=[] DOES
  row = applyEvent(
    row,
    mk("m5", "Stop", "2026-01-01T00:00:11.000Z"),
    "2026-01-01T00:00:11.000Z",
    "machine-a",
  );
  assert.equal(row.subagent_count, 1);

  row = applyEvent(
    row,
    mk("m6", "Stop", "2026-01-01T00:00:12.000Z", { background_tasks: [] }),
    "2026-01-01T00:00:12.000Z",
    "machine-a",
  );
  assert.equal(row.subagent_count, 0);
  assert.equal(row.subagents[0]?.status, "stopped");
  assert.equal(row.subagents[0]?.stop_basis, "inferred");
});

test("late prompt before previous Stop never overwrites the next observed run", () => {
  const mk = (
    id: string,
    name: string,
    t: string,
    extra: Partial<EventEnvelope> = {},
  ): EventEnvelope => ({
    cli: "claude-code",
    cli_version: "test",
    event_id: id,
    event_name: name,
    occurred_at: t,
    sender_version: "test",
    session_id: "late-prompt-s1",
    v: 1,
    ...extra,
  });

  // Run 1 starts from a tool without turn_id and ends at 00:00:20Z
  let row = applyEvent(
    null,
    mk("r1-tool", "PreToolUse", "2026-01-01T00:00:10.000Z", { tool_name: "Bash" }),
    "2026-01-01T00:00:10.000Z",
    "machine-a",
  );
  row = applyEvent(
    row,
    mk("r1-stop", "Stop", "2026-01-01T00:00:20.000Z"),
    "2026-01-01T00:00:20.000Z",
    "machine-a",
  );
  assert.equal(row.last_run?.ended_at, "2026-01-01T00:00:20.000Z");

  // Run 2 starts from a tool without turn_id at 00:00:30Z
  row = applyEvent(
    row,
    mk("r2-tool", "PreToolUse", "2026-01-01T00:00:30.000Z", { tool_name: "Read" }),
    "2026-01-01T00:00:30.000Z",
    "machine-a",
  );
  assert.equal(row.run?.start_basis, "observed");
  assert.equal(row.run?.started_at, "2026-01-01T00:00:30.000Z");

  // Late prompt from Run 1 (occurred before Run 1's Stop at 00:00:20Z) arrives at 00:00:31Z
  row = applyEvent(
    row,
    mk("r1-late-prompt", "UserPromptSubmit", "2026-01-01T00:00:05.000Z", {
      prompt: "Old run 1 prompt",
    }),
    "2026-01-01T00:00:31.000Z",
    "machine-a",
    { sentAt: "2026-01-01T00:00:31.000Z" },
  );
  // Run 2 keeps its observed start and empty prompt (title may still be filled from first prompt)
  assert.equal(row.run?.start_basis, "observed");
  assert.equal(row.run?.started_at, "2026-01-01T00:00:30.000Z");
  assert.equal(row.run?.prompt, "");

  // Ambiguous prompt at the exact previous Stop timestamp is also rejected without matching turn_id
  row = applyEvent(
    row,
    mk("r1-boundary-prompt", "UserPromptSubmit", "2026-01-01T00:00:20.000Z", {
      prompt: "Boundary prompt",
    }),
    "2026-01-01T00:00:32.000Z",
    "machine-a",
    { sentAt: "2026-01-01T00:00:32.000Z" },
  );
  assert.equal(row.run?.start_basis, "observed");
  assert.equal(row.run?.started_at, "2026-01-01T00:00:30.000Z");

  // Unambiguous late prompt for Run 2 (strictly after Run 1's Stop, before Run 2's tool) DOES correct Run 2
  row = applyEvent(
    row,
    mk("r2-late-prompt", "UserPromptSubmit", "2026-01-01T00:00:25.000Z", {
      prompt: "Run 2 prompt",
    }),
    "2026-01-01T00:00:33.000Z",
    "machine-a",
    { sentAt: "2026-01-01T00:00:33.000Z" },
  );
  assert.equal(row.run?.start_basis, "prompt");
  assert.equal(row.run?.started_at, "2026-01-01T00:00:25.000Z");
  assert.equal(row.run?.prompt, "Run 2 prompt");
});

// Item H: concurrent waiters tracked per actor (oldest first, bounded) and cleared per actor
test("concurrent waiters derive attention from oldest actor and clear independently per actor", () => {
  const mk = (
    id: string,
    name: string,
    t: string,
    extra: Partial<EventEnvelope> = {},
  ): EventEnvelope => ({
    cli: "claude-code",
    cli_version: "test",
    event_id: id,
    event_name: name,
    occurred_at: t,
    sender_version: "test",
    session_id: "concurrent-waits",
    v: 1,
    ...extra,
  });

  let row = applyEvent(
    null,
    mk("w0", "UserPromptSubmit", "2026-01-01T00:00:00.000Z", { prompt: "Run two subagents" }),
    "2026-01-01T00:00:00.000Z",
    "machine-a",
  );
  row = applyEvent(
    row,
    mk("w1", "PermissionRequest", "2026-01-01T00:00:05.000Z", {
      agent_id: "sub-1",
      tool_name: "Bash",
    }),
    "2026-01-01T00:00:05.000Z",
    "machine-a",
  );
  row = applyEvent(
    row,
    mk("w2", "PreToolUse", "2026-01-01T00:00:06.000Z", {
      agent_id: "sub-2",
      tool_name: "AskUserQuestion",
    }),
    "2026-01-01T00:00:06.000Z",
    "machine-a",
  );
  row = applyEvent(
    row,
    mk("w3", "Elicitation", "2026-01-01T00:00:07.000Z"),
    "2026-01-01T00:00:07.000Z",
    "machine-a",
  );

  // Oldest-first ordering across all 3 distinct actors
  assert.deepEqual(
    row.waiters?.map((w) => [w.agent_id, w.kind]),
    [
      ["sub-1", "needs_approval"],
      ["sub-2", "needs_input"],
      [null, "elicitation"],
    ],
  );
  assert.equal(row.attention, "needs_approval");
  assert.equal(row.attention_evidence?.agent_id, "sub-1");

  // Answering sub-2 removes ONLY sub-2; sub-1 and main stay waiting
  row = applyEvent(
    row,
    mk("w4", "PostToolUse", "2026-01-01T00:00:08.000Z", {
      agent_id: "sub-2",
      tool_name: "AskUserQuestion",
    }),
    "2026-01-01T00:00:08.000Z",
    "machine-a",
  );
  assert.deepEqual(
    row.waiters?.map((w) => w.agent_id),
    ["sub-1", null],
  );
  assert.equal(row.attention, "needs_approval");
  assert.equal(row.attention_evidence?.agent_id, "sub-1");

  // Later non-wait activity of sub-1 removes ONLY sub-1; attention promotes to main agent's elicitation
  row = applyEvent(
    row,
    mk("w5", "PreToolUse", "2026-01-01T00:00:09.000Z", {
      agent_id: "sub-1",
      tool_name: "Read",
    }),
    "2026-01-01T00:00:09.000Z",
    "machine-a",
  );
  assert.deepEqual(
    row.waiters?.map((w) => [w.agent_id, w.kind]),
    [[null, "elicitation"]],
  );
  assert.equal(row.attention, "elicitation");
  assert.equal(row.attention_evidence?.agent_id, null);

  // Main-agent Stop clears all remaining waiters
  row = applyEvent(
    row,
    mk("w6", "PermissionRequest", "2026-01-01T00:00:10.000Z", {
      agent_id: "sub-3",
      tool_name: "Write",
    }),
    "2026-01-01T00:00:10.000Z",
    "machine-a",
  );
  row = applyEvent(
    row,
    mk("w7", "Stop", "2026-01-01T00:00:11.000Z"),
    "2026-01-01T00:00:11.000Z",
    "machine-a",
  );
  assert.deepEqual(row.waiters, []);
  assert.equal(row.attention, "none");
  assert.equal(row.attention_evidence, null);

  // Waiters list stays bounded at MAX_WAITERS
  let boundedRow = row;
  for (let i = 0; i < MAX_WAITERS + 10; i += 1) {
    const ts = new Date(Date.parse("2026-01-01T00:01:00.000Z") + i * 1000).toISOString();
    boundedRow = applyEvent(
      boundedRow,
      mk(`wb-${i}`, "PermissionRequest", ts, { agent_id: `sub-cap-${i}`, tool_name: "Bash" }),
      ts,
      "machine-a",
    );
  }
  assert.equal(boundedRow.waiters?.length, MAX_WAITERS);
});

// Item N: a row mutated by an older Worker invalidates stored run state rather than inventing durations
test("row modified by an old Worker treats stored run as unknown and continues cleanly from next event", () => {
  const mk = (
    id: string,
    name: string,
    t: string,
    extra: Partial<EventEnvelope> = {},
  ): EventEnvelope => ({
    cli: "claude-code",
    cli_version: "test",
    event_id: id,
    event_name: name,
    occurred_at: t,
    sender_version: "test",
    session_id: "old-worker-run",
    v: 1,
    ...extra,
  });

  // New Worker starts Run 1 at t=0
  const started = applyEvent(
    null,
    mk("e1", "UserPromptSubmit", "2026-01-01T00:00:00.000Z", { prompt: "First turn" }),
    "2026-01-01T00:00:00.000Z",
    "machine-a",
  );
  assert.equal(started.run?.started_at, "2026-01-01T00:00:00.000Z");
  assert.equal(started.run_synced_at, "2026-01-01T00:00:00.000Z");

  // Simulate rollback to 5eb92c6: old Worker processes Stop at +60s and a new prompt at +120s,
  // preserving the old `run` and `run_synced_at` via `{ ...prev }` while advancing `last_event_at`.
  const afterOldWorker: SessionRow = {
    ...started,
    activity: "running",
    last_event_at: "2026-01-01T00:02:00.000Z",
    last_prompt: "Second turn under old Worker",
  };

  // Upgrading back and reading the row treats stored run as unknown (no invented start/duration)
  const hydrated = hydrateSessionRow(afterOldWorker);
  assert.equal(hydrated.run, null);

  // Next Stop at +180s does NOT emit a fabricated 3-minute RunRow for "First turn"
  const stopOutcome = applyEventDetailed(
    afterOldWorker,
    mk("e2", "Stop", "2026-01-01T00:03:00.000Z"),
    "2026-01-01T00:03:00.000Z",
    "machine-a",
  );
  assert.equal(stopOutcome.closedRun, null);
  assert.equal(stopOutcome.row.activity, "idle");
  assert.equal(stopOutcome.row.run, null);
  assert.equal(stopOutcome.row.run_synced_at, "2026-01-01T00:03:00.000Z");

  // Continuing with a PreToolUse opens a fresh observed run from that event
  const toolOutcome = applyEventDetailed(
    afterOldWorker,
    mk("e3", "PreToolUse", "2026-01-01T00:02:30.000Z", { tool_name: "Read" }),
    "2026-01-01T00:02:30.000Z",
    "machine-a",
  );
  assert.equal(toolOutcome.closedRun, null);
  assert.equal(toolOutcome.row.run?.start_basis, "observed");
  assert.equal(toolOutcome.row.run?.started_at, "2026-01-01T00:02:30.000Z");
});

// Item 7: parent Stop with continuing subagents clears only main agent's wait
test("parent Stop with continuing subagents keeps subagent waits, while zero or omitted background_tasks clears all", () => {
  const mk = (
    id: string,
    name: string,
    t: string,
    extra: Partial<EventEnvelope> = {},
  ): EventEnvelope => ({
    cli: "claude-code",
    cli_version: "test",
    event_id: id,
    event_name: name,
    occurred_at: t,
    sender_version: "test",
    session_id: "parent-stop-waits",
    v: 1,
    ...extra,
  });

  let row = applyEvent(
    null,
    mk("p0", "UserPromptSubmit", "2026-01-01T00:00:00.000Z", { prompt: "Start children" }),
    "2026-01-01T00:00:00.000Z",
    "machine-a",
  );
  row = applyEvent(
    row,
    mk("p1", "SubagentStart", "2026-01-01T00:00:01.000Z", {
      agent_id: "sub-a",
      agent_type: "worker",
    }),
    "2026-01-01T00:00:01.000Z",
    "machine-a",
  );
  row = applyEvent(
    row,
    mk("p2", "SubagentStart", "2026-01-01T00:00:02.000Z", {
      agent_id: "sub-b",
      agent_type: "worker",
    }),
    "2026-01-01T00:00:02.000Z",
    "machine-a",
  );
  // Main agent asks, sub-a waits for approval, sub-b works
  row = applyEvent(
    row,
    mk("p3", "PermissionRequest", "2026-01-01T00:00:03.000Z", { tool_name: "Bash" }),
    "2026-01-01T00:00:03.000Z",
    "machine-a",
  );
  row = applyEvent(
    row,
    mk("p4", "PermissionRequest", "2026-01-01T00:00:04.000Z", {
      agent_id: "sub-a",
      tool_name: "Write",
    }),
    "2026-01-01T00:00:04.000Z",
    "machine-a",
  );
  row = applyEvent(
    row,
    mk("p5", "PreToolUse", "2026-01-01T00:00:05.000Z", {
      agent_id: "sub-b",
      tool_name: "Read",
    }),
    "2026-01-01T00:00:05.000Z",
    "machine-a",
  );

  // Parent Stop listing 2 continuing subagents clears ONLY the main agent's wait
  row = applyEvent(
    row,
    mk("p6", "Stop", "2026-01-01T00:00:06.000Z", {
      background_tasks: [{ count: 2, type: "subagent" }],
    }),
    "2026-01-01T00:00:06.000Z",
    "machine-a",
  );
  assert.equal(row.activity, "idle");
  assert.equal(row.attention, "needs_approval");
  assert.equal(row.attention_evidence?.agent_id, "sub-a");
  assert.deepEqual(
    row.waiters?.map((w) => w.agent_id),
    ["sub-a"],
  );
  const summary = summarizeBoard(
    [row],
    [
      {
        last_heartbeat_at: "2026-01-01T00:00:06.000Z",
        machine_id: "machine-a",
        sender_version: "0.2.0",
        spool_depth: 0,
      },
    ],
    Date.parse("2026-01-01T00:00:10.000Z"),
  );
  assert.equal(summary.waiting, 1);
  assert.equal(summary.working_subagents, 1);

  // sub-a's own activity clears its wait
  const afterActivity = applyEvent(
    row,
    mk("p7", "PostToolUse", "2026-01-01T00:00:07.000Z", {
      agent_id: "sub-a",
      tool_name: "Write",
    }),
    "2026-01-01T00:00:07.000Z",
    "machine-a",
  );
  assert.equal(afterActivity.attention, "none");
  assert.deepEqual(afterActivity.waiters, []);

  // sub-a's own stop clears its wait
  const afterSubStop = applyEvent(
    row,
    mk("p8", "SubagentStop", "2026-01-01T00:00:07.000Z", { agent_id: "sub-a" }),
    "2026-01-01T00:00:07.000Z",
    "machine-a",
  );
  assert.equal(afterSubStop.attention, "none");
  assert.deepEqual(afterSubStop.waiters, []);

  // SessionEnd clears its wait
  const afterSessionEnd = applyEvent(
    row,
    mk("p9", "SessionEnd", "2026-01-01T00:00:07.000Z"),
    "2026-01-01T00:00:07.000Z",
    "machine-a",
  );
  assert.equal(afterSessionEnd.attention, "none");
  assert.deepEqual(afterSessionEnd.waiters, []);

  // Parent Stop with 0 subagents clears all waits and infers subagent stops
  const afterZeroStop = applyEvent(
    row,
    mk("p10", "Stop", "2026-01-01T00:00:08.000Z", { background_tasks: [] }),
    "2026-01-01T00:00:08.000Z",
    "machine-a",
  );
  assert.equal(afterZeroStop.attention, "none");
  assert.deepEqual(afterZeroStop.waiters, []);
  assert.equal(afterZeroStop.subagent_count, 0);

  // Parent Stop from a sender that omits background_tasks clears all waits without inferring stop
  const afterLegacyStop = applyEvent(
    row,
    mk("p11", "Stop", "2026-01-01T00:00:08.000Z"),
    "2026-01-01T00:00:08.000Z",
    "machine-a",
  );
  assert.equal(afterLegacyStop.attention, "none");
  assert.deepEqual(afterLegacyStop.waiters, []);
  assert.equal(afterLegacyStop.subagent_count, 2);
});

// Item 8: child event older than inferred stop does not revive wait; SessionStart clears waits except compact
test("child event older than inferred stop cannot revive wait, and normal SessionStart clears waits while compact keeps them", () => {
  const mk = (
    id: string,
    name: string,
    t: string,
    extra: Partial<EventEnvelope> = {},
  ): EventEnvelope => ({
    cli: "claude-code",
    cli_version: "test",
    event_id: id,
    event_name: name,
    occurred_at: t,
    sender_version: "test",
    session_id: "wait-revive",
    v: 1,
    ...extra,
  });

  // 8a. Parent stops with no subagents at t=20s -> inferred stop records observed_at=20s
  let row = applyEvent(
    null,
    mk("r0", "UserPromptSubmit", "2026-01-01T00:00:00.000Z", { prompt: "Go" }),
    "2026-01-01T00:00:00.000Z",
    "machine-a",
  );
  row = applyEvent(
    row,
    mk("r1", "SubagentStart", "2026-01-01T00:00:10.000Z", {
      agent_id: "sub-1",
      agent_type: "worker",
    }),
    "2026-01-01T00:00:10.000Z",
    "machine-a",
  );
  row = applyEvent(
    row,
    mk("r2", "Stop", "2026-01-01T00:00:20.000Z", { background_tasks: [] }),
    "2026-01-01T00:00:20.000Z",
    "machine-a",
  );
  assert.equal(row.attention, "none");
  assert.equal(row.subagents[0]?.status, "stopped");
  assert.equal(row.subagents[0]?.stop_basis, "inferred");

  // Delayed child PermissionRequest from t=15s (older than inferred stop at t=20s) arrives at t=25s
  const afterLateChild = applyEventDetailed(
    row,
    mk("r3", "PermissionRequest", "2026-01-01T00:00:15.000Z", {
      agent_id: "sub-1",
      tool_name: "Bash",
    }),
    "2026-01-01T00:00:25.000Z",
    "machine-a",
    { sentAt: "2026-01-01T00:00:25.000Z" },
  );
  assert.equal(afterLateChild.ignored, true);
  assert.equal(afterLateChild.row.attention, "none");
  assert.deepEqual(afterLateChild.row.waiters, []);
  assert.equal(afterLateChild.row.subagents[0]?.status, "stopped");

  // 8b. Normal SessionStart (startup, resume, clear) clears waits of ended turn; compact does not
  let waitingRow = applyEvent(
    null,
    mk("s0", "UserPromptSubmit", "2026-01-01T00:00:00.000Z", { prompt: "Ask" }),
    "2026-01-01T00:00:00.000Z",
    "machine-a",
  );
  waitingRow = applyEvent(
    waitingRow,
    mk("s1", "PermissionRequest", "2026-01-01T00:00:05.000Z", { tool_name: "Bash" }),
    "2026-01-01T00:00:05.000Z",
    "machine-a",
  );
  assert.equal(waitingRow.attention, "needs_approval");

  const afterCompact = applyEvent(
    waitingRow,
    mk("s2", "SessionStart", "2026-01-01T00:00:10.000Z", { source: "compact" }),
    "2026-01-01T00:00:10.000Z",
    "machine-a",
  );
  assert.equal(afterCompact.attention, "needs_approval");
  assert.equal(afterCompact.waiters?.length, 1);

  for (const source of ["startup", "resume", "clear"] as const) {
    const afterStart = applyEvent(
      waitingRow,
      mk(`s-${source}`, "SessionStart", "2026-01-01T00:00:15.000Z", { source }),
      "2026-01-01T00:00:15.000Z",
      "machine-a",
    );
    assert.equal(afterStart.attention, "none", `SessionStart(${source}) should clear waits`);
    assert.deepEqual(afterStart.waiters, []);
  }
});

// Item 6: Stop with zero subagents records watermark so older unseen subagent creates neither subagent nor wait
test("Stop with zero subagents blocks older events of previously unseen subagents", () => {
  const mk = (
    id: string,
    name: string,
    t: string,
    extra: Partial<EventEnvelope> = {},
  ): EventEnvelope => ({
    cli: "claude-code",
    cli_version: "test",
    event_id: id,
    event_name: name,
    occurred_at: t,
    sender_version: "test",
    session_id: "unseen-sub-watermark",
    v: 1,
    ...extra,
  });

  let row = applyEvent(
    null,
    mk("u0", "UserPromptSubmit", "2026-01-01T00:00:00.000Z", { prompt: "Work" }),
    "2026-01-01T00:00:00.000Z",
    "machine-a",
  );
  row = applyEvent(
    row,
    mk("u1", "Stop", "2026-01-01T00:00:20.000Z", { background_tasks: [] }),
    "2026-01-01T00:00:20.000Z",
    "machine-a",
  );
  assert.equal(row.lifecycle, "active");
  assert.equal(row.subagents_cleared_at, "2026-01-01T00:00:20.000Z");

  // Delayed PermissionRequest from t=5s for an unseen subagent arrives at t=30s -> ignored
  const latePerm = applyEventDetailed(
    row,
    mk("u2", "PermissionRequest", "2026-01-01T00:00:05.000Z", {
      agent_id: "sub-unseen",
      tool_name: "Bash",
    }),
    "2026-01-01T00:00:30.000Z",
    "machine-a",
    { sentAt: "2026-01-01T00:00:30.000Z" },
  );
  assert.equal(latePerm.ignored, true);
  assert.equal(latePerm.row.subagents.length, 0);
  assert.equal(latePerm.row.subagent_count, 0);
  assert.equal(latePerm.row.attention, "none");
  assert.deepEqual(latePerm.row.waiters, []);

  // Delayed SubagentStart from t=5s for an unseen subagent arrives at t=30s -> ignored
  const lateStart = applyEventDetailed(
    row,
    mk("u3", "SubagentStart", "2026-01-01T00:00:05.000Z", {
      agent_id: "sub-unseen-2",
      agent_type: "worker",
    }),
    "2026-01-01T00:00:30.000Z",
    "machine-a",
    { sentAt: "2026-01-01T00:00:30.000Z" },
  );
  assert.equal(lateStart.ignored, true);
  assert.equal(lateStart.row.subagents.length, 0);

  // A genuinely new subagent event AFTER t=20s (at t=25s) is accepted
  const freshSub = applyEventDetailed(
    row,
    mk("u4", "SubagentStart", "2026-01-01T00:00:25.000Z", {
      agent_id: "sub-fresh",
      agent_type: "worker",
    }),
    "2026-01-01T00:00:25.000Z",
    "machine-a",
    { sentAt: "2026-01-01T00:00:25.000Z" },
  );
  assert.equal(freshSub.ignored, false);
  assert.equal(freshSub.row.subagent_count, 1);
});

// Item 7: UserPromptSubmit clears main wait, keeps subagent waits ONLY after Stop with continuing subagents & no open run
test("UserPromptSubmit keeps background subagent waits only when previous turn ended with Stop listing continuing subagents", () => {
  const mk = (
    id: string,
    name: string,
    t: string,
    extra: Partial<EventEnvelope> = {},
  ): EventEnvelope => ({
    cli: "claude-code",
    cli_version: "test",
    event_id: id,
    event_name: name,
    occurred_at: t,
    sender_version: "test",
    session_id: "prompt-bg-waits",
    v: 1,
    ...extra,
  });

  // Case A: Turn 1 ends with Stop listing continuing subagent; sub-bg waits; main agent also gets a wait.
  // Next UserPromptSubmit clears main agent's wait and keeps sub-bg's wait.
  let row = applyEvent(
    null,
    mk("p0", "UserPromptSubmit", "2026-01-01T00:00:00.000Z", { prompt: "Turn 1" }),
    "2026-01-01T00:00:00.000Z",
    "machine-a",
  );
  row = applyEvent(
    row,
    mk("p1", "SubagentStart", "2026-01-01T00:00:02.000Z", {
      agent_id: "sub-bg",
      agent_type: "worker",
    }),
    "2026-01-01T00:00:02.000Z",
    "machine-a",
  );
  row = applyEvent(
    row,
    mk("p2", "PermissionRequest", "2026-01-01T00:00:04.000Z", {
      agent_id: "sub-bg",
      tool_name: "Bash",
    }),
    "2026-01-01T00:00:04.000Z",
    "machine-a",
  );
  row = applyEvent(
    row,
    mk("p3", "Stop", "2026-01-01T00:00:06.000Z", {
      background_tasks: [{ count: 1, type: "subagent" }],
    }),
    "2026-01-01T00:00:06.000Z",
    "machine-a",
  );
  // Suppose main agent also raised an idle wait before the next prompt
  row = applyEvent(
    row,
    mk("p4", "PermissionRequest", "2026-01-01T00:00:07.000Z", { tool_name: "Edit" }),
    "2026-01-01T00:00:07.000Z",
    "machine-a",
  );
  assert.equal(row.waiters?.length, 2);

  // Next UserPromptSubmit: clears main wait, keeps sub-bg wait!
  const afterNextPrompt = applyEvent(
    row,
    mk("p5", "UserPromptSubmit", "2026-01-01T00:00:10.000Z", { prompt: "Turn 2" }),
    "2026-01-01T00:00:10.000Z",
    "machine-a",
  );
  assert.equal(afterNextPrompt.activity, "running");
  assert.equal(afterNextPrompt.attention, "needs_approval");
  assert.equal(afterNextPrompt.attention_evidence?.agent_id, "sub-bg");
  assert.deepEqual(
    afterNextPrompt.waiters?.map((w) => w.agent_id),
    ["sub-bg"],
  );

  // Case B: While Turn 2's main run IS open (no Stop), a new UserPromptSubmit interrupts it -> clears ALL waits
  const afterInterruptPrompt = applyEvent(
    afterNextPrompt,
    mk("p6", "UserPromptSubmit", "2026-01-01T00:00:15.000Z", { prompt: "Interrupt Turn 2" }),
    "2026-01-01T00:00:15.000Z",
    "machine-a",
  );
  assert.equal(afterInterruptPrompt.attention, "none");
  assert.deepEqual(afterInterruptPrompt.waiters, []);

  // Case C: Foreground subagent waiting while main run is open (no Stop at all) -> UserPromptSubmit clears all
  let fgRow = applyEvent(
    null,
    mk("fg0", "UserPromptSubmit", "2026-01-01T00:01:00.000Z", {
      prompt: "Foreground run",
      session_id: "fg-sub-session",
    }),
    "2026-01-01T00:01:00.000Z",
    "machine-a",
  );
  fgRow = applyEvent(
    fgRow,
    mk("fg1", "PermissionRequest", "2026-01-01T00:01:02.000Z", {
      agent_id: "sub-fg",
      session_id: "fg-sub-session",
      tool_name: "Bash",
    }),
    "2026-01-01T00:01:02.000Z",
    "machine-a",
  );
  assert.equal(fgRow.attention, "needs_approval");
  const fgCleared = applyEvent(
    fgRow,
    mk("fg2", "UserPromptSubmit", "2026-01-01T00:01:05.000Z", {
      prompt: "New prompt interrupting foreground subagent",
      session_id: "fg-sub-session",
    }),
    "2026-01-01T00:01:05.000Z",
    "machine-a",
  );
  assert.equal(fgCleared.attention, "none");
  assert.deepEqual(fgCleared.waiters, []);
});

// Review Item 5(a) & 5(c): subagents_cleared_at applies to known subagents;
// parent Stop inferred stop & wait clearing apply only to subagents observed at or before Stop.
test("subagents_cleared_at blocks older events for known stopped subagents, and parent Stop only clears subagents observed at or before Stop", () => {
  const mk = (
    id: string,
    name: string,
    t: string,
    extra: Partial<EventEnvelope> = {},
  ): EventEnvelope => ({
    cli: "claude-code",
    cli_version: "test",
    event_id: id,
    event_name: name,
    occurred_at: t,
    sender_version: "test",
    session_id: "sub-clear-and-bound",
    v: 1,
    ...extra,
  });

  // 5(a): known subagent stops at t=2s, parent Stop(0 subagents) at t=10s, delayed PermissionRequest at t=5s arrives at t=12s
  let row = applyEvent(
    null,
    mk("a0", "UserPromptSubmit", "2026-01-01T00:00:00.000Z", { prompt: "Start" }),
    "2026-01-01T00:00:00.000Z",
    "machine-a",
  );
  row = applyEvent(
    row,
    mk("a1", "SubagentStart", "2026-01-01T00:00:01.000Z", {
      agent_id: "sub-stopped",
      agent_type: "worker",
    }),
    "2026-01-01T00:00:01.000Z",
    "machine-a",
  );
  row = applyEvent(
    row,
    mk("a2", "SubagentStop", "2026-01-01T00:00:02.000Z", { agent_id: "sub-stopped" }),
    "2026-01-01T00:00:02.000Z",
    "machine-a",
  );
  row = applyEvent(
    row,
    mk("a3", "Stop", "2026-01-01T00:00:10.000Z", { background_tasks: [] }),
    "2026-01-01T00:00:10.000Z",
    "machine-a",
  );
  const lateForKnown = applyEventDetailed(
    row,
    mk("a4", "PermissionRequest", "2026-01-01T00:00:05.000Z", {
      agent_id: "sub-stopped",
      tool_name: "Bash",
    }),
    "2026-01-01T00:00:12.000Z",
    "machine-a",
    { sentAt: "2026-01-01T00:00:12.000Z" },
  );
  assert.equal(lateForKnown.ignored, true);
  assert.equal(lateForKnown.row.attention, "none");
  assert.deepEqual(lateForKnown.row.waiters, []);
  assert.equal(lateForKnown.row.subagents[0]?.status, "stopped");

  const lateStartForKnown = applyEventDetailed(
    row,
    mk("a5", "SubagentStart", "2026-01-01T00:00:05.000Z", {
      agent_id: "sub-stopped",
      agent_type: "worker",
    }),
    "2026-01-01T00:00:12.000Z",
    "machine-a",
    { sentAt: "2026-01-01T00:00:12.000Z" },
  );
  assert.equal(lateStartForKnown.ignored, true);
  assert.equal(lateStartForKnown.row.subagents[0]?.status, "stopped");

  // 5(c): sub-old waits at t=3s, sub-new waits at t=9s, delayed parent Stop(0 subagents) at t=5s arrives at t=11s
  let rowC = applyEvent(
    null,
    mk("c0", "UserPromptSubmit", "2026-01-01T00:00:00.000Z", {
      prompt: "Go",
      session_id: "stop-bound-c",
    }),
    "2026-01-01T00:00:00.000Z",
    "machine-a",
  );
  rowC = applyEvent(
    rowC,
    mk("c1", "SubagentStart", "2026-01-01T00:00:02.000Z", {
      agent_id: "sub-old",
      agent_type: "worker",
      session_id: "stop-bound-c",
    }),
    "2026-01-01T00:00:02.000Z",
    "machine-a",
  );
  rowC = applyEvent(
    rowC,
    mk("c2", "PermissionRequest", "2026-01-01T00:00:03.000Z", {
      agent_id: "sub-old",
      session_id: "stop-bound-c",
      tool_name: "Bash",
    }),
    "2026-01-01T00:00:03.000Z",
    "machine-a",
  );
  rowC = applyEvent(
    rowC,
    mk("c3", "SubagentStart", "2026-01-01T00:00:08.000Z", {
      agent_id: "sub-new",
      agent_type: "worker",
      session_id: "stop-bound-c",
    }),
    "2026-01-01T00:00:08.000Z",
    "machine-a",
  );
  rowC = applyEvent(
    rowC,
    mk("c4", "PermissionRequest", "2026-01-01T00:00:09.000Z", {
      agent_id: "sub-new",
      session_id: "stop-bound-c",
      tool_name: "Edit",
    }),
    "2026-01-01T00:00:09.000Z",
    "machine-a",
  );
  rowC = applyEvent(
    rowC,
    mk("c5", "Stop", "2026-01-01T00:00:05.000Z", {
      background_tasks: [],
      session_id: "stop-bound-c",
    }),
    "2026-01-01T00:00:11.000Z",
    "machine-a",
    { sentAt: "2026-01-01T00:00:11.000Z" },
  );
  const oldSub = rowC.subagents.find((s) => s.agent_id === "sub-old");
  const newSub = rowC.subagents.find((s) => s.agent_id === "sub-new");
  assert.equal(oldSub?.status, "stopped");
  assert.equal(oldSub?.stop_basis, "inferred");
  assert.equal(newSub?.status, "running");
  assert.equal(rowC.subagent_count, 1);
  assert.equal(rowC.attention, "needs_approval");
  assert.deepEqual(
    rowC.waiters?.map((w) => w.agent_id),
    ["sub-new"],
  );
});
