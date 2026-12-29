import type { RunRow } from "../shared/envelope.js";
import { type Child, h } from "./dom.js";
import { ATT, OUTCOME } from "./labels.js";
import { type Bar, hourTicks, packLanes } from "./lanes.js";
import { currentRun, projectName, projectOf, runs, sessions, stateOf, titleOf } from "./model.js";
import { card, lostBar, runLength, runLine } from "./parts.js";
import { fmtFull, shortClock } from "./time.js";

export const RANGES = [
  { hours: 3, label: "3時間" },
  { hours: 12, label: "12時間" },
  { hours: 24, label: "24時間" },
  { hours: 168, label: "7日" },
] as const;

export interface HistoryState {
  failed: boolean;
  hours: number;
  loading: boolean;
  machine: string;
  project: string;
  shown: number;
  truncated: boolean;
}

export const LIST_STEP = 30;

interface Lane {
  bars: Bar[];
  key: string;
  name: string;
}

function pct(ms: number, fromMs: number, spanMs: number): number {
  return Math.min(100, Math.max(0, ((ms - fromMs) / spanMs) * 100));
}

// The date stands only where the day changes, so neighbours never run into each other.
function tickLabel(at: number, before: number | undefined, narrow: boolean): string {
  const label = shortClock(new Date(at).toISOString());
  const sameDay =
    before !== undefined && new Date(before).toDateString() === new Date(at).toDateString();
  const [date = label, time = label] = label.split(" ");
  if (sameDay) return time;
  return narrow ? date : label;
}

function barTip(bar: Bar): string {
  const run = bar.run;
  const lines = [
    titleOf(run),
    `${shortClock(run.started_at)} から ${bar.open ? "継続中" : runLength(run)}${bar.open ? "" : `（${OUTCOME[run.outcome]}）`}`,
  ];
  for (const wait of run.waits) {
    const until = wait.until ?? run.ended_at;
    lines.push(
      `${ATT[wait.kind]} ${fmtFull(Math.max(0, Math.round((Date.parse(until) - Date.parse(wait.at)) / 1000)))}`,
    );
  }
  lines.push(run.machine_id);
  return lines.join("\n");
}

function barEl(bar: Bar, fromMs: number, spanMs: number, unconfirmed: boolean): HTMLElement {
  const left = pct(bar.startMs, fromMs, spanMs);
  const right = pct(bar.endMs, fromMs, spanMs);
  const length = Math.max(1, bar.endMs - bar.startMs);
  const cls = [
    "tb",
    bar.open ? "is-open" : "",
    unconfirmed || (!bar.open && bar.run.outcome === "unknown") ? "is-unk" : "",
    bar.run.outcome === "failed" ? "is-bad" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const waits = bar.run.waits.map((wait) => {
    const start = pct(Date.parse(wait.at), bar.startMs, length);
    const end = pct(Date.parse(wait.until ?? bar.run.ended_at), bar.startMs, length);
    return h("i", { style: `left:${start}%;width:${end - start}%` });
  });
  return h(
    "button",
    {
      class: cls,
      "data-key": bar.run.run_id,
      "data-sel": bar.run.session_id,
      "data-tip": barTip(bar),
      style: `left:${left}%;width:${right - left}%`,
      tabindex: "-1",
      type: "button",
    },
    ...waits,
  );
}

function select(
  name: string,
  label: string,
  value: string,
  options: [string, string][],
): HTMLElement {
  return h(
    "select",
    { "aria-label": label, class: "flt", "data-filter": name },
    h("option", { selected: value === "", text: `すべての${label}`, value: "" }),
    ...options.map(([id, text]) => h("option", { selected: id === value, text, value: id })),
  );
}

export function renderHistory(state: HistoryState, now: number): Child[] {
  const fromMs = now - state.hours * 3_600_000;
  const spanMs = now - fromMs;
  const projects = new Map<string, string>();
  const machines = new Set<string>();
  const inRange: { bar: Bar; unconfirmed: boolean }[] = [];
  const consider = (run: RunRow, open: boolean, unconfirmed: boolean) => {
    const startMs = Date.parse(run.started_at);
    const endMs = Math.max(startMs, Date.parse(run.ended_at));
    if (endMs < fromMs) return;
    const project = projectOf(run);
    projects.set(project.key, projectName(run));
    machines.add(run.machine_id);
    if (state.project && project.key !== state.project) return;
    if (state.machine && run.machine_id !== state.machine) return;
    inRange.push({ bar: { endMs, open, run, startMs }, unconfirmed });
  };
  for (const run of runs.values()) consider(run, false, false);
  for (const s of sessions.values()) {
    const run = currentRun(s, now);
    if (!run) continue;
    const live = stateOf(s, now);
    consider(run, true, live !== "working" && live !== "waiting");
  }

  const lanes = new Map<string, Lane>();
  const unconfirmed = new Set<string>();
  let measuredMs = 0;
  let measured = 0;
  let waitedMs = 0;
  for (const { bar, unconfirmed: loose } of inRange) {
    const { key } = projectOf(bar.run);
    const lane = lanes.get(key) ?? { bars: [], key, name: projectName(bar.run) };
    lane.bars.push(bar);
    lanes.set(key, lane);
    if (loose) unconfirmed.add(bar.run.run_id);
    if (!bar.open && bar.run.outcome !== "unknown") {
      measured += 1;
      measuredMs += bar.endMs - bar.startMs;
    }
    for (const wait of bar.run.waits) {
      waitedMs += Math.max(0, Date.parse(wait.until ?? bar.run.ended_at) - Date.parse(wait.at));
    }
  }
  const ordered = [...lanes.values()].sort((a, b) => a.name.localeCompare(b.name));
  const byName = (a: [string, string], b: [string, string]) => a[1].localeCompare(b[1]);
  const kids: Child[] = [
    lostBar(),
    h("h2", { class: "ov-h", text: "履歴" }),
    h(
      "div",
      { class: "flts" },
      h(
        "span",
        { "aria-label": "期間", class: "seg", role: "group" },
        ...RANGES.map((range) =>
          h("button", {
            "aria-pressed": String(range.hours === state.hours),
            "data-range": range.hours,
            text: range.label,
            type: "button",
          }),
        ),
      ),
      select("project", "プロジェクト", state.project, [...projects].sort(byName)),
      select(
        "machine",
        "マシン",
        state.machine,
        [...machines].sort().map((id): [string, string] => [id, id]),
      ),
    ),
  ];
  if (state.failed) {
    kids.push(
      h("p", {
        class: "note is-red",
        text: "履歴を読み込めませんでした。期間を選び直すと再試行します。",
      }),
    );
  }
  if (!inRange.length) {
    kids.push(
      h("p", {
        class: "zero hist-zero",
        text: state.loading ? "読み込んでいます。" : "この条件に合う実行はありません。",
      }),
    );
    return kids;
  }

  const narrow = window.matchMedia("(max-width: 760px)").matches;
  const ticks = hourTicks(fromMs, now, narrow ? 4 : 8);
  const axis = h(
    "div",
    { class: "tl-x" },
    ...ticks.map((at, i) =>
      h("span", {
        class: pct(at, fromMs, spanMs) < 8 ? "is-first" : null,
        style: `left:${pct(at, fromMs, spanMs)}%`,
        text: tickLabel(at, ticks[i - 1], narrow),
      }),
    ),
  );
  const chart = h(
    "div",
    { "aria-hidden": "true", class: "tl" },
    ...ordered.map((lane) =>
      h(
        "div",
        { class: "tl-g", "data-key": lane.key },
        h("p", { class: "tl-n mono", text: lane.name }),
        h(
          "div",
          { class: "tl-t" },
          ...ticks.map((at) => h("u", { style: `left:${pct(at, fromMs, spanMs)}%` })),
          ...packLanes(lane.bars).map((row) =>
            h(
              "div",
              { class: "tl-r" },
              ...row.map((bar) => barEl(bar, fromMs, spanMs, unconfirmed.has(bar.run.run_id))),
            ),
          ),
        ),
      ),
    ),
    h("div", { class: "tl-g" }, h("span"), axis),
  );
  const facts = [`終わった実行 ${measured}回 · のべ ${fmtFull(Math.round(measuredMs / 1000))}`];
  if (waitedMs) facts.push(`対応待ち のべ ${fmtFull(Math.round(waitedMs / 1000))}`);
  kids.push(
    card(
      "タイムライン",
      facts.join(" · "),
      h(
        "p",
        { class: "tl-k" },
        h("span", { class: "k-run", text: "実行" }),
        h("span", { class: "k-wait", text: "対応待ち" }),
        h("span", { class: "k-unk", text: "終わりは未確認" }),
        h("span", { class: "k-bad", text: "失敗" }),
      ),
      chart,
    ),
  );

  const done = inRange
    .filter(({ bar }) => !bar.open)
    .map(({ bar }) => bar.run)
    .sort((a, b) => b.ended_at.localeCompare(a.ended_at));
  if (done.length) {
    kids.push(
      card(
        "終わった実行",
        state.truncated ? "新しいものから500件まで" : `${done.length}件`,
        h("ul", { class: "rls" }, ...done.slice(0, state.shown).map((run) => runLine(run, true))),
        done.length > state.shown
          ? h("button", {
              class: "linkish",
              "data-more": "1",
              text: `さらに${Math.min(LIST_STEP, done.length - state.shown)}件を表示`,
              type: "button",
            })
          : null,
      ),
    );
  }
  return kids;
}
