import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const root = process.cwd();
const tmp = mkdtempSync(join(tmpdir(), "agent-board-e2e-"));
const home = join(tmp, "agent-home");
const stateDir = join(tmp, "wrangler-state");
const machineToken = "local-machine-token";
const mcpToken = "local-mcp-token";
const museToken = "local-muse-token";
const binDir = join(tmp, "bin");
let wrangler = null;

function fakeCli(name, source) {
  mkdirSync(binDir, { recursive: true });
  const path = join(binDir, name);
  writeFileSync(path, `#!/usr/bin/env node\n${source}\n`);
  chmodSync(path, 0o755);
  return path;
}

const fakeClaude = fakeCli("fake-claude", 'process.stdout.write("進捗は良好です。\\n");');
const fakeCodex = fakeCli(
  "fake-codex",
  'process.stderr.write("thread-store conflict: session already has an active writer\\n");\nprocess.exitCode = 1;',
);

// Stands in for T3 Code. It logs every call and answers with one project and one finished thread.
const t3Log = join(tmp, "t3-calls.jsonl");
const fakeT3 = fakeCli(
  "fake-t3",
  `const { appendFileSync, readFileSync } = require("node:fs");
const args = process.argv.slice(2);
const stdin = args.at(-1) === "-" ? readFileSync(0, "utf8") : null;
appendFileSync(${JSON.stringify(t3Log)}, JSON.stringify({ args, stdin }) + "\\n");
const thread = {
  activeRunId: null, latestRunId: "run-1", model: "demo-model", pendingRequestCount: 0,
  projectId: "project-1", providerInstanceId: "demo", settled: false, status: "completed",
  threadId: "thread-1", title: "T3 demo thread", updatedAt: new Date().toISOString(),
};
const reply = { list: [thread], start: { runId: "run-1", threadId: "thread-1" } }[args[1]] ?? {
  error: null, messages: [{ role: "assistant", runId: "run-1", text: "目次を直しました。" }], thread,
};
process.stdout.write(JSON.stringify(reply));`,
);

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

// esbuild writes non-ASCII as \uXXXX escapes, so decode before searching the bundle.
function decodeEscapes(text) {
  return text.replace(/\\u\{([0-9a-fA-F]+)\}|\\u([0-9a-fA-F]{4})/g, (_, wide, narrow) =>
    String.fromCodePoint(Number.parseInt(wide ?? narrow, 16)),
  );
}

function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = address.port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function run(command, args, options = {}) {
  const outcome = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ...options.env },
    input: options.input,
  });
  if (outcome.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed\n${outcome.stdout}\n${outcome.stderr}`);
  }
  return outcome;
}

async function waitForWorker(base) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/api/sessions`);
      if (response.ok) return;
    } catch {
      // The dev server is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("wrangler dev did not become ready");
}

async function startWorker(port) {
  const base = `http://127.0.0.1:${port}`;
  const logFd = openSync(join(tmp, "wrangler.log"), "a");
  wrangler = spawn(
    "npx",
    [
      "wrangler",
      "dev",
      "--local",
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--persist-to",
      stateDir,
      "--var",
      "ENVIRONMENT:local",
      "--var",
      "LOCAL_DEV_AUTH_BYPASS:true",
    ],
    { cwd: root, env: process.env, stdio: ["ignore", logFd, logFd] },
  );
  await waitForWorker(base);
  return base;
}

async function stopWorker() {
  if (!wrangler) return;
  const child = wrangler;
  wrangler = null;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    new Promise((resolve) => setTimeout(resolve, 5000)),
  ]);
  if (child.exitCode === null) child.kill("SIGKILL");
}

function hook(payload) {
  run("node", ["dist/src/sender/hook.js"], {
    env: { AGENT_BOARD_HOME: home },
    input: JSON.stringify(payload),
  });
}

function daemon(extraEnv = {}) {
  run("node", ["dist/src/sender/daemon.js", "--once"], {
    env: {
      AGENT_BOARD_CLAUDE_BIN: fakeClaude,
      AGENT_BOARD_CODEX_BIN: fakeCodex,
      AGENT_BOARD_HOME: home,
      AGENT_BOARD_RETRY_BASE_MS: "25",
      AGENT_BOARD_RETRY_MAX_ATTEMPTS: "2",
      AGENT_BOARD_RETRY_MAX_MS: "50",
      ...extraEnv,
    },
  });
}

// The long-running daemon reads queues and T3 Code; --once does not. Stops it once `done` holds.
async function daemonUntil(done, message) {
  const child = spawn("node", ["dist/src/sender/daemon.js"], {
    cwd: root,
    env: { ...process.env, AGENT_BOARD_HOME: home },
    stdio: "ignore",
  });
  try {
    const deadline = Date.now() + 15_000;
    while (!(await done())) {
      assert(Date.now() < deadline, message);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } finally {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGTERM");
    await exited;
  }
}

async function getJson(base, path) {
  const response = await fetch(`${base}${path}`);
  assert(response.ok, `get ${path} returned ${response.status}`);
  return response.json();
}

// A synthetic queue: 11 of 14 long slots reserved, and a test that needs 5 has to wait.
function enableQueueAndT3(endpoint) {
  const queueDir = join(tmp, "queue");
  const coresFile = join(tmp, "queue-cores");
  for (const lane of ["long", "short"]) mkdirSync(join(queueDir, lane), { recursive: true });
  writeFileSync(coresFile, "17");
  const secret = `--${"tok"}en=not-for-the-board`;
  const tickets = [
    { cores: 5, started: Date.now() / 1000, what: `cargo build ${secret}`, who: "demo-a" },
    { cores: 6, started: Date.now() / 1000, what: "capture /example/private", who: "demo-b" },
    { cores: 5, started: null, what: "cargo test", who: "demo-a" },
  ];
  tickets.forEach((ticket, index) => {
    writeFileSync(join(queueDir, "long", `00000000${index + 1}`), JSON.stringify(ticket));
  });
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      endpoint,
      machine_id: "machine-a",
      queues: [{ adapter: "goccha-places", cores_file: coresFile, queue_dir: queueDir }],
      t3_bin: fakeT3,
      t3_enabled: true,
      t3_projects: ["/example/demo-repo"],
    }),
  );
}

async function checkQueueAndT3(base) {
  enableQueueAndT3(base);
  await daemonUntil(async () => {
    const [{ queues }, t3] = await Promise.all([
      getJson(base, "/api/queues"),
      getJson(base, "/api/t3"),
    ]);
    return queues.length === 1 && t3.threads.length === 1;
  }, "the daemon should report the queue and the T3 thread");
  const { queues } = await getJson(base, "/api/queues");
  const long = queues[0].lanes.find((lane) => lane.id === "long");
  assert(
    long.reserved_slots === 11 && long.total_slots === 14 && long.waiting === 1,
    `unexpected long lane ${JSON.stringify(long)}`,
  );
  const text = JSON.stringify(queues);
  assert(!/not-for-the-board|private/.test(text), "a command line must not reach the board");

  const instruction = "目次を直して $(exit 1)";
  const chromium = findChromium();
  if (chromium) {
    const page = await openBrowser(chromium);
    try {
      await page.send("Page.navigate", { url: `${base}/` });
      await page.until(`document.querySelector("#nav-jobs") !== null`, "the board should load");
      await page.evaluate(`document.querySelector("#nav-jobs").click()`);
      await page.until(
        `document.querySelector("#main").textContent.includes("5枠必要、空き 3枠（短時間の空き 3枠は対象外）")`,
        "the jobs page should explain why the test waits",
      );
      await page.evaluate(`document.querySelector("#nav-t3").click()`);
      await page.until(
        `document.querySelector("#main").textContent.includes("T3 demo thread")`,
        "the T3 page should list the thread",
      );
      await page.evaluate(`(() => {
        const form = document.querySelector("#main form.composer");
        form.querySelector("textarea").value = ${JSON.stringify(instruction)};
        form.requestSubmit();
      })()`);
      await page.until(
        `document.querySelector("#main .msg .chip")?.textContent === "送信待ち"`,
        "a new instruction should show as waiting to be sent",
      );
    } finally {
      page.close();
    }
  } else {
    const body = { body: instruction, machine_id: "machine-a", project_id: "project-1" };
    const started = await post(base, "/api/t3/start", body);
    assert(started.status === 201, `t3 start returned ${started.status}`);
  }

  const threadPath = "/api/t3/messages?machine=machine-a&thread=thread-1";
  await daemonUntil(
    async () => (await thread(base, threadPath)).some((message) => message.author === "agent"),
    "the reply of the T3 thread should come back",
  );
  const talk = await thread(base, threadPath);
  assert(
    talk[0].status === "answered" && talk[1].body === "目次を直しました。",
    "T3 reply mismatch",
  );
  const starts = readFileSync(t3Log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((call) => call.args[1] === "start");
  assert(starts.length === 1, `the instruction should start one thread, got ${starts.length}`);
  assert(starts[0].stdin === instruction, "the instruction should arrive unchanged on stdin");
}

async function getSession(base, id) {
  const response = await fetch(`${base}/api/sessions/${id}`);
  assert(response.ok, `get session ${id} returned ${response.status}`);
  const data = await response.json();
  return data.session;
}

async function mcp(base, method, params = {}) {
  const response = await fetch(`${base}/mcp`, {
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
    headers: { authorization: `Bearer ${mcpToken}`, "content-type": "application/json" },
    method: "POST",
  });
  assert(response.ok, `mcp ${method} returned ${response.status}`);
  return response.json();
}

async function post(base, path, body, token) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  return fetch(`${base}${path}`, { body: JSON.stringify(body), headers, method: "POST" });
}

async function thread(base, path) {
  const response = await fetch(`${base}${path}`);
  assert(response.ok, `get ${path} returned ${response.status}`);
  return (await response.json()).messages;
}

async function sendToSession(base, sessionId, body) {
  const response = await post(base, `/api/sessions/${sessionId}/messages`, { body });
  assert(response.status === 201, `post message to ${sessionId} returned ${response.status}`);
  const { message } = await response.json();
  assert(message.status === "queued", `new message should be queued, got ${message.status}`);
  return message;
}

async function sessionMessage(base, sessionId, messageId) {
  const list = await thread(base, `/api/sessions/${sessionId}/messages`);
  const found = list.find((message) => message.message_id === messageId);
  assert(found, `message ${messageId} missing from ${sessionId}`);
  const reply = list.find((message) => message.reply_to === messageId);
  return { message: found, reply };
}

// The mobile check drives a Chromium the machine already has, over the DevTools protocol, so the
// repo takes no browser dependency. Without one the stage is skipped and says so.
function findChromium() {
  if (process.env.AGENT_BOARD_CHROMIUM) return process.env.AGENT_BOARD_CHROMIUM;
  const caches = [
    join(homedir(), ".cache", "ms-playwright"),
    join(homedir(), "Library", "Caches", "ms-playwright"),
  ];
  const names = new Set(["chrome", "chrome-headless-shell"]);
  for (const cache of caches.filter((dir) => existsSync(dir))) {
    const builds = readdirSync(cache).filter((dir) => /^chromium(_headless_shell)?-/.test(dir));
    for (const build of builds.sort().reverse()) {
      for (const platform of readdirSync(join(cache, build))) {
        if (!platform.startsWith("chrome-")) continue;
        const found = readdirSync(join(cache, build, platform)).find((file) => names.has(file));
        if (found) return join(cache, build, platform, found);
      }
    }
  }
  return null;
}

async function openBrowser(bin) {
  const profile = mkdtempSync(join(tmp, "chromium-"));
  const proc = spawn(
    bin,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--no-first-run",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  const portFile = join(profile, "DevToolsActivePort");
  const deadline = Date.now() + 15_000;
  while (!existsSync(portFile)) {
    assert(Date.now() < deadline, "Chromium did not open its DevTools port");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const port = readFileSync(portFile, "utf8").split("\n")[0];
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const ws = new WebSocket(targets.find((target) => target.type === "page").webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  let next = 0;
  const pending = new Map();
  ws.addEventListener("message", (event) => {
    const reply = JSON.parse(String(event.data));
    const waiter = pending.get(reply.id);
    if (!waiter) return;
    pending.delete(reply.id);
    if (reply.error) waiter.reject(new Error(reply.error.message));
    else waiter.resolve(reply.result);
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      next += 1;
      pending.set(next, { reject, resolve });
      ws.send(JSON.stringify({ id: next, method, params }));
    });
  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", {
      awaitPromise: true,
      expression,
      returnByValue: true,
    });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
    return result.result.value;
  };
  const until = async (expression, message) => {
    const deadline = Date.now() + 10_000;
    while (!(await evaluate(expression))) {
      assert(Date.now() < deadline, message);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  const close = () => {
    ws.close();
    proc.kill("SIGKILL");
  };
  return { close, evaluate, send, until };
}

// `change` makes the board move while the page is open.
async function checkDesktopBoard(page, base, change) {
  await page.send("Emulation.setDeviceMetricsOverride", {
    deviceScaleFactor: 1,
    height: 900,
    mobile: false,
    width: 1280,
  });
  await page.send("Page.navigate", { url: `${base}/` });
  await page.until(
    "document.querySelector('.hero') !== null && document.querySelector('.ag.is-att') !== null",
    "1280px: the overview should show the waiting agent",
  );
  assert(
    await page.evaluate(`document.querySelector(".hero-v").textContent === "0"
      && document.querySelector(".hero-c .is-att dd").textContent === "1"
      && document.querySelector(".ag.is-att").textContent.includes("待ち時間")
      && document.querySelector(".ag.is-att").textContent.includes("最後の動き")`),
    "1280px: a waiting agent counts as waiting, not as working, and shows both times",
  );
  await page.evaluate(
    `window.kept = document.querySelector("#main .ag.is-att"); window.kept.focus()`,
  );
  await change();
  await page.until(
    `document.querySelector(".hero-v").textContent === "1"`,
    "1280px: a new working agent should raise the count without a reload",
  );
  assert(
    await page.evaluate("document.activeElement === window.kept && window.kept.isConnected"),
    "1280px: a live update should keep the focused row",
  );
  await page.evaluate(`document.querySelector("#nav-history").click()`);
  await page.until(
    `document.querySelector("#main .tl .tb.is-open") !== null`,
    "1280px: the history should draw the open run",
  );
}

async function checkHistory(base) {
  const response = await fetch(`${base}/api/runs?session_id=claude-demo-1`);
  assert(response.ok, `get runs returned ${response.status}`);
  const { runs } = await response.json();
  assert(runs.length === 1, `one turn should leave one run, got ${runs.length}`);
  assert(runs[0].outcome === "completed", `the run should be completed, got ${runs[0].outcome}`);
  assert(runs[0].start_basis === "prompt", "the run start should come from the prompt");
  assert(runs[0].waits.length === 1 && runs[0].waits[0].until, "the wait should be closed");
}

async function checkMobileBoard(page, base) {
  await page.send("Emulation.setDeviceMetricsOverride", {
    deviceScaleFactor: 2,
    height: 844,
    mobile: true,
    width: 390,
  });
  await page.send("Page.navigate", { url: `${base}/` });
  await page.until(
    "document.querySelector('.wait .row') !== null",
    "390px: the waiting session should appear in the list",
  );
  assert(
    await page.evaluate(`document.body.dataset.pane === "list"
        && getComputedStyle(document.querySelector(".main")).display === "none"
        && document.querySelector("#wait-h").textContent.includes("対応待ち")
        && document.querySelector("#wait-h").getBoundingClientRect().top
          < document.querySelector("#nav-over").getBoundingClientRect().top
        && document.querySelector(".wait .row").textContent.includes("承認待ち")`),
    "390px: the list is the home screen with 対応待ち first",
  );
  const noSideways = `[document.documentElement, document.querySelector(".side"), document.querySelector(".main")]
      .every((el) => el.scrollWidth <= el.clientWidth)`;
  assert(await page.evaluate(noSideways), "390px: the list should not scroll sideways");
  await page.evaluate(`document.querySelector(".wait .row").click()`);
  await page.until(
    `document.body.dataset.pane === "main" && document.querySelector(".d-title") !== null`,
    "390px: tapping a session should open its detail",
  );
  assert(
    await page.evaluate(`getComputedStyle(document.querySelector(".side")).display === "none"
        && document.querySelector(".back").getBoundingClientRect().height >= 44`),
    "390px: the detail should fill the screen and offer a 44px back control",
  );
  assert(await page.evaluate(noSideways), "390px: the detail should not scroll sideways");
  await page.evaluate(`document.querySelector(".back").click()`);
  await page.until(
    `document.body.dataset.pane === "list" && document.querySelector(".wait .row").offsetParent !== null`,
    "390px: the back control should return to the list",
  );
  await page.evaluate(`document.querySelector(".wait .row").click()`);
  await page.until(`document.body.dataset.pane === "main"`, "390px: reopening should work");
  await page.evaluate("setTimeout(() => history.back(), 0)");
  await page.until(
    `document.body.dataset.pane === "list"`,
    "390px: the browser back should return to the list",
  );
}

const stage = (name) => process.stdout.write(`stage ${name}\n`);
const port = await freePort();
let base = "";
const messages = [];
let socket;

try {
  stage("build");
  run("npm", ["run", "build"]);
  const devVarsPath = join(root, ".dev.vars");
  assert(!existsSync(devVarsPath), ".dev.vars already exists; refusing to overwrite it");
  writeFileSync(
    devVarsPath,
    [
      `MACHINE_TOKENS_JSON=${JSON.stringify({ "machine-a": hash(machineToken) })}`,
      `MCP_TOKEN_SHA256=${hash(mcpToken)}`,
      `MUSE_TOKEN_SHA256=${hash(museToken)}`,
      "",
    ].join("\n"),
  );
  try {
    stage("start-worker");
    base = await startWorker(port);
    run("mkdir", ["-p", home]);
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({ endpoint: base, machine_id: "machine-a" }),
    );
    writeFileSync(join(home, "token"), machineToken);

    stage("worker-ready");
    const page = await fetch(`${base}/`);
    assert(page.ok, "board page should load");
    const pageText = await page.text();
    assert(pageText.includes("Agent Board"), "board page should contain the title");
    for (const marker of ["対応待ち", "プロジェクト", "T3 Code", 'id="theme"']) {
      assert(pageText.includes(marker), `board page should contain the v2 shell marker ${marker}`);
    }
    const appJs = await fetch(`${base}/app.js`);
    assert(appJs.ok, "board script should load");
    const appText = decodeEscapes(await appJs.text());
    for (const marker of ["承認待ち", "Solarized"]) {
      assert(appText.includes(marker), `board script should contain ${marker}`);
    }
    const demoResponse = await fetch(`${base}/api/sessions?demo=1`);
    const demoData = await demoResponse.json();
    assert(demoData.sessions.length >= 2, "demo mode should return synthetic sessions");
    socket = new WebSocket(`ws://127.0.0.1:${port}/api/stream`);
    socket.addEventListener("message", (event) => messages.push(JSON.parse(String(event.data))));
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", reject, { once: true });
    });

    const fixture = JSON.parse(readFileSync("tests/fixtures/claude-session.json", "utf8"));
    const byName = (name) => fixture.filter((event) => event.hook_event_name === name);

    stage("drive-session-start");
    for (const event of [
      ...byName("SessionStart"),
      ...byName("UserPromptSubmit"),
      ...byName("SubagentStart"),
    ])
      hook(event);
    daemon();
    let session = await getSession(base, "claude-demo-1");
    assert(session.lifecycle === "active", "session should be active");
    assert(session.activity === "running", "session should be running after prompt");
    assert(session.title.includes("Fix the demo parser"), "title should come from first prompt");
    assert(session.subagent_count === 1, "subagent should roll up on the parent");
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert(
      messages.some(
        (message) =>
          message.type === "machine" &&
          message.machine?.machine_id === "machine-a" &&
          message.online === true,
      ),
      "websocket should carry the machine-a online notice (online: true) after the first heartbeat",
    );

    stage("drive-permission");
    for (const event of [
      ...byName("SubagentStop"),
      ...byName("PermissionRequest"),
      ...byName("Notification"),
    ])
      hook(event);
    daemon();
    session = await getSession(base, "claude-demo-1");
    assert(session.attention === "needs_approval", "permission should set needs_approval");
    assert(session.subagent_count === 0, "subagent stop should clear the running count");
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert(
      messages.some(
        (message) => message.type === "session" && message.session?.attention === "needs_approval",
      ),
      "websocket should carry the permission row",
    );

    const chromium = findChromium();
    if (chromium) {
      const browser = await openBrowser(chromium);
      try {
        stage("mobile-board");
        await checkMobileBoard(browser, base);
        stage("desktop-board");
        await checkDesktopBoard(browser, base, async () => {
          hook({
            hook_event_name: "UserPromptSubmit",
            prompt: "Second task",
            session_id: "live-1",
          });
          daemon();
        });
      } finally {
        browser.close();
      }
    } else {
      process.stdout.write("browser stages skipped: no Chromium (set AGENT_BOARD_CHROMIUM)\n");
    }

    stage("drive-stop");
    for (const event of byName("PostToolUse")) hook(event);
    for (const event of byName("Stop")) hook(event);
    daemon();
    session = await getSession(base, "claude-demo-1");
    assert(session.activity === "idle", "stop should set idle");
    assert(session.attention === "none", "stop should clear attention");

    stage("drive-session-end");
    for (const event of byName("SessionEnd")) hook(event);
    daemon();
    session = await getSession(base, "claude-demo-1");
    assert(session.lifecycle === "ended", "session end should set ended");

    stage("history");
    await checkHistory(base);

    stage("mcp");
    const init = await mcp(base, "initialize", { protocolVersion: "2025-03-26" });
    assert(init.result?.serverInfo?.name === "agent-board", "MCP initialize failed");
    const got = await mcp(base, "tools/call", {
      arguments: { session_id: "claude-demo-1" },
      name: "get_session",
    });
    assert(
      got.result?.structuredContent?.session?.lifecycle === "ended",
      "MCP get_session mismatch",
    );
    const listed = await mcp(base, "tools/call", {
      arguments: { limit: 10 },
      name: "list_sessions",
    });
    assert(listed.result?.structuredContent?.sessions?.length >= 1, "MCP list_sessions empty");

    stage("dialogue");
    const asked = await sendToSession(base, "claude-demo-1", "進捗を一文で教えて");
    daemon();
    let outcome = await sessionMessage(base, "claude-demo-1", asked.message_id);
    assert(
      outcome.message.status === "answered",
      `expected answered, got ${outcome.message.status}`,
    );
    assert(
      outcome.reply?.author === "agent" && outcome.reply.body.includes("進捗は良好です"),
      "the agent reply should carry the fake CLI output",
    );
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert(
      messages.some(
        (message) => message.type === "thread" && message.thread_id === "claude-demo-1",
      ),
      "websocket should announce the thread change",
    );

    hook({ cwd: "/example/demo-repo", hook_event_name: "SessionStart", session_id: "busy-1" });
    hook({ hook_event_name: "UserPromptSubmit", prompt: "Long task", session_id: "busy-1" });
    daemon();
    const busy = await sendToSession(base, "busy-1", "終わったら教えて");
    daemon();
    outcome = await sessionMessage(base, "busy-1", busy.message_id);
    assert(
      outcome.message.status === "held_busy",
      `expected held_busy, got ${outcome.message.status}`,
    );
    hook({ hook_event_name: "Stop", session_id: "busy-1" });
    daemon();
    outcome = await sessionMessage(base, "busy-1", busy.message_id);
    assert(outcome.message.status === "answered", "held message should run after Stop");
    assert(outcome.reply?.body.includes("進捗は良好です"), "held message reply missing");

    for (const name of ["SessionStart", "SessionEnd"]) {
      hook({
        cli: "codex",
        cwd: "/example/demo-repo",
        hook_event_name: name,
        session_id: "codex-lock-1",
      });
    }
    daemon();
    assert(
      (await getSession(base, "codex-lock-1")).cli === "codex",
      "lock session should be codex",
    );
    const locked = await sendToSession(base, "codex-lock-1", "状況は？");
    daemon();
    outcome = await sessionMessage(base, "codex-lock-1", locked.message_id);
    assert(
      outcome.message.status === "held_busy",
      `expected held_busy, got ${outcome.message.status}`,
    );
    assert(outcome.message.reason?.includes("active writer"), "reason should name the writer lock");

    const museResponse = await post(base, "/api/muse/messages", { body: "テスト相談" });
    assert(museResponse.status === 201, `muse post returned ${museResponse.status}`);
    const museAsk = (await museResponse.json()).message;
    const anonymous = await fetch(`${base}/api/muse/inbox`);
    assert(anonymous.status === 401, `inbox without a token returned ${anonymous.status}`);
    const inboxResponse = await fetch(`${base}/api/muse/inbox`, {
      headers: { authorization: `Bearer ${museToken}` },
    });
    assert(inboxResponse.ok, `inbox returned ${inboxResponse.status}`);
    const inbox = (await inboxResponse.json()).messages;
    assert(
      inbox.some((message) => message.message_id === museAsk.message_id),
      "inbox should list the Muse message",
    );
    const replied = await post(
      base,
      "/api/muse/reply",
      { body: "回答テスト", message_id: museAsk.message_id },
      museToken,
    );
    assert(replied.ok, `muse reply returned ${replied.status}`);
    const museMessages = await thread(base, "/api/muse/messages");
    assert(
      museMessages.find((message) => message.message_id === museAsk.message_id)?.status ===
        "answered",
      "the Muse question should be answered",
    );
    assert(
      museMessages.some(
        (message) => message.author === "muse" && message.reply_to === museAsk.message_id,
      ),
      "the Muse reply should be in the thread",
    );

    stage("queue-and-t3");
    await checkQueueAndT3(base);

    stage("outage-stop-worker");
    await stopWorker();
    const outagePayloads = [
      { cwd: "/example/demo-repo", hook_event_name: "SessionStart", session_id: "codex-outage-1" },
      {
        hook_event_name: "UserPromptSubmit",
        prompt: "Recover after the outage",
        session_id: "codex-outage-1",
      },
    ];
    for (const event of outagePayloads) hook(event);
    daemon();
    stage("outage-restart-worker");
    base = await startWorker(port);
    daemon();
    const recovered = await getSession(base, "codex-outage-1");
    assert(recovered.activity === "running", "spool replay should converge after restart");
    const eventsResponse = await fetch(`${base}/api/sessions/codex-outage-1/events`);
    const eventsData = await eventsResponse.json();
    assert(
      eventsData.events.length === 2,
      `replay should not duplicate events, got ${eventsData.events.length}`,
    );

    const metricsResponse = await fetch(`${base}/api/metrics`);
    const metrics = (await metricsResponse.json()).metrics;
    process.stdout.write("e2e local passed\n");
    process.stdout.write(`metrics ${JSON.stringify(metrics)}\n`);
    process.stdout.write(`websocket messages ${messages.length}\n`);
  } finally {
    rmSync(join(root, ".dev.vars"), { force: true });
  }
} finally {
  socket?.close();
  await stopWorker();
  rmSync(tmp, { force: true, recursive: true });
}
