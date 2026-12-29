import {
  QUEUE_PERIOD_HOURS,
  type QueueCoverage,
  type QueueHealth,
  type QueueJob,
  type QueueJobRow,
  type QueueLane,
  type QueueSourceRow,
  type QueueStats,
  type QueueWaitStats,
  freeSlots,
  inQueueOrder,
  longestWaitMs,
  queueHealth,
  waitReason,
} from "../shared/queue.js";
import { type Child, h } from "./dom.js";
import { jobLabel, laneLabel } from "./labels.js";
import { machineOnline, machines, queues, sessions, titleOf } from "./model.js";
import { card, lostBar } from "./parts.js";
import { ageSpan, fmtFull, secs, shortClock } from "./time.js";

export interface JobsState {
  failed: boolean;
  hours: number;
  recent: QueueJobRow[];
  stats: QueueStats | null;
}

const PERIOD: Record<number, string> = { 24: "24時間", 168: "7日", 720: "30日" };
const HOUR_MS = 3_600_000;

function duration(ms: number): string {
  return fmtFull(Math.round(ms / 1000));
}
function waited(job: QueueJob): string {
  const ms = Date.parse(job.started_at ?? job.enqueued_at) - Date.parse(job.enqueued_at);
  return `${duration(Math.max(0, ms))}${job.enqueued_basis === "first_seen" ? "以上" : ""}`;
}

function reasonText(job: QueueJob, source: QueueSourceRow): string {
  const reason = waitReason(job, source);
  if (!reason) return "";
  if (reason.kind === "turn") {
    return reason.ahead ? `先に待つジョブが ${reason.ahead}件` : "空きはあり、開始待ち";
  }
  const other = reason.otherFree
    .map((each) => `${laneLabel(each.lane)}の空き ${each.free}枠は対象外`)
    .join("、");
  return `${reason.needed}枠必要、空き ${reason.free}枠${other ? `（${other}）` : ""}`;
}

// The folder name is all the queue knows. It names a session only when exactly one fits.
function sessionFor(machineId: string, worktree: string): string | null {
  const fits = [...sessions.values()].filter(
    (s) =>
      s.machine_id === machineId &&
      s.lifecycle === "active" &&
      s.cwd.split(/[\\/]/).includes(worktree),
  );
  return fits.length === 1 ? (fits[0]?.session_id ?? null) : null;
}

function jobLine(job: QueueJob, source: QueueSourceRow): HTMLLIElement {
  const running = job.started_at !== null;
  const reason = reasonText(job, source);
  const sessionId = job.worktree ? sessionFor(source.machine_id, job.worktree) : null;
  const session = sessionId ? sessions.get(sessionId) : undefined;
  return h(
    "li",
    { class: `jb${running ? "" : " is-wait"}`, "data-key": job.job_id },
    h("span", { class: running ? "mk mk-run" : "mk mk-idle" }),
    h(
      "span",
      { class: "jb-b" },
      h(
        "span",
        { class: "jb-t" },
        jobLabel(job.label),
        job.priority ? h("span", { class: "chip", text: "優先" }) : null,
      ),
      reason ? h("span", { class: "jb-n", text: reason }) : null,
      h(
        "span",
        { class: "jb-m" },
        job.worktree ?? "作業フォルダ不明",
        session ? " · " : null,
        session
          ? h("button", {
              class: "linkish",
              "data-sel": session.session_id,
              text: titleOf(session),
              type: "button",
            })
          : null,
      ),
    ),
    h(
      "span",
      { class: "jb-c" },
      h("span", { class: "jb-cl", text: "枠" }),
      h("span", { text: `${job.slots}` }),
    ),
    h(
      "span",
      { class: "jb-c" },
      h("span", { class: "jb-cl", text: "待ち" }),
      running
        ? h("span", { text: waited(job) })
        : ageSpan(job.enqueued_at, {
            full: true,
            strong: true,
            suffix: job.enqueued_basis === "first_seen" ? "以上" : "",
          }),
    ),
    h(
      "span",
      { class: "jb-c" },
      h("span", { class: "jb-cl", text: "実行" }),
      job.started_at
        ? ageSpan(job.started_at, { full: true, strong: true })
        : h("span", { text: "—" }),
    ),
  );
}

// One cell per slot. A job covers as many cells as it reserved.
function meter(lane: QueueLane, jobs: QueueJob[]): HTMLElement {
  const running = jobs.filter((job) => job.started_at !== null);
  const known = running.reduce((sum, job) => sum + job.slots, 0);
  const columns = Math.max(lane.total_slots, lane.reserved_slots, 1);
  const free = freeSlots(lane);
  const segment = (key: string, slots: number, cls: string, tip: string | null) =>
    h("i", { class: cls, "data-key": key, "data-tip": tip, style: `grid-column:span ${slots}` });
  return h(
    "div",
    {
      "aria-label": `${lane.total_slots}枠のうち${lane.reserved_slots}枠を予約済み`,
      class: "mt",
      role: "img",
      style: `grid-template-columns:repeat(${columns},minmax(0,1fr))`,
    },
    ...running
      .filter((job) => job.slots > 0)
      .map((job) =>
        segment(
          job.job_id,
          job.slots,
          "is-on",
          `${jobLabel(job.label)}\n${job.slots}枠${job.worktree ? `\n${job.worktree}` : ""}`,
        ),
      ),
    lane.reserved_slots > known
      ? segment("rest", lane.reserved_slots - known, "is-on", "一覧にないジョブ")
      : null,
    ...Array.from({ length: free }, (_, i) => segment(`free-${i}`, 1, "", null)),
  );
}

function laneBlock(lane: QueueLane, source: QueueSourceRow, now: number): HTMLElement {
  const jobs = inQueueOrder(source.jobs.filter((job) => job.lane === lane.id));
  const facts = [`予約 ${lane.reserved_slots} / ${lane.total_slots}枠`, `空き ${freeSlots(lane)}`];
  if (lane.running) facts.push(`実行 ${lane.running}`);
  if (lane.waiting) {
    const longest = longestWaitMs(source, lane.id, now);
    facts.push(`待ち ${lane.waiting}${longest === null ? "" : `（最長 ${duration(longest)}）`}`);
  }
  return h(
    "section",
    { class: "ln", "data-key": lane.id },
    h("h4", null, laneLabel(lane.id), h("span", { class: "ln-f", text: facts.join(" · ") })),
    meter(lane, jobs),
    jobs.length
      ? h(
          "p",
          { "aria-hidden": "true", class: "jb-h" },
          h("span", { text: "枠" }),
          h("span", { text: "待ち" }),
          h("span", { text: "実行" }),
        )
      : null,
    jobs.length ? h("ul", { class: "jbs" }, ...jobs.map((job) => jobLine(job, source))) : null,
  );
}

const GONE: Record<Exclude<QueueHealth, "busy" | "empty">, string> = {
  offline: "マシンが途絶しているため、いまの行列は分かりません。",
  stale: "行列の報告が止まっているため、いまの状態は分かりません。",
  unconfigured: "このマシンは行列に参加していません。",
  unreadable: "行列を読み取れませんでした。",
};

// A machine with one queue needs no name for it.
function sourceName(source: { machine_id: string; source_id: string }): string {
  const several =
    [...queues.values()].filter((queue) => queue.machine_id === source.machine_id).length > 1;
  return several ? `${source.machine_id} / ${source.source_id}` : source.machine_id;
}

function sourceCard(source: QueueSourceRow, now: number): HTMLElement {
  const health = queueHealth(source, machineOnline(source.machine_id, now), now);
  const el = card(sourceName(source), "");
  el.dataset.key = `${source.machine_id} ${source.source_id}`;
  const head = el.querySelector("h3");
  head?.classList.add("mono");
  if (health === "busy" || health === "empty") {
    head?.append(h("span", { class: "sub" }, ageSpan(source.observed_at, { suffix: "前に確認" })));
    el.append(...source.lanes.map((lane) => laneBlock(lane, source, now)));
    if (source.truncated) {
      el.append(h("p", { class: "zero", text: "ジョブが多いため、一部だけを表示しています。" }));
    }
    return el;
  }
  const running = source.lanes.reduce((sum, lane) => sum + lane.running, 0);
  const waiting = source.lanes.reduce((sum, lane) => sum + lane.waiting, 0);
  el.append(h("p", { class: "zero ln-z", text: GONE[health] }));
  if (source.lanes.length) {
    el.append(
      h("p", {
        class: "zero ln-z",
        text: `${shortClock(source.observed_at)} の時点では、実行 ${running}件、待ち ${waiting}件でした。`,
      }),
    );
  }
  return el;
}

function missingReason(machineId: string, now: number): string {
  if (!machineOnline(machineId, now)) return "途絶中";
  const features = machines.get(machineId)?.features;
  if (!features) return "senderが古く、行列の報告に未対応";
  return features.includes("queues") ? "最初の報告を待っています" : "行列の読み取りが未設定";
}

// How long the queue was watched shows also where no job started: an empty queue and an unwatched
// one would look the same otherwise.
function statsRows(stats: QueueStats): HTMLTableRowElement[] {
  return stats.coverage.flatMap((source) => {
    const lanes = stats.lanes.filter(
      (row) => row.machine_id === source.machine_id && row.source_id === source.source_id,
    );
    return lanes.length
      ? lanes.map((row) => statsRow(source, row, stats))
      : [statsRow(source, null, stats)];
  });
}

function statsRow(
  coverage: QueueCoverage,
  row: QueueWaitStats | null,
  stats: QueueStats,
): HTMLTableRowElement {
  const period = Date.parse(stats.to) - Date.parse(stats.from);
  const observed = coverage.observed_ms;
  const share = Math.min(100, Math.round((observed / Math.max(1, period)) * 100));
  const watched = observed
    ? `観測 ${observed < HOUR_MS ? duration(observed) : `${Math.round(observed / HOUR_MS)}時間`}（期間の${share ? `${share}%` : "1%未満"}）`
    : "この期間は観測していません";
  const value = (ms: number | null) => h("td", { text: ms === null ? "—" : duration(ms) });
  return h(
    "tr",
    { "data-key": `${coverage.machine_id} ${coverage.source_id} ${row?.lane ?? ""}` },
    h(
      "th",
      { scope: "row" },
      h("span", { class: "mono", text: sourceName(coverage) }),
      row ? ` ${laneLabel(row.lane)}` : null,
      h("span", {
        class: "st-n",
        text: `${watched}${row?.left ? ` · 開始を確認できず ${row.left}件` : ""}`,
      }),
    ),
    h(
      "td",
      null,
      `${row?.samples ?? 0}件`,
      row?.samples ? h("span", { class: "st-n", text: `待ちあり ${row.waited}` }) : null,
    ),
    value(row?.avg_wait_ms ?? null),
    value(row?.max_wait_ms ?? null),
    value(row?.samples ? row.total_wait_ms : null),
  );
}

function statsCard(state: JobsState): HTMLElement {
  const rows = state.stats ? statsRows(state.stats) : [];
  const el = card(
    "開始までの待ち時間",
    "",
    rows.length
      ? h(
          "table",
          { class: "stt" },
          h(
            "thead",
            null,
            h(
              "tr",
              null,
              ...["", "開始", "平均", "最長", "合計"].map((text) =>
                h("th", { scope: "col", text }),
              ),
            ),
          ),
          h("tbody", null, ...rows),
        )
      : h("p", {
          class: state.failed ? "note is-red" : "zero",
          text: state.failed
            ? "集計を読み込めませんでした。期間を選び直すと再試行します。"
            : state.stats
              ? "この期間の記録はありません。"
              : "読み込んでいます。",
        }),
    h("p", {
      class: "foot-note",
      text: "開始したジョブだけの集計で、いま待っているジョブは含みません。確認の合間に終わった短いジョブは記録されません。",
    }),
    state.stats?.truncated_before
      ? h("p", {
          class: "foot-note",
          text: `件数の上限に達したため、${shortClock(state.stats.truncated_before)} より前のジョブは含みません。`,
        })
      : null,
  );
  el.querySelector("h3")?.append(
    h(
      "span",
      { "aria-label": "期間", class: "seg", role: "group" },
      ...QUEUE_PERIOD_HOURS.map((hours) =>
        h("button", {
          "aria-pressed": String(hours === state.hours),
          "data-period": hours,
          text: PERIOD[hours] ?? "",
          type: "button",
        }),
      ),
    ),
  );
  return el;
}

function recentLine(job: QueueJobRow): HTMLLIElement {
  const left = job.outcome === "left";
  const run =
    job.started_at && job.ended_at
      ? fmtFull(secs(Date.parse(job.ended_at), job.started_at))
      : "不明";
  return h(
    "li",
    { class: "rl", "data-key": job.job_id },
    h("span", { class: "rl-at", text: shortClock(job.started_at ?? job.enqueued_at) }),
    h(
      "span",
      { class: "rl-b" },
      h("span", { class: "rl-t", text: jobLabel(job.label) }),
      h("span", {
        class: "rl-m",
        text: [job.worktree, job.machine_id, `${laneLabel(job.lane)} ${job.slots}枠`]
          .filter(Boolean)
          .join(" · "),
      }),
    ),
    h("span", { class: "rl-o", text: left ? "開始を確認できず" : `待ち ${waited(job)}` }),
    h("span", { class: "rl-d", text: left ? "—" : `実行 ${run}` }),
  );
}

export function renderJobs(state: JobsState, now: number): Child[] {
  const kids: Child[] = [
    lostBar(),
    h("h2", { class: "ov-h", text: "ジョブ" }),
    h("p", {
      class: "page-n",
      text: "ビルドやテストの順番待ちです。枠はジョブが予約した数で、CPU使用率ではありません。",
    }),
  ];
  // Queues with jobs first, so an idle machine never pushes them down.
  const rank = (source: QueueSourceRow) =>
    queueHealth(source, machineOnline(source.machine_id, now), now) === "busy" ? 0 : 1;
  const sources = [...queues.values()].sort(
    (a, b) => rank(a) - rank(b) || a.machine_id.localeCompare(b.machine_id),
  );
  kids.push(...sources.map((source) => sourceCard(source, now)));
  const covered = new Set(sources.map((source) => source.machine_id));
  const missing = [...machines.keys()].filter((id) => !covered.has(id)).sort();
  if (sources.length) kids.push(statsCard(state));
  const ended = state.recent.filter((job) => job.ended_at !== null || job.outcome === "left");
  if (ended.length) {
    kids.push(card("最近のジョブ", "", h("ul", { class: "rls" }, ...ended.map(recentLine))));
  }
  if (missing.length) {
    kids.push(
      card(
        "行列が見えないマシン",
        "",
        h(
          "ul",
          { class: "list" },
          ...missing.map((id) =>
            h(
              "li",
              { class: "li li-miss", "data-key": id },
              h("span", { class: "nm mono", text: id }),
              h("span", { class: "ds", text: missingReason(id, now) }),
            ),
          ),
        ),
      ),
    );
  }
  return kids;
}
