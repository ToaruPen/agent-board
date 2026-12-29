import type {
  MachineRow,
  PullRequestRow,
  RunRow,
  SessionRow,
  StoredEvent,
} from "../shared/envelope.js";
import { PERF } from "../shared/perf.js";
import type { QueueJobRow, QueueSourceRow, QueueStats } from "../shared/queue.js";
import type { BoardSummary } from "../shared/status.js";
import type { T3SourceRow, T3ThreadRow } from "../shared/t3.js";
import { EVENTS_SHOWN, renderDetailBottom, renderDetailTop, sendsToThread } from "./detail.js";
import { type ThreadSpec, loadThread, sessionThread, threadView } from "./dialogue.js";
import { byId, fill, h, setText } from "./dom.js";
import { type HistoryState, LIST_STEP, renderHistory } from "./history.js";
import { type JobsState, renderJobs } from "./jobs.js";
import { ATT } from "./labels.js";
import {
  events,
  type SeenQueue,
  type SeenT3,
  type Selection,
  boardSummary,
  currentMachines,
  eventsFailed,
  forgetProjects,
  knownSources,
  link,
  machines,
  nav,
  putObserved,
  putPulls,
  putQueues,
  putRuns,
  putT3,
  replaceSources,
  selectedId,
  serverOnline,
  sessions,
  showThreadWaits,
  t3Threads,
  titleOf,
  toggleLocal,
} from "./model.js";
import { type Grouping, renderOverview } from "./overview.js";
import {
  chev,
  endedOpen,
  expanded,
  paintSidebar,
  placeNew,
  projEls,
  projOf,
  projectFor,
  resort,
  sidebar,
  tickMarker,
  waitEls,
  waitingIds,
} from "./sidebar.js";
import {
  T3_START_ID,
  canStart,
  renderT3Bottom,
  renderT3Top,
  renderThreadTop,
  startSpec,
  t3ThreadSpec,
  takesInstruction,
} from "./t3.js";
import { startTheme } from "./theme.js";
import { nowMs, syncClock, tickAges } from "./time.js";

interface T3Reply {
  sources: T3SourceRow[];
  threads: T3ThreadRow[];
}

type StreamMessage =
  | {
      machines: MachineRow[];
      pulls?: PullRequestRow[];
      queues?: QueueSourceRow[];
      sequence: number;
      server_time?: string;
      sessions: SessionRow[];
      t3?: T3Reply;
      type: "snapshot";
    }
  | { runs?: RunRow[]; sequence: number; session: SessionRow; type: "session" }
  | { thread_id: string; type: "thread" }
  | { pulls: PullRequestRow[]; type: "pulls" }
  | { queues: QueueSourceRow[]; type: "queues" }
  | (T3Reply & { type: "t3" })
  // Reports that found nothing new since the last one.
  | { queues?: SeenQueue[]; t3?: SeenT3[]; type: "observed" }
  | { machine: MachineRow; online?: unknown; type: "machine" };

// Fallback only, for a machine notice from an older Worker without the online flag. Online
// notices carry a heartbeat at most one write throttle old, offline notices one at least
// machineStaleMs old; classify at the midpoint.
const LEGACY_NOTICE_ONLINE_MS = (PERF.heartbeatWriteThrottleMs + PERF.machineStaleMs) / 2;
const RUNS_LIMIT = 500;
const PAINT_MS = 50;
const GROUP_KEY = "agent-board.grouping";

const mainEl = byId<HTMLElement>("main");
const mainIn = byId<HTMLElement>("main-in");
const announcer = byId<HTMLElement>("announce");
const sideEl = document.querySelector<HTMLElement>(".side");
const paneTop = h("div");
const paneBottom = h("div");

const past: HistoryState = {
  failed: false,
  hours: 24,
  loading: false,
  machine: "",
  project: "",
  shown: LIST_STEP,
  truncated: false,
};
let grouping: Grouping = "project";
const jobs: JobsState = { failed: false, hours: 24, recent: [], stats: null };
let staleOpen = false;
let settledOpen = false;
let lastSequence = 0;
let mainMode = "";
let eventsToken = 0;
let historyToken = 0;
let jobsToken = 0;

try {
  if (localStorage.getItem(GROUP_KEY) === "machine") grouping = "machine";
} catch {
  grouping = "project";
}
function saveGrouping(value: Grouping): void {
  try {
    localStorage.setItem(GROUP_KEY, value);
  } catch {
    // The choice still holds until the page is reloaded.
    return;
  }
}

// One back control, always the first child of the main pane so it can stay pinned while the
// detail scrolls on a narrow screen.
const backBar = h("button", { class: "back", "data-back": "1", type: "button" });
backBar.append(chev(), "一覧");

function putSession(s: SessionRow): void {
  if (!sessions.has(s.session_id) || s.repo) forgetProjects();
  sessions.set(s.session_id, s);
  if (sidebar.sorted && !projOf.has(s.session_id)) placeNew(s);
}

// ---------- painting ----------

// The dialogue node sits between the regions above and below it and is never detached while
// its session stays selected, so typing and IME composition survive live updates.
function renderMain(sum: BoardSummary, waiting: SessionRow[], now: number, force: boolean): void {
  const wanted = nav.selection;
  const s = wanted.kind === "session" ? sessions.get(wanted.id) : undefined;
  if (wanted.kind === "session" && !s) nav.selection = { kind: "overview" };
  const t3 = wanted.kind === "t3-thread" ? t3Threads.get(wanted.key) : undefined;
  if (wanted.kind === "t3-thread" && !t3) nav.selection = { kind: "t3" };
  const kind = nav.selection.kind;
  const mode = "key" in nav.selection ? nav.selection.key : s ? `session:${s.session_id}` : kind;
  let composer: ThreadSpec | null = null;
  let below = false;
  const modeChanged = mode !== mainMode;
  if (s) {
    fill(paneTop, renderDetailTop(s, now));
    fill(paneBottom, renderDetailBottom(s, now));
    composer = sessionThread(s.session_id);
    threadView(composer).root.hidden = sendsToThread(s);
    below = true;
  } else if (t3) {
    fill(paneTop, renderThreadTop(t3, now));
    composer = t3ThreadSpec(t3);
    const { form, messages, root } = threadView(composer);
    form.hidden = !takesInstruction(t3, now);
    root.hidden = form.hidden && !messages?.length;
  } else if (kind === "t3") {
    fill(paneTop, renderT3Top(now));
    fill(paneBottom, renderT3Bottom(now, settledOpen));
    threadView(startSpec).root.hidden = !canStart(now);
    composer = startSpec;
    below = true;
  } else if (kind === "history") fill(paneTop, renderHistory(past, now));
  else if (kind === "jobs") fill(paneTop, renderJobs(jobs, now));
  else fill(paneTop, renderOverview(sum, waiting, now, grouping, staleOpen));
  if (modeChanged) {
    mainIn.replaceChildren(
      backBar,
      paneTop,
      ...(composer ? [threadView(composer).root] : []),
      ...(below ? [paneBottom] : []),
    );
    mainIn.dataset.mode = kind;
    tip.hidden = true;
  }
  mainMode = mode;
  if (force || modeChanged) mainEl.scrollTop = 0;
}

function paintAll(force = false): void {
  const now = nowMs();
  showThreadWaits(now);
  const sum = boardSummary(now);
  const waiting = paintSidebar(sum, now);
  renderMain(sum, waiting, now, force);
  tickAges();
}

// Live messages can arrive in bursts; one paint covers all that landed in the same moment. A
// timer, not an animation frame, because the title and favicon must follow in a hidden tab.
let painting = false;
function paintSoon(): void {
  if (painting) return;
  painting = true;
  setTimeout(() => {
    painting = false;
    paintAll();
  }, PAINT_MS);
}

// ---------- reads ----------

async function getJson<T>(path: string): Promise<T | null> {
  try {
    const response = await fetch(path);
    return response.ok ? ((await response.json()) as T) : null;
  } catch {
    return null;
  }
}

async function loadEvents(id: string): Promise<void> {
  eventsToken += 1;
  const token = eventsToken;
  const data = await getJson<{ events: StoredEvent[] }>(
    `/api/sessions/${encodeURIComponent(id)}/events?limit=${EVENTS_SHOWN}`,
  );
  if (token !== eventsToken) return;
  if (data) {
    events.set(id, data.events);
    eventsFailed.delete(id);
  } else {
    if (!events.has(id)) events.set(id, []);
    eventsFailed.add(id);
  }
  if (selectedId() === id) paintSoon();
}

interface RunsReply {
  runs: RunRow[];
  truncated: boolean;
}

async function loadSessionRuns(id: string): Promise<void> {
  const data = await getJson<RunsReply>(`/api/runs?limit=20&session_id=${encodeURIComponent(id)}`);
  if (!data) return;
  putRuns(data.runs);
  paintSoon();
}

async function loadHistory(): Promise<void> {
  historyToken += 1;
  const token = historyToken;
  past.loading = true;
  const since = new Date(nowMs() - past.hours * 3_600_000).toISOString();
  const data = await getJson<RunsReply>(
    `/api/runs?limit=${RUNS_LIMIT}&since=${encodeURIComponent(since)}`,
  );
  if (token !== historyToken) return;
  past.loading = false;
  past.failed = !data;
  past.truncated = data?.truncated ?? false;
  if (data) putRuns(data.runs);
  forgetProjects();
  paintSoon();
}

// The period of the statistics moves on even when no machine reports.
const JOBS_REFRESH_MS = 60_000;
let jobsLoadedAt = 0;

async function loadJobs(): Promise<void> {
  jobsToken += 1;
  jobsLoadedAt = Date.now();
  const token = jobsToken;
  const [stats, recent] = await Promise.all([
    getJson<QueueStats>(`/api/queue-stats?hours=${jobs.hours}`),
    getJson<{ jobs: QueueJobRow[] }>("/api/queue-jobs?limit=20"),
  ]);
  if (token !== jobsToken) return;
  jobs.failed = !stats;
  jobs.stats = stats;
  jobs.recent = recent?.jobs ?? [];
  paintSoon();
}

// ---------- selection / navigation ----------

// Below this width the list and the detail are two full screens (styles.css uses the same
// value). Opening the detail adds one history entry, so the browser's back returns to the list.
const narrow = window.matchMedia("(max-width: 760px)");
const PANE_STATE = "agent-board.pane";
type Pane = "list" | "main";
let listScroll = 0;

function detailEntry(state: unknown): boolean {
  return typeof state === "object" && state !== null && PANE_STATE in state;
}

// The list is hidden with display:none while the detail is open, and a sort moment can rebuild
// it meanwhile, so its scroll offset is kept here rather than trusted to the browser.
function showPane(pane: Pane): void {
  const body = document.body;
  if (body.dataset.pane === pane) return;
  if (pane === "main") listScroll = sideEl?.scrollTop ?? 0;
  body.dataset.pane = pane;
  if (pane !== "list") return;
  if (sideEl) sideEl.scrollTop = listScroll;
  document
    .querySelector<HTMLElement>('.side [aria-current="true"]')
    ?.focus({ preventScroll: true });
}

function openPane(): void {
  if (narrow.matches && document.body.dataset.pane !== "main") {
    history.pushState({ [PANE_STATE]: "main" }, "");
  }
  showPane("main");
}

// Same as the browser's back when the detail was opened here, so the two never stack.
function backToList(): void {
  if (detailEntry(history.state)) history.back();
  else showPane("list");
}

window.addEventListener("popstate", (ev) => {
  showPane(detailEntry(ev.state) ? "main" : "list");
});
// A reload keeps the entry's state but starts on the list; drop the marker so the next open
// pushes a fresh entry instead of stepping back onto this one.
if (detailEntry(history.state)) history.replaceState(null, "");

function select(next: Selection): void {
  nav.selection = next.kind === "session" && !sessions.has(next.id) ? { kind: "overview" } : next;
  if (nav.selection.kind === "session") {
    const id = nav.selection.id;
    const p = projectFor(id);
    if (p) {
      expanded.add(p.key);
      if (p.ended.includes(id)) endedOpen.add(p.key);
    }
    void loadEvents(id);
    void loadSessionRuns(id);
    threadView(sessionThread(id));
    void loadThread(id);
  } else if (nav.selection.kind === "t3-thread") {
    const thread = t3Threads.get(nav.selection.key);
    if (thread) threadView(t3ThreadSpec(thread));
    void loadThread(nav.selection.key);
  } else if (nav.selection.kind === "t3") {
    threadView(startSpec);
    void loadThread(T3_START_ID);
  } else if (nav.selection.kind === "jobs") void loadJobs();
  else if (nav.selection.kind === "history") void loadHistory();
  openPane();
  paintAll(true);
}

// History can name a session that is no longer among the rows the board keeps loaded.
async function open(id: string): Promise<void> {
  if (!sessions.has(id)) {
    const data = await getJson<{ session: SessionRow }>(`/api/sessions/${encodeURIComponent(id)}`);
    if (!data) {
      setText(announcer, "このセッションの記録は、保存期間を過ぎて消えています。");
      return;
    }
    putSession(data.session);
  }
  select({ id, kind: "session" });
}

function sideButtons(): HTMLButtonElement[] {
  return [
    ...document.querySelectorAll<HTMLButtonElement>(
      ".side .nav-over, .side .row, .side .proj, .side .endt",
    ),
  ].filter((b) => b.offsetParent !== null);
}
function focusBtn(b: HTMLElement | null | undefined): void {
  if (!b) return;
  b.focus({ preventScroll: true });
  b.scrollIntoView({ block: "nearest" });
}
function toggle(set: Set<string>, key: string, want = !set.has(key)): void {
  if (want) set.add(key);
  else set.delete(key);
}

document.querySelector(".side")?.addEventListener("click", (ev) => {
  const b = (ev.target as Element | null)?.closest("button");
  if (!b) return;
  if (b.dataset.sel) select({ id: b.dataset.sel, kind: "session" });
  else if (b.dataset.t3) select({ key: b.dataset.t3, kind: "t3-thread" });
  else if (b.dataset.proj !== undefined) {
    toggle(expanded, b.dataset.proj);
    paintAll();
  } else if (b.dataset.ended !== undefined) {
    toggle(endedOpen, b.dataset.ended);
    paintAll();
  } else if (b.id === "nav-over") select({ kind: "overview" });
  else if (b.id === "nav-history") select({ kind: "history" });
  else if (b.id === "nav-jobs") select({ kind: "jobs" });
  else if (b.id === "nav-t3") select({ kind: "t3" });
  else if (b.id === "foot-m") {
    select({ kind: "overview" });
    document.getElementById("ov-machines")?.scrollIntoView({ block: "start" });
  }
});

function copy(button: HTMLButtonElement, text: string): void {
  const say = (label: string) => {
    button.textContent = label;
    setTimeout(() => {
      button.textContent = "コピー";
    }, 1500);
  };
  if (!navigator.clipboard) {
    say("コピーできません");
    return;
  }
  navigator.clipboard.writeText(text).then(
    () => say("コピーしました"),
    () => say("コピーできません"),
  );
}

mainEl.addEventListener("click", (ev) => {
  const b = (ev.target as Element | null)?.closest("button");
  if (!b) return;
  const data = b.dataset;
  if (data.back) backToList();
  else if (data.sel) void open(data.sel);
  else if (data.copy) copy(b, data.copy);
  else if (data.goto) document.getElementById(data.goto)?.scrollIntoView({ block: "start" });
  else if (data.t3) select({ key: data.t3, kind: "t3-thread" });
  else if (data.nav === "history") select({ kind: "history" });
  else if (data.nav === "jobs") select({ kind: "jobs" });
  else if (data.local) {
    toggleLocal(data.local);
    paintAll();
  } else if (data.group) {
    grouping = data.group === "machine" ? "machine" : "project";
    saveGrouping(grouping);
    paintAll();
  } else if (data.stale) {
    staleOpen = !staleOpen;
    paintAll();
  } else if (data.settled) {
    settledOpen = !settledOpen;
    paintAll();
  } else if (data.period) {
    jobs.hours = Number(data.period);
    void loadJobs();
    paintAll();
  } else if (data.range) {
    past.hours = Number(data.range);
    past.shown = LIST_STEP;
    void loadHistory();
    paintAll();
  } else if (data.more) {
    past.shown += LIST_STEP;
    paintAll();
  }
});
mainEl.addEventListener("change", (ev) => {
  const el = ev.target;
  if (!(el instanceof HTMLSelectElement)) return;
  if (el.dataset.filter === "project") past.project = el.value;
  else if (el.dataset.filter === "machine") past.machine = el.value;
  else return;
  past.shown = LIST_STEP;
  paintAll();
});

const tip = byId("tip");
mainEl.addEventListener("pointermove", (ev) => {
  const bar = (ev.target as Element | null)?.closest<HTMLElement>("[data-tip]");
  tip.hidden = !bar || ev.pointerType === "touch";
  if (tip.hidden || !bar) return;
  setText(tip, bar.dataset.tip ?? "");
  const box = tip.getBoundingClientRect();
  tip.style.left = `${Math.min(ev.clientX + 12, window.innerWidth - box.width - 8)}px`;
  tip.style.top = `${ev.clientY + 16 + box.height > window.innerHeight ? ev.clientY - box.height - 12 : ev.clientY + 16}px`;
});
mainEl.addEventListener("pointerleave", () => {
  tip.hidden = true;
});

document.addEventListener("keydown", (ev) => {
  if (ev.metaKey || ev.ctrlKey || ev.altKey || ev.isComposing) return;
  const target = ev.target as HTMLElement | null;
  const tag = target?.tagName;
  if (tag === "SELECT" || tag === "INPUT" || tag === "TEXTAREA" || target?.isContentEditable)
    return;
  const key = ev.key;
  const ae = document.activeElement as HTMLElement | null;
  const inSide = !ae || ae === document.body || ae.closest(".side") !== null;
  if (key === "a") {
    const waitOrder = waitingIds();
    if (!waitOrder.length) return;
    const at = waitOrder.indexOf(selectedId() ?? "");
    const next = waitOrder[(at + 1) % waitOrder.length];
    if (!next) return;
    select({ id: next, kind: "session" });
    focusBtn(waitEls.get(next)?.btn);
    return;
  }
  if (key === "Escape") {
    select({ kind: "overview" });
    return;
  }
  if (!inSide) return;
  const btns = sideButtons();
  const at = ae ? btns.indexOf(ae as HTMLButtonElement) : -1;
  if (key === "j" || key === "ArrowDown") {
    if (!btns.length) return;
    ev.preventDefault();
    focusBtn(btns[Math.min(btns.length - 1, at + 1)]);
  } else if (key === "k" || key === "ArrowUp") {
    if (!btns.length) return;
    ev.preventDefault();
    focusBtn(btns[Math.max(0, at < 0 ? 0 : at - 1)]);
  } else if (key === "ArrowRight" || key === "ArrowLeft") {
    const cur = at >= 0 ? btns[at] : undefined;
    if (!cur) return;
    const want = key === "ArrowRight";
    if (cur.dataset.proj !== undefined) {
      ev.preventDefault();
      if (expanded.has(cur.dataset.proj) !== want) {
        toggle(expanded, cur.dataset.proj, want);
        paintAll();
      }
    } else if (cur.dataset.ended !== undefined) {
      ev.preventDefault();
      if (endedOpen.has(cur.dataset.ended) !== want) {
        toggle(endedOpen, cur.dataset.ended, want);
        paintAll();
      }
    } else if (!want && cur.dataset.sel && cur.closest(".tree")) {
      ev.preventDefault();
      const pkey = projOf.get(cur.dataset.sel);
      focusBtn(pkey === undefined ? null : projEls.get(pkey)?.btn);
    }
  }
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible" || !sidebar.sorted) return;
  resort();
  paintAll();
});

// ---------- data flow ----------

function announce(prev: SessionRow | undefined, next: SessionRow): void {
  if (next.lifecycle !== "active" || next.attention === "none") return;
  if (prev && prev.attention === next.attention) return;
  setText(announcer, `${ATT[next.attention]}になりました: ${titleOf(next)}（${next.machine_id}）`);
}

function putMachines(list: MachineRow[], authoritative: boolean): void {
  const now = nowMs();
  for (const m of list) {
    machines.set(m.machine_id, m);
    if (authoritative) {
      serverOnline.set(m.machine_id, now - Date.parse(m.last_heartbeat_at) < PERF.machineStaleMs);
    }
  }
}

interface ResyncReply {
  machines: MachineRow[];
  pulls?: PullRequestRow[];
  queues?: QueueSourceRow[];
  sequence: number;
  server_time?: string;
  sessions: SessionRow[];
  t3?: T3Reply;
}

let resyncing = false;
// The oldest gap reported while another resync was on its way.
let gapSince: number | null = null;

async function resync(since: number): Promise<void> {
  if (resyncing) {
    gapSince = gapSince === null ? since : Math.min(gapSince, since);
    return;
  }
  resyncing = true;
  const before = knownSources();
  const data = await getJson<ResyncReply>(`/api/resync?since=${since}`);
  resyncing = false;
  if (data) {
    syncClock(data.server_time);
    putMachines(currentMachines(data.machines, before), true);
    putPulls(data.pulls ?? []);
    if (data.queues && data.t3) {
      replaceSources(data.queues, data.t3.sources, data.t3.threads, before);
    }
    for (const s of data.sessions) {
      const known = sessions.get(s.session_id);
      if (!known || known.board_seq <= s.board_seq) putSession(s);
    }
    lastSequence = Math.max(lastSequence, data.sequence);
    const sel = selectedId();
    if (sel && data.sessions.some((s) => s.session_id === sel)) void loadEvents(sel);
    void loadHistory();
  }
  if (gapSince !== null) {
    const next = gapSince;
    gapSince = null;
    void resync(next);
  }
}

// A snapshot holds every session the board still tracks. Rows missing from it were pruned.
function takeSnapshot(rows: SessionRow[]): void {
  const present = new Set(rows.map((s) => s.session_id));
  let dropped = false;
  for (const id of [...sessions.keys()]) {
    if (present.has(id) || id === selectedId()) continue;
    sessions.delete(id);
    dropped = true;
  }
  for (const s of rows) putSession(s);
  if (dropped || !snapshotSeen) resort();
  snapshotSeen = true;
}

let snapshotSeen = false;

function shownThread(): string | null {
  const chosen = nav.selection;
  if (chosen.kind === "t3") return T3_START_ID;
  return "id" in chosen ? chosen.id : "key" in chosen ? chosen.key : null;
}

function handleMessage(data: StreamMessage): void {
  switch (data.type) {
    case "snapshot": {
      syncClock(data.server_time);
      putMachines(data.machines, true);
      putPulls(data.pulls ?? []);
      replaceSources(data.queues ?? [], data.t3?.sources ?? [], data.t3?.threads ?? []);
      takeSnapshot(data.sessions);
      lastSequence = data.sequence;
      // Runs that closed while the socket was down are in the store only.
      void loadHistory();
      const sel = selectedId();
      if (sel) void loadEvents(sel);
      if (nav.selection.kind === "jobs") void loadJobs();
      const talk = shownThread();
      if (talk) void loadThread(talk);
      paintSoon();
      return;
    }
    case "session": {
      const prev = sessions.get(data.session.session_id);
      const since = lastSequence;
      putSession(data.session);
      lastSequence = Math.max(lastSequence, data.sequence);
      putRuns(data.runs ?? []);
      announce(prev, data.session);
      paintSoon();
      tickMarker(data.session.session_id);
      if (selectedId() === data.session.session_id) void loadEvents(data.session.session_id);
      if (data.sequence > since + 1) void resync(since);
      return;
    }
    case "machine": {
      machines.set(data.machine.machine_id, data.machine);
      serverOnline.set(
        data.machine.machine_id,
        typeof data.online === "boolean"
          ? data.online
          : nowMs() - Date.parse(data.machine.last_heartbeat_at) < LEGACY_NOTICE_ONLINE_MS,
      );
      paintSoon();
      return;
    }
    case "pulls": {
      putPulls(data.pulls);
      paintSoon();
      return;
    }
    case "queues": {
      putQueues(data.queues);
      if (nav.selection.kind === "jobs") void loadJobs();
      paintSoon();
      return;
    }
    case "observed": {
      putObserved(data.queues ?? [], data.t3 ?? []);
      paintSoon();
      return;
    }
    case "t3": {
      putT3(data.sources, data.threads);
      paintSoon();
      return;
    }
    case "thread": {
      const changed = data.thread_id.startsWith(`${T3_START_ID}:`) ? T3_START_ID : data.thread_id;
      if (shownThread() === changed) void loadThread(changed);
      return;
    }
    default:
      return;
  }
}

function parseMessage(raw: unknown): StreamMessage | null {
  try {
    const data: unknown = JSON.parse(String(raw));
    if (typeof data !== "object" || data === null || !("type" in data)) return null;
    return data as StreamMessage;
  } catch {
    return null;
  }
}

let retryMs: number = PERF.retryBaseMs;
let everLive = false;

function connect(): void {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(`${protocol}//${location.host}/api/stream`);
  socket.addEventListener("open", () => {
    retryMs = PERF.retryBaseMs;
    everLive = true;
    link.conn = "live";
    link.lostAt = null;
    paintSoon();
  });
  socket.addEventListener("message", (event) => {
    const data = parseMessage(event.data);
    if (data) handleMessage(data);
  });
  socket.addEventListener("close", () => {
    if (everLive) {
      if (link.conn !== "lost") link.lostAt = new Date(nowMs()).toISOString();
      link.conn = "lost";
    }
    paintSoon();
    setTimeout(connect, retryMs);
    retryMs = Math.min(retryMs * 2, PERF.retryMaxMs);
  });
}

async function load(): Promise<void> {
  const demo = new URLSearchParams(location.search).get("demo") === "1" ? "&demo=1" : "";
  const [rows, hosts, queues, t3] = await Promise.all([
    getJson<{ sessions: SessionRow[] }>(`/api/sessions?view=board${demo}`),
    getJson<{ machines: MachineRow[] }>(`/api/machines?view=board${demo}`),
    getJson<{ queues: QueueSourceRow[] }>("/api/queues"),
    getJson<T3Reply>("/api/t3"),
  ]);
  putQueues(queues?.queues ?? []);
  putT3(t3?.sources ?? [], t3?.threads ?? []);
  for (const s of rows?.sessions ?? []) {
    sessions.set(s.session_id, s);
    lastSequence = Math.max(lastSequence, s.board_seq);
  }
  putMachines(hosts?.machines ?? [], false);
}

startTheme(() => paintAll());
paintAll(true);
void load().then(() => {
  if (!sidebar.sorted) resort();
  paintAll();
  connect();
});
setInterval(() => {
  if (nav.selection.kind === "jobs" && Date.now() - jobsLoadedAt >= JOBS_REFRESH_MS) {
    void loadJobs();
  }
  paintAll();
}, 1000);
