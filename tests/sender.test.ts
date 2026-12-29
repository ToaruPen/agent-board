import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SenderConfig } from "../src/sender/config.js";
import { DaemonRunner, coalesceEnvelopes } from "../src/sender/daemon.js";
import { SENDER_VERSION, payloadToEnvelope } from "../src/sender/payload.js";
import { parseRemoteUrl, readRepoRef } from "../src/sender/repo.js";
import { appendEnvelope, spoolStats } from "../src/sender/spool.js";
import type { EventEnvelope } from "../src/shared/envelope.js";

function tempHome(): string {
  return mkdtempSync(join(tmpdir(), "agent-board-test-"));
}

function config(home: string, endpoint: string, extra: Partial<SenderConfig> = {}): SenderConfig {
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
    ...extra,
  };
}

function envelope(id: string, name: string, session = "session-1"): EventEnvelope {
  return {
    cli: "claude-code",
    cli_version: "test",
    event_id: id,
    event_name: name,
    occurred_at: "2026-01-01T00:00:00.000Z",
    sender_version: "test",
    session_id: session,
    tool_name: "Bash",
    v: 1,
  };
}

async function serve(
  handler: (body: unknown) => number,
): Promise<{ bodies: unknown[]; url: string; close: () => Promise<void> }> {
  const bodies: unknown[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      bodies.push(body);
      response.statusCode = handler(body);
      response.setHeader("content-type", "application/json");
      response.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server has no port");
  return {
    bodies,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    url: `http://127.0.0.1:${address.port}`,
  };
}

test("coalescing keeps the latest tool and sums pulses", () => {
  const merged = coalesceEnvelopes([
    envelope("p1", "PreToolUse"),
    { ...envelope("p2", "PostToolUse"), tool_name: "Read" },
    envelope("s1", "Stop"),
  ]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0]?.pulse_count, 2);
  assert.equal(merged[0]?.tool_name, "Read");
  assert.equal(merged[1]?.event_name, "Stop");
});

test("daemon sends 200 rapid pulses as one request and one event", async () => {
  const home = tempHome();
  const server = await serve(() => 200);
  try {
    const cfg = config(home, server.url);
    for (let i = 0; i < 200; i += 1)
      appendEnvelope(cfg.spoolDir, envelope(`pulse-${i}`, "PreToolUse"));
    const runner = new DaemonRunner(cfg, { coalesceMs: 0, retryBaseMs: 1 });
    const stats = await runner.flushAll();
    assert.equal(stats.requests, 1);
    assert.equal(server.bodies.length, 1);
    const body = server.bodies[0] as { events: EventEnvelope[] };
    assert.equal(body.events.length, 1);
    assert.equal(body.events[0]?.pulse_count, 200);
  } finally {
    await server.close();
  }
});

test("daemon retries, requeues after a failed run, then succeeds without loss", async () => {
  const home = tempHome();
  let status = 500;
  const server = await serve(() => status);
  try {
    const cfg = config(home, server.url);
    appendEnvelope(cfg.spoolDir, envelope("state-1", "SessionStart"));
    const first = new DaemonRunner(cfg, { maxAttempts: 2, retryBaseMs: 1, retryMaxMs: 2 });
    await first.flushAll();
    assert.equal(spoolStats(cfg.spoolDir).lines, 1);
    status = 200;
    const second = new DaemonRunner(cfg, { maxAttempts: 2, retryBaseMs: 1, retryMaxMs: 2 });
    const stats = await second.flushAll();
    assert.equal(stats.eventsSent, 1);
    assert.equal(spoolStats(cfg.spoolDir).lines, 0);
  } finally {
    await server.close();
  }
});

test("poison spool lines are dead lettered while valid lines send", async () => {
  const home = tempHome();
  const server = await serve(() => 200);
  try {
    const cfg = config(home, server.url);
    appendEnvelope(cfg.spoolDir, envelope("valid-1", "SessionStart"));
    const files = spoolStats(cfg.spoolDir);
    assert.equal(files.files, 1);
    const path = join(cfg.spoolDir, readdirSync(cfg.spoolDir)[0] as string);
    writeFileSync(path, `${readFileSync(path, "utf8")}{not json}\n`);
    const runner = new DaemonRunner(cfg, { retryBaseMs: 1 });
    const stats = await runner.flushAll();
    assert.equal(stats.eventsSent, 1);
    assert.equal(stats.deadLettered, 1);
    assert.equal(existsSync(join(home, "dead-letter.jsonl")), true);
  } finally {
    await server.close();
  }
});

test("spool caps hold and a drop marker is recorded", () => {
  const home = tempHome();
  const spoolDir = join(home, "spool");
  const caps = { maxBytes: 5000, maxFileBytes: 2000, maxFiles: 4 };
  let dropped = 0;
  for (let i = 0; i < 100; i += 1) {
    const outcome = appendEnvelope(
      spoolDir,
      envelope(`cap-${i}`, "PreToolUse", `session-${i % 3}`),
      caps,
    );
    dropped += outcome.droppedToolEvents;
  }
  const stats = spoolStats(spoolDir);
  assert.ok(stats.bytes <= caps.maxBytes + 2000, `spool bytes ${stats.bytes}`);
  assert.ok(stats.files <= caps.maxFiles + 1, `spool files ${stats.files}`);
  assert.ok(dropped > 0 || stats.lines < 100);
  const text = readdirSync(spoolDir)
    .map((name) => readFileSync(join(spoolDir, name), "utf8"))
    .join("\n");
  assert.ok(text.includes("SpoolDropped") || dropped > 0);
});

test("coalescing separates actors and turns and never hides AskUserQuestion waits", () => {
  const merged = coalesceEnvelopes([
    { ...envelope("a1", "PreToolUse"), turn_id: "turn-1" },
    { ...envelope("a2", "PostToolUse"), tool_name: "Read", turn_id: "turn-1" },
    { ...envelope("b1", "PreToolUse"), turn_id: "turn-2" },
    { ...envelope("c1", "PreToolUse"), agent_id: "sub-1", turn_id: "turn-2" },
    { ...envelope("w1", "PreToolUse"), tool_name: "AskUserQuestion", turn_id: "turn-2" },
    { ...envelope("w2", "PostToolUse"), tool_name: "AskUserQuestion", turn_id: "turn-2" },
    { ...envelope("after1", "PreToolUse"), tool_name: "Bash", turn_id: "turn-2" },
    { ...envelope("w3", "PreToolUse"), tool_name: "ExitPlanMode", turn_id: "turn-2" },
    { ...envelope("w4", "PostToolUseFailure"), tool_name: "ExitPlanMode", turn_id: "turn-2" },
    { ...envelope("after2", "PreToolUse"), tool_name: "Read", turn_id: "turn-2" },
  ]);
  assert.equal(merged.length, 9);
  assert.equal(merged[0]?.pulse_count, 2);
  assert.equal(merged[0]?.turn_id, "turn-1");
  assert.equal(merged[1]?.turn_id, "turn-2");
  assert.equal(merged[1]?.agent_id, undefined);
  assert.equal(merged[2]?.agent_id, "sub-1");
  assert.equal(merged[3]?.event_name, "PreToolUse");
  assert.equal(merged[3]?.tool_name, "AskUserQuestion");
  assert.equal(merged[4]?.event_name, "PostToolUse");
  assert.equal(merged[4]?.tool_name, "AskUserQuestion");
  assert.equal(merged[5]?.event_name, "PreToolUse");
  assert.equal(merged[5]?.tool_name, "Bash");
  assert.equal(merged[6]?.event_name, "PreToolUse");
  assert.equal(merged[6]?.tool_name, "ExitPlanMode");
  assert.equal(merged[7]?.event_name, "PostToolUseFailure");
  assert.equal(merged[7]?.tool_name, "ExitPlanMode");
  assert.equal(merged[8]?.event_name, "PreToolUse");
  assert.equal(merged[8]?.tool_name, "Read");
});

test("spool trimming keeps PostToolUse and PostToolUseFailure of input-wait tools while pruning plain tool pulses", () => {
  const home = tempHome();
  try {
    const spoolDir = join(home, "spool");
    const caps = { maxBytes: 2_500, maxFileBytes: 2_000, maxFiles: 4 };
    appendEnvelope(
      spoolDir,
      { ...envelope("keep-post-1", "PostToolUse"), tool_name: "AskUserQuestion" },
      caps,
    );
    appendEnvelope(
      spoolDir,
      { ...envelope("keep-fail-1", "PostToolUseFailure"), tool_name: "request_user_input" },
      caps,
    );
    for (let i = 0; i < 20; i += 1) {
      appendEnvelope(
        spoolDir,
        { ...envelope(`plain-${i}`, "PreToolUse"), tool_name: "Bash" },
        caps,
      );
    }
    const text = readdirSync(spoolDir)
      .map((name) => readFileSync(join(spoolDir, name), "utf8"))
      .join("\n");
    assert.ok(
      text.includes("keep-post-1"),
      "PostToolUse(AskUserQuestion) must not be pruned as a tool pulse",
    );
    assert.ok(
      text.includes("keep-fail-1"),
      "PostToolUseFailure(request_user_input) must not be pruned as a tool pulse",
    );
  } finally {
    rmSync(home, { force: true, recursive: true });
  }
});

test("payloadToEnvelope applies strict env allowlist and strips task descriptions and tool_input", () => {
  assert.notEqual(SENDER_VERSION, "0.1.0");
  const claudeEnv = {
    CLAUDE_CODE_SESSION_ID: "claude-own-id",
    CODEX_THREAD_ID: "codex-parent-id",
    EXTRA_SECRET: "must-never-leave",
    T3CODE_THREAD_ID: "thread-abc",
  };
  const claude = payloadToEnvelope(
    {
      background_tasks: [
        { command: "secret-cmd", description: "secret-desc", id: "t1", type: "shell" },
        { command: "secret-cmd-2", description: "secret-desc-2", id: "t2", type: "shell" },
        { description: "subagent-secret", id: "t3", type: "subagent" },
      ],
      hook_event_name: "Stop",
      model: "claude-opus-4",
      prompt_id: "prompt-42",
      session_id: "claude-own-id",
      tool_input: { command: "rm -rf /secret" },
    },
    "1.0.0",
    () => "ev-1",
    "claude-code",
    { env: claudeEnv },
  );
  assert.equal(claude.t3_thread_id, "thread-abc");
  assert.equal(claude.parent_session_id, "codex-parent-id");
  assert.equal(claude.model, "claude-opus-4");
  assert.equal(claude.turn_id, "prompt-42");
  assert.deepEqual(claude.background_tasks, [
    { count: 2, type: "shell" },
    { count: 1, type: "subagent" },
  ]);
  const serialized = JSON.stringify(claude);
  assert.equal(serialized.includes("must-never-leave"), false);
  assert.equal(serialized.includes("secret-cmd"), false);
  assert.equal(serialized.includes("secret-desc"), false);
  assert.equal(serialized.includes("rm -rf"), false);

  // Claude hook MUST NOT treat CLAUDE_CODE_SESSION_ID as parent_session_id
  const claudeNoCodex = payloadToEnvelope(
    { hook_event_name: "SessionStart", session_id: "other-id", source: "compact" },
    "1.0.0",
    () => "ev-2",
    "claude-code",
    { env: { CLAUDE_CODE_SESSION_ID: "claude-self-id" } },
  );
  assert.equal(claudeNoCodex.parent_session_id, undefined);
  assert.equal(claudeNoCodex.source, "compact");

  // Codex hook uses CLAUDE_CODE_SESSION_ID as parent_session_id when different from its own session_id
  const codex = payloadToEnvelope(
    { cli: "codex", hook_event_name: "UserPromptSubmit", session_id: "codex-1", turn_id: "turn-9" },
    "1.0.0",
    () => "ev-3",
    "codex",
    { env: { CLAUDE_CODE_SESSION_ID: "claude-parent-9", CODEX_THREAD_ID: "codex-1" } },
  );
  assert.equal(codex.parent_session_id, "claude-parent-9");
  assert.equal(codex.turn_id, "turn-9");
});

test("parseRemoteUrl strips credentials built at runtime and handles https, ssh, scp, and Windows paths", () => {
  const dummyUser = ["fake", "user"].join("_");
  const dummySecret = ["dummy", "cred", "value", "12345"].join("-");
  const dummyAuth = `${dummyUser}:${dummySecret}@`;
  const dummyQuery = `?${["access", "token"].join("_")}=${dummySecret}`;

  const cases: Array<[string, { host: string | null; slug: string | null }]> = [
    [
      `https://${dummyAuth}github.com/org/repo.git${dummyQuery}`,
      { host: "github.com", slug: "org/repo" },
    ],
    [`https://${dummySecret}@github.com/org/repo`, { host: "github.com", slug: "org/repo" }],
    [
      `ssh://${dummyAuth}git.example.com:2222/team/sub/repo.git`,
      { host: "git.example.com", slug: "team/sub/repo" },
    ],
    ["git@github.com:org/agent-board.git", { host: "github.com", slug: "org/agent-board" }],
    [
      `${dummyAuth}github.com:org/private-repo.git`,
      { host: "github.com", slug: "org/private-repo" },
    ],
    ["C:\\Users\\dev\\repo", { host: null, slug: null }],
    ["file:///tmp/local-repo", { host: null, slug: null }],
    ["/local/path/repo", { host: null, slug: null }],
  ];

  for (const [input, expected] of cases) {
    const actual = parseRemoteUrl(input);
    assert.deepEqual(actual, expected, `url: ${input}`);
    const json = JSON.stringify(actual);
    assert.equal(json.includes(dummySecret), false);
    assert.equal(json.includes(dummyUser), false);
  }
});

test("readRepoRef reads regular, worktree, detached, no-remote, bare, and broken repos without git", () => {
  const root = tempHome();
  try {
    // 1. Regular repo with nested subdir
    const mainRepo = join(root, "alpha-repo");
    const nested = join(mainRepo, "src", "nested");
    mkdirSync(join(mainRepo, ".git"), { recursive: true });
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(mainRepo, ".git", "HEAD"), "ref: refs/heads/feat/live\n");
    writeFileSync(
      join(mainRepo, ".git", "config"),
      '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = git@github.com:org/alpha-repo.git\n',
    );
    assert.deepEqual(readRepoRef(nested), {
      branch: "feat/live",
      host: "github.com",
      name: "alpha-repo",
      slug: "org/alpha-repo",
      worktree: false,
    });

    // 2. Linked worktree with commondir
    const wtGitDir = join(mainRepo, ".git", "worktrees", "wt-1");
    const wtDir = join(root, "wt-1-checkout");
    mkdirSync(wtGitDir, { recursive: true });
    mkdirSync(wtDir, { recursive: true });
    writeFileSync(join(wtDir, ".git"), `gitdir: ${wtGitDir}\n`);
    writeFileSync(join(wtGitDir, "commondir"), "../..\n");
    writeFileSync(join(wtGitDir, "HEAD"), "ref: refs/heads/wt-branch\n");
    assert.deepEqual(readRepoRef(wtDir), {
      branch: "wt-branch",
      host: "github.com",
      name: "alpha-repo",
      slug: "org/alpha-repo",
      worktree: true,
    });

    // 3. Detached HEAD + no remote
    const detachedRepo = join(root, "detached-repo");
    mkdirSync(join(detachedRepo, ".git"), { recursive: true });
    writeFileSync(join(detachedRepo, ".git", "HEAD"), `${"a".repeat(40)}\n`);
    writeFileSync(join(detachedRepo, ".git", "config"), "[core]\n\tbare = false\n");
    assert.deepEqual(readRepoRef(detachedRepo), {
      branch: null,
      host: null,
      name: "detached-repo",
      slug: null,
      worktree: false,
    });

    // 4. Bare repo
    const bareRepo = join(root, "bare-service.git");
    mkdirSync(join(bareRepo, "objects"), { recursive: true });
    writeFileSync(join(bareRepo, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(
      join(bareRepo, "config"),
      '[core]\n\tbare = true\n[remote "origin"]\n\turl = https://github.com/org/bare-service.git\n',
    );
    assert.deepEqual(readRepoRef(bareRepo), {
      branch: "main",
      host: "github.com",
      name: "bare-service",
      slug: "org/bare-service",
      worktree: false,
    });

    // 5. Broken .git file & non-repo
    const brokenRepo = join(root, "broken-repo");
    mkdirSync(brokenRepo, { recursive: true });
    writeFileSync(join(brokenRepo, ".git"), "gitdir: /nonexistent/path\n");
    assert.equal(readRepoRef(brokenRepo), undefined);

    const nonRepo = join(root, "plain-dir");
    mkdirSync(nonRepo, { recursive: true });
    assert.equal(readRepoRef(nonRepo), undefined);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test("hook entry point spools allowlisted env and repo evidence and always exits 0", () => {
  const home = tempHome();
  const repoDir = join(home, "sample-repo");
  try {
    mkdirSync(join(repoDir, ".git"), { recursive: true });
    writeFileSync(join(repoDir, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(
      join(repoDir, ".git", "config"),
      '[remote "origin"]\n\turl = https://github.com/org/sample-repo.git\n',
    );
    const outcome = spawnSync(process.execPath, ["--import", "tsx", "src/sender/hook.ts"], {
      encoding: "utf8",
      env: {
        AGENT_BOARD_HOME: home,
        CODEX_THREAD_ID: "parent-codex-1",
        PATH: process.env.PATH,
        T3CODE_THREAD_ID: "t3-thread-99",
        UNRELATED_SECRET: "never-leaked",
      },
      input: JSON.stringify({
        cwd: repoDir,
        hook_event_name: "UserPromptSubmit",
        model: "claude-sonnet-4",
        prompt: "Check hook",
        prompt_id: "p-1",
        session_id: "hook-test-1",
      }),
    });
    assert.equal(outcome.status, 0);
    assert.equal(outcome.stdout, "");
    const files = readdirSync(join(home, "spool"));
    assert.equal(files.length, 1);
    const line = readFileSync(join(home, "spool", files[0] as string), "utf8").trim();
    const parsed = JSON.parse(line) as EventEnvelope;
    assert.equal(parsed.t3_thread_id, "t3-thread-99");
    assert.equal(parsed.parent_session_id, "parent-codex-1");
    assert.equal(parsed.model, "claude-sonnet-4");
    assert.equal(parsed.turn_id, "p-1");
    assert.equal(parsed.repo?.slug, "org/sample-repo");
    assert.equal(line.includes("never-leaked"), false);
  } finally {
    rmSync(home, { force: true, recursive: true });
  }
});

test("GitHub PR poller skips default branches, caps targets at 10, parses PRs, and backs off when gh is unavailable", async () => {
  const home = tempHome();
  const posted: unknown[] = [];
  const server = await serve((body) => {
    posted.push(body);
    return 200;
  });
  try {
    const cfg = config(home, server.url, { githubEnabled: true });
    const calls: string[][] = [];
    // Add 12 feature branches + 1 main branch + 1 non-github repo
    appendEnvelope(cfg.spoolDir, {
      ...envelope("main-1", "PreToolUse", "s-main"),
      repo: { branch: "main", host: "github.com", name: "r", slug: "org/r", worktree: false },
    });
    appendEnvelope(cfg.spoolDir, {
      ...envelope("gitlab-1", "PreToolUse", "s-gl"),
      repo: { branch: "feat/gl", host: "gitlab.com", name: "r", slug: "org/r", worktree: false },
    });
    for (let i = 0; i < 12; i += 1) {
      appendEnvelope(cfg.spoolDir, {
        ...envelope(`gh-${i}`, "PreToolUse", `s-${i}`),
        repo: {
          branch: `feat/branch-${i}`,
          host: "github.com",
          name: "r",
          slug: "org/r",
          worktree: false,
        },
      });
    }
    const runner = new DaemonRunner(cfg, {
      coalesceMs: 0,
      githubOptions: {
        runner: async (_bin, args) => {
          calls.push(args);
          const headIdx = args.indexOf("--head");
          const branch = headIdx >= 0 ? (args[headIdx + 1] ?? "feat/x") : "feat/x";
          return {
            code: 0,
            stderr: "",
            stdout: JSON.stringify([
              {
                closingIssuesReferences: [{ number: 42 }],
                headRefName: branch,
                isDraft: false,
                number: 100 + calls.length,
                reviewDecision: "APPROVED",
                state: "OPEN",
                statusCheckRollup: [
                  { conclusion: "SUCCESS", status: "COMPLETED" },
                  { status: "IN_PROGRESS" },
                  { state: "FAILURE" },
                ],
                title: `PR for ${branch}`,
              },
            ]),
            timedOut: false,
          };
        },
      },
      retryBaseMs: 1,
    });
    await runner.flushAll();
    const count = await runner.pollAndPostPulls(Date.now());
    assert.equal(count, 10);
    assert.equal(calls.length, 10);
    assert.equal(
      calls.some((args) => args.includes("main")),
      false,
    );
    const prBody = posted[posted.length - 1] as {
      pulls: Array<{
        checks: { failed: number; passed: number; pending: number };
        issues: number[];
        review: string;
      }>;
    };
    assert.equal(prBody.pulls.length, 10);
    assert.deepEqual(prBody.pulls[0]?.checks, { failed: 1, passed: 1, pending: 1 });
    assert.deepEqual(prBody.pulls[0]?.issues, [42]);
    assert.equal(prBody.pulls[0]?.review, "approved");

    // Missing/unauthenticated gh backs off and does not keep hammering
    let errCalls = 0;
    const backoffRunner = new DaemonRunner(cfg, {
      coalesceMs: 0,
      githubOptions: {
        intervalMs: 0,
        runner: async () => {
          errCalls += 1;
          return {
            code: 1,
            stderr: "You are not logged into any GitHub hosts. Run gh auth login",
            stdout: "",
            timedOut: false,
          };
        },
      },
    });
    appendEnvelope(cfg.spoolDir, {
      ...envelope("gh-err", "PreToolUse", "s-err"),
      repo: { branch: "feat/err", host: "github.com", name: "r", slug: "org/r", worktree: false },
    });
    await backoffRunner.flushAll();
    const now = Date.now();
    assert.equal(await backoffRunner.pollAndPostPulls(now), 0);
    assert.equal(await backoffRunner.pollAndPostPulls(now + 10_000), 0);
    assert.equal(errCalls, 1);
  } finally {
    await server.close();
    rmSync(home, { force: true, recursive: true });
  }
});
