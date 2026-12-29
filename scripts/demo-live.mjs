// A local board with synthetic agents, for trying the UI and for screenshots. Everything runs in
// a temporary directory on 127.0.0.1. It never reads ~/.agent-board and never leaves the machine.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const port = Number(process.env.PORT ?? 8799);
const base = `http://127.0.0.1:${port}`;
const tmp = mkdtempSync(join(tmpdir(), "agent-board-demo-"));
const MACHINES = ["desk-mac", "build-linux", "studio-win", "old-laptop"];
const token = (machine) => `demo-${machine}`;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const repo = (slug, branch, worktree = false) => ({
  branch,
  host: "github.com",
  name: slug.split("/")[1],
  slug,
  worktree,
});
const SHOP = repo("example/shop-front", "main");
const API = repo("example/billing-api", "fix/invoice-rounding", true);
const GAME = repo("example/tiny-planet", "feat/water-shader", true);
const DOCS = repo("example/handbook", "main");
const cwdOf = (r) => `/example/${r.worktree ? `worktrees/${r.name}/${r.branch}` : r.name}`;

let seed = 7;
function pick(list) {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return list[Math.floor((seed / 2147483648) * list.length)];
}

function envelope(session, name, atMs, extra = {}) {
  return {
    cli: session.cli,
    cli_version: "demo",
    cwd: cwdOf(session.repo),
    event_id: randomUUID(),
    event_name: name,
    model: session.model,
    occurred_at: new Date(atMs).toISOString(),
    repo: session.repo,
    sender_version: "0.2.0",
    session_id: session.id,
    v: 1,
    ...(session.parent ? { parent_session_id: session.parent } : {}),
    ...(session.t3 ? { t3_thread_id: session.t3 } : {}),
    ...extra,
  };
}

async function post(machine, path, body) {
  const response = await fetch(`${base}${path}`, {
    body: JSON.stringify(body),
    headers: { authorization: `Bearer ${token(machine)}`, "content-type": "application/json" },
    method: "POST",
  });
  if (!response.ok)
    throw new Error(`${path} returned ${response.status}: ${await response.text()}`);
}

async function send(machine, events) {
  for (let i = 0; i < events.length; i += 50) {
    await post(machine, "/api/ingest", {
      events: events.slice(i, i + 50),
      sent_at: new Date().toISOString(),
    });
  }
}

const FEATURES = {
  "build-linux": ["queues"],
  "desk-mac": ["github", "queues", "t3"],
  "old-laptop": ["queues"],
  "studio-win": ["t3"],
};
const beat = (machine) =>
  post(machine, "/api/heartbeat", {
    features: FEATURES[machine],
    sender_version: "0.2.0",
    spool_depth: 0,
  });

const session = (id, machine, cli, r, extra = {}) => ({
  cli,
  id,
  machine,
  model: cli === "codex" ? "gpt-demo" : "claude-demo",
  repo: r,
  ...extra,
});

const PAST_PROMPTS = [
  "請求書の端数処理を直して、テストを追加して",
  "カート画面の読み込みが遅い原因を調べて",
  "水面シェーダーの反射をモバイルでも動くようにして",
  "オンボーディングの手順書を最新の構成に合わせて更新して",
  "CIの型エラーを直して",
  "検索結果のページ送りを実装して",
];

function pastRuns(now) {
  const batches = new Map(MACHINES.map((machine) => [machine, []]));
  for (let i = 0; i < 130; i += 1) {
    const machine = pick(MACHINES);
    const s = session(
      `past-${i}`,
      machine,
      pick(["codex", "claude-code"]),
      pick([SHOP, API, GAME, DOCS]),
    );
    const start = now - 20 * MINUTE - Math.floor((i / 130) * 23 * HOUR) - pick([0, 3, 9]) * MINUTE;
    const length = pick([1, 2, 4, 7, 12, 25, 48]) * MINUTE;
    const end = Math.min(start + length, now - 5 * MINUTE);
    const events = batches.get(machine);
    events.push(envelope(s, "SessionStart", start - 1000));
    events.push(envelope(s, "UserPromptSubmit", start, { prompt: pick(PAST_PROMPTS) }));
    events.push(envelope(s, "PreToolUse", start + 2000, { pulse_count: 4, tool_name: "Bash" }));
    if (i % 5 === 0 && end - start > 3 * MINUTE) {
      events.push(
        envelope(s, "PermissionRequest", start + (end - start) * 0.3, { tool_name: "Bash" }),
      );
      events.push(envelope(s, "PostToolUse", start + (end - start) * 0.6, { tool_name: "Bash" }));
    }
    const finish = i % 17 === 0 ? "StopFailure" : i % 11 === 0 ? "Interrupt" : "Stop";
    events.push(envelope(s, finish, end, { last_assistant_message: "変更を終えました。" }));
    if (finish !== "StopFailure") events.push(envelope(s, "SessionEnd", end + 1000));
  }
  return batches;
}

const LIVE = {
  api: session("live-api", "desk-mac", "claude-code", API, { t3: "thread:demo-1" }),
  docs: session("live-docs", "desk-mac", "claude-code", DOCS),
  game: session("live-game", "build-linux", "codex", GAME),
  laptop: session("live-laptop", "old-laptop", "codex", DOCS),
  quiet: session("live-quiet", "studio-win", "codex", SHOP),
  // Asks inside T3 Code, where no hook sees it.
  rates: session(
    "live-rates",
    "desk-mac",
    "claude-code",
    { ...API, branch: "main", worktree: false },
    { t3: "thread:demo-3" },
  ),
  review: session("live-review", "desk-mac", "codex", API, { parent: "live-api" }),
  shop: session("live-shop", "studio-win", "claude-code", SHOP),
  wait: session("live-wait", "build-linux", "claude-code", SHOP),
};

function liveOpening(now) {
  const at = (minutes) => now - minutes * MINUTE;
  const open = (s, minutes, prompt) => [
    envelope(s, "SessionStart", at(minutes) - 500),
    envelope(s, "UserPromptSubmit", at(minutes), { prompt }),
  ];
  const tool = (s, minutes, name, extra = {}) =>
    envelope(s, "PreToolUse", at(minutes), { tool_name: name, ...extra });
  return new Map([
    [
      "desk-mac",
      [
        ...open(LIVE.api, 95, "請求額の丸め誤差を直し、過去の請求書にも影響がないか確かめて"),
        envelope(LIVE.api, "Stop", at(60), {
          last_assistant_message: "原因は税計算の順序でした。",
        }),
        envelope(LIVE.api, "UserPromptSubmit", at(42), {
          prompt: "続けて。レビューも並行で回して",
        }),
        envelope(LIVE.api, "SubagentStart", at(18), {
          agent_id: "sub-1",
          agent_type: "code-reviewer",
        }),
        envelope(LIVE.api, "SubagentStart", at(6), { agent_id: "sub-2", agent_type: "Explore" }),
        tool(LIVE.api, 0.2, "Edit"),
        ...open(LIVE.review, 12, "このブランチの差分をレビューして"),
        tool(LIVE.review, 0.3, "shell"),
        ...open(LIVE.rates, 11, "税率テーブルの更新方針を決めて"),
        tool(LIVE.rates, 3.2, "Read"),
        ...open(LIVE.docs, 50, "手順書の図を新しい構成に差し替えて"),
        envelope(LIVE.docs, "Stop", at(31), {
          background_tasks: [
            { count: 1, type: "monitor" },
            { count: 2, type: "shell" },
          ],
          last_assistant_message: "図を差し替えました。プレビューを監視しています。",
        }),
      ],
    ],
    [
      "build-linux",
      [
        ...open(LIVE.game, 74, "水面の反射をモバイルでも60fpsで動かす"),
        tool(LIVE.game, 0.1, "mcp__browser__take_screenshot"),
        ...open(LIVE.wait, 22, "決済フローのE2Eテストを追加して、CIで動かして"),
        envelope(LIVE.wait, "PermissionRequest", at(4), { tool_name: "Bash" }),
      ],
    ],
    [
      "studio-win",
      [
        ...open(LIVE.quiet, 63, "商品画像の一括変換スクリプトを実行して結果をまとめて"),
        tool(LIVE.quiet, 14, "shell"),
        ...open(LIVE.shop, 9, "カート画面の再描画を減らして"),
        tool(LIVE.shop, 1.5, "AskUserQuestion"),
      ],
    ],
    [
      "old-laptop",
      [...open(LIVE.laptop, 130, "用語集を整理して"), tool(LIVE.laptop, 118, "shell")],
    ],
  ]);
}

const iso = (ms) => new Date(ms).toISOString();
const ADAPTER = { adapter: "goccha-places", source_id: "goccha-places" };
const lane = (id, total, jobs) => {
  const mine = jobs.filter((job) => job.lane === id);
  const running = mine.filter((job) => job.started_at !== null);
  return {
    id,
    reserved_slots: running.reduce((sum, job) => sum + job.slots, 0),
    running: running.length,
    total_slots: total,
    waiting: mine.length - running.length,
  };
};

// The queue this board was asked for: 11 of 14 long slots reserved, so a test that needs 5 waits
// although all 3 short slots are free.
const opened = Date.now();
const job = (id, kind, label, slots, enqueued, started, worktree) => ({
  enqueued_at: iso(opened - enqueued * MINUTE),
  enqueued_basis: "file_time",
  job_id: id,
  kind,
  label,
  lane: "long",
  priority: false,
  slots,
  started_at: started === null ? null : iso(opened - started * MINUTE),
  worktree,
});
const JOBS = {
  "build-linux": [],
  "desk-mac": [
    job("job-1", "build", "cargo build", 5, 13, 12, "billing-api"),
    job("job-2", "test", "Python tests", 4, 9, 7, "handbook"),
    job("job-3", "capture", "Capture", 2, 3, 3, "water-shader"),
    job("job-4", "test", "cargo test", 5, 4.2, null, "billing-api"),
    job("job-5", "check", "cargo clippy", 2, 1, null, "water-shader"),
  ],
  "old-laptop": [job("job-6", "test", "Tests", 3, 6, 5, "handbook")],
};
const SLOTS = { "build-linux": 28, "desk-mac": 14, "old-laptop": 4 };

const watched = {};
// The real watcher reports the time it covered since its last report, so the demo does too.
const postQueue = (machine, extra = {}) => {
  const from = watched[machine];
  const now = iso(Date.now());
  watched[machine] = now;
  return post(machine, "/api/ingest/queues", {
    intervals: from && from < now ? [{ from, source_id: ADAPTER.source_id, to: now }] : [],
    records: [],
    sent_at: iso(Date.now()),
    snapshots: [
      {
        ...ADAPTER,
        jobs: JOBS[machine],
        lanes: [lane("short", 3, JOBS[machine]), lane("long", SLOTS[machine], JOBS[machine])],
        observed_at: iso(Date.now()),
        status: "ok",
        truncated: false,
      },
    ],
    ...extra,
  });
};

async function queueHistory(now) {
  const records = [];
  for (let i = 0; i < 90; i += 1) {
    const long = i % 3 === 0;
    const [kind, label] = pick([
      ["test", "cargo test"],
      ["check", "cargo clippy"],
      ["build", "cargo build"],
      ["test", "Python tests"],
    ]);
    const enqueued = now - 30 * MINUTE - i * 14 * MINUTE;
    const started = enqueued + (long ? pick([0, 0, 1, 3, 9, 22]) : pick([0, 0, 0, 0.4])) * MINUTE;
    const left = i % 31 === 30;
    records.push({
      ...ADAPTER,
      ended_at: iso(started + pick([0.5, 2, 6, 11]) * MINUTE),
      enqueued_at: iso(enqueued),
      enqueued_basis: "file_time",
      job_id: `past-job-${i}`,
      kind,
      label,
      lane: long ? "long" : "short",
      outcome: left ? "left" : "started",
      priority: false,
      slots: long ? pick([4, 5]) : pick([1, 2]),
      started_at: left ? null : iso(started),
      worktree: pick(["billing-api", "handbook", "water-shader"]),
    });
  }
  // Watched for 18 of the last 24 hours, so the page has a gap to be honest about.
  const intervals = [];
  for (let at = now - 22 * HOUR; at < now - 4 * HOUR; at += 10 * MINUTE) {
    intervals.push({ from: iso(at), source_id: ADAPTER.source_id, to: iso(at + 10 * MINUTE) });
  }
  await postQueue("desk-mac", { intervals: intervals.slice(0, 100), records });
  await postQueue("desk-mac", { intervals: intervals.slice(100) });
}

const thread = (id, title, state, minutes, extra = {}) => ({
  cwd: null,
  link: `https://app.t3.codes/threads/demo/${id}`,
  model: "claude-demo",
  parent_thread_id: null,
  project_id: "project-billing",
  provider: "claudeAgent",
  repo: { ...API, branch: "main", worktree: false },
  running_since: null,
  settled: false,
  state,
  thread_id: id,
  title,
  updated_at: iso(opened - minutes * MINUTE),
  waiting_since: null,
  ...extra,
});
const postT3 = async () => {
  await post("desk-mac", "/api/ingest/t3", {
    sent_at: iso(Date.now()),
    source: {
      observed_at: iso(Date.now()),
      projects: [
        { name: "billing-api", project_id: "project-billing" },
        { name: "handbook", project_id: "project-handbook" },
      ],
      status: "ok",
    },
    threads: [
      thread("thread:demo-1", "請求額の丸め誤差を直す", "running", 0, {
        repo: API,
        running_since: iso(opened - 42 * MINUTE),
      }),
      thread("thread:demo-2", "請求書の移行スクリプトを書く", "running", 1, {
        model: "gemini-demo",
        provider: "antigravity",
        running_since: iso(opened - 6 * MINUTE),
      }),
      thread("thread:demo-3", "税率テーブルの更新方針を決める", "waiting", 3, {
        running_since: iso(opened - 11 * MINUTE),
        waiting_since: iso(opened - 3 * MINUTE),
      }),
      thread("thread:demo-4", "手順書の図の下書き", "idle", 90, {
        project_id: "project-handbook",
        repo: DOCS,
      }),
      thread("thread:demo-5", "CIの型エラーを直す", "idle", 2000, { settled: true }),
    ],
  });
  await post("studio-win", "/api/ingest/t3", {
    sent_at: iso(Date.now()),
    source: { observed_at: iso(Date.now()), projects: [], status: "unavailable" },
    threads: [],
  });
};

// Answers instructions sent from the page the way a daemon would, without any agent behind it.
const asked = new Map();
async function answerInstructions() {
  const response = await fetch(`${base}/api/heartbeat`, {
    body: JSON.stringify({
      features: FEATURES["desk-mac"],
      sender_version: "0.2.0",
      spool_depth: 0,
    }),
    headers: { authorization: `Bearer ${token("desk-mac")}`, "content-type": "application/json" },
    method: "POST",
  });
  const { commands = [] } = await response.json();
  const report = (id, result) =>
    post("desk-mac", `/api/commands/${encodeURIComponent(id)}/result`, result);
  for (const [id, body] of asked) {
    asked.delete(id);
    await report(id, { reply: `（デモの返信）「${body}」を受け取りました。`, status: "answered" });
  }
  for (const command of commands) {
    asked.set(command.message_id, command.body);
    await report(command.message_id, {
      status: "running",
      ...(command.kind === "t3_start" ? { thread_id: "thread:demo-4" } : {}),
    });
  }
}

const TOOLS = ["Bash", "Edit", "Read", "Grep", "WebFetch"];
async function tick(count) {
  const now = Date.now();
  await send("desk-mac", [
    envelope(LIVE.api, count % 2 ? "PostToolUse" : "PreToolUse", now, { tool_name: pick(TOOLS) }),
    envelope(LIVE.api, "PreToolUse", now, {
      agent_id: count % 3 ? "sub-1" : "sub-2",
      agent_type: count % 3 ? "code-reviewer" : "Explore",
      tool_name: pick(["Grep", "Read"]),
    }),
    envelope(LIVE.review, "PreToolUse", now, { tool_name: "shell" }),
  ]);
  await send("build-linux", [envelope(LIVE.game, "PreToolUse", now, { tool_name: pick(TOOLS) })]);
}

const log = openSync(join(tmp, "wrangler.log"), "a");
const built = spawnSync("node", ["scripts/build-ui.mjs"], { stdio: "inherit" });
if (built.status !== 0) process.exit(built.status ?? 1);
const tokens = Object.fromEntries(
  MACHINES.map((m) => [m, createHash("sha256").update(token(m)).digest("hex")]),
);
const wrangler = spawn(
  "npx",
  [
    ...["wrangler", "dev", "--local", "--ip", "127.0.0.1", "--port", String(port)],
    ...["--persist-to", join(tmp, "state")],
    ...["--var", "ENVIRONMENT:local", "--var", "LOCAL_DEV_AUTH_BYPASS:true"],
    ...["--var", `MACHINE_TOKENS_JSON:${JSON.stringify(tokens)}`],
  ],
  { detached: true, stdio: ["ignore", log, log] },
);
let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  try {
    process.kill(-wrangler.pid, "SIGTERM");
  } catch {
    // The Worker is already gone.
  }
  setTimeout(() => {
    rmSync(tmp, { force: true, recursive: true });
    process.exit(code);
  }, 800);
}
process.on("SIGINT", () => stop());
process.on("SIGTERM", () => stop());

async function ready() {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const ok = await fetch(`${base}/api/sessions`).then(
      (r) => r.ok,
      () => false,
    );
    if (ok) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`the local Worker did not start; see ${join(tmp, "wrangler.log")}`);
}

try {
  await ready();
  const now = Date.now();
  await Promise.all(MACHINES.map(beat));
  await Promise.all([...pastRuns(now)].map(([machine, events]) => send(machine, events)));
  await Promise.all([...liveOpening(now)].map(([machine, events]) => send(machine, events)));
  await queueHistory(now);
  await Promise.all([postQueue("build-linux"), postQueue("old-laptop"), postT3()]);
  const checks = { failed: 1, passed: 6, pending: 0 };
  await post("desk-mac", "/api/ingest/pulls", {
    pulls: [
      {
        branch: API.branch,
        checked_at: new Date().toISOString(),
        checks,
        is_draft: false,
        issues: [31],
        machine_id: "desk-mac",
        number: 48,
        repo: API.slug,
        review: "review_required",
        state: "open",
        title: "Fix invoice rounding",
      },
    ],
  });
  process.stdout.write(
    `\nデモボード: ${base}\n終了は Ctrl+C（old-laptop は約2分後に途絶になります）\n`,
  );
  const report = (error) => process.stdout.write(`${error.message}\n`);
  let count = 0;
  let busy = false;
  setInterval(() => {
    if (busy) return;
    busy = true;
    count += 1;
    tick(count)
      .catch(report)
      .finally(() => {
        busy = false;
      });
  }, 3_000);
  setInterval(() => {
    for (const machine of ["build-linux", "studio-win"]) beat(machine).catch(report);
    for (const machine of ["build-linux", "desk-mac"]) postQueue(machine).catch(report);
    postT3().catch(report);
  }, 30_000);
  setInterval(() => void answerInstructions().catch(report), 5_000);
} catch (error) {
  process.stdout.write(`${error.message}\n`);
  stop(1);
}
