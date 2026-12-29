import type { SessionRow, SubagentInfo } from "../shared/envelope.js";
import {
  type BoardSummary,
  lastActivityAt,
  subagentWait,
  subagentWorking,
} from "../shared/status.js";
import type { T3ThreadRow } from "../shared/t3.js";
import { type Child, h } from "./dom.js";
import { ATT, toolName } from "./labels.js";
import {
  type View,
  instructionOf,
  joined,
  localMachines,
  machines,
  online,
  projectName,
  projectOf,
  runningAgents,
  runs,
  sessions,
  stateOf,
  t3ProjectName,
  titleOf,
  view,
  waitAt,
} from "./model.js";
import {
  backgroundPhrase,
  card,
  lostBar,
  machineLine,
  modelLabel,
  pullTag,
  runLength,
  runLine,
  toolPhrase,
  waitPhrase,
} from "./parts.js";
import { threadRow } from "./t3.js";
import { ageSpan } from "./time.js";

export type Grouping = "machine" | "project";
const FINISHED_SHOWN = 5;

interface Group {
  key: string;
  name: string;
  rows: SessionRow[];
  threads: T3ThreadRow[];
}

function cell(label: string, cls: string, ...kids: Child[]): HTMLSpanElement {
  return h(
    "span",
    { class: `ag-c ${cls}` },
    h("span", { class: "ag-cl", "data-own": label === "前回", text: label }),
    ...kids,
  );
}

function startCell(s: SessionRow, v: View): HTMLSpanElement {
  if (s.run && !v.unconf && v.kind !== "stale") {
    const suffix = s.run.start_basis === "observed" ? "以上" : "";
    return cell("開始から", "ag-run", ageSpan(s.run.started_at, { full: true, suffix }));
  }
  if (v.kind === "idle" && s.last_run) {
    return cell("前回", "ag-run is-past", h("span", { text: runLength(s.last_run) }));
  }
  return cell("開始から", "ag-run is-past", h("span", { text: "—" }));
}

function doing(s: SessionRow, v: View): Child[] {
  const parts: string[] = [];
  if (v.att) parts.push(waitPhrase(s));
  else if (v.kind === "running" || v.kind === "quiet") {
    parts.push(toolPhrase(s.last_tool, s.last_tool_phase));
  }
  const background = backgroundPhrase(s);
  if (background) parts.push(`裏で継続: ${background}`);
  const instruction = instructionOf(s);
  if (instruction) parts.push(`指示「${instruction}」`);
  return [h("span", { class: v.lab, text: v.label }), parts.filter(Boolean).join(" · ")];
}

function subagentRow(s: SessionRow, agent: SubagentInfo, now: number): HTMLLIElement {
  const works = subagentWorking(s, agent, online(s, now), now);
  const waits = online(s, now) ? subagentWait(s, agent) : null;
  const seen = agent.last_event_at ?? agent.started_at;
  return h(
    "li",
    { class: "ag ag-sub", "data-key": agent.agent_id },
    h("span", { class: `mk ${works ? "mk-run" : waits ? "mk-att" : "mk-unk"}` }),
    h(
      "span",
      { class: "ag-b" },
      h("span", { class: "ag-t", text: agent.agent_type }),
      h("span", {
        class: "ag-n",
        text: [
          "サブエージェント",
          waits ? ATT[waits.kind] : works ? "" : "更新なし",
          agent.last_tool ? `直前のツール ${toolName(agent.last_tool)}` : "",
        ]
          .filter(Boolean)
          .join(" · "),
      }),
    ),
    cell(
      "開始から",
      "ag-run",
      agent.started_at ? ageSpan(agent.started_at, { full: true }) : h("span", { text: "—" }),
    ),
    cell(
      "最後の動き",
      "ag-seen",
      seen ? ageSpan(seen, { strong: !works && !waits, suffix: "前" }) : h("span", { text: "—" }),
    ),
  );
}

function sessionRow(
  s: SessionRow,
  now: number,
  grouping: Grouping | null,
  children: Map<string, SessionRow[]>,
): HTMLLIElement {
  const v = view(s, now);
  const wait = v.att && !v.unconf;
  const meta: string[] = [];
  if (grouping !== "project") meta.push(projectName(s));
  if (grouping !== "machine") meta.push(s.machine_id);
  meta.push(s.model ?? modelLabel(s));
  if (s.repo?.branch) meta.push(s.repo.branch);
  const pull = pullTag(s);
  const button = h(
    "button",
    {
      class: `ag${wait ? " is-att" : ""}${v.dim ? " is-dim" : ""}`,
      "data-sel": s.session_id,
      type: "button",
    },
    h("span", { class: v.mk }),
    h(
      "span",
      { class: "ag-b" },
      h("span", { class: "ag-t", text: titleOf(s) }),
      h("span", { class: "ag-n" }, ...doing(s, v)),
      h("span", { class: "ag-m" }, meta.join(" · "), pull ? " · " : null, pull),
    ),
    wait
      ? cell("待ち時間", "ag-run", ageSpan(waitAt(s), { full: true, strong: true }))
      : startCell(s, v),
    cell(
      "最後の動き",
      "ag-seen",
      ageSpan(lastActivityAt(s), { strong: v.kind === "quiet", suffix: "前" }),
    ),
  );
  const agents = s.lifecycle === "active" ? runningAgents(s) : [];
  const nested = children.get(s.session_id) ?? [];
  const kids =
    agents.length || nested.length
      ? h(
          "ul",
          { class: "ag-kids" },
          ...agents.map((agent) => subagentRow(s, agent, now)),
          ...nested.map((child) => sessionRow(child, now, grouping, children)),
        )
      : null;
  return h("li", { "data-key": s.session_id }, button, kids);
}

// Sessions started from another session's shell sit under that session. A loop in the reported
// parents would hide its members, so such rows stay at the top level.
function nest(rows: SessionRow[]): { children: Map<string, SessionRow[]>; top: SessionRow[] } {
  const byId = new Map(rows.map((row) => [row.session_id, row]));
  const rooted = (row: SessionRow): boolean => {
    const seen = new Set<string>();
    let at: SessionRow | undefined = row;
    while (at) {
      if (seen.has(at.session_id)) return false;
      seen.add(at.session_id);
      at = at.parent_session_id ? byId.get(at.parent_session_id) : undefined;
    }
    return true;
  };
  const children = new Map<string, SessionRow[]>();
  const top: SessionRow[] = [];
  for (const row of rows) {
    const parent = row.parent_session_id ? byId.get(row.parent_session_id) : undefined;
    if (!parent || !rooted(row)) {
      top.push(row);
      continue;
    }
    const list = children.get(parent.session_id) ?? [];
    list.push(row);
    children.set(parent.session_id, list);
  }
  return { children, top };
}

function groupRows(rows: SessionRow[], threads: T3ThreadRow[], grouping: Grouping): Group[] {
  const groups = new Map<string, Group>();
  for (const row of rows) {
    const project = projectOf(row);
    const key = grouping === "project" ? project.key : row.machine_id;
    const name = grouping === "project" ? projectName(row) : row.machine_id;
    const group = groups.get(key) ?? { key, name, rows: [], threads: [] };
    group.rows.push(row);
    groups.set(key, group);
  }
  for (const thread of threads) {
    const byRepo = grouping === "project" && thread.repo !== null;
    const name = grouping === "project" ? t3ProjectName(thread) : thread.machine_id;
    const key = byRepo
      ? projectOf({ cwd: thread.cwd ?? "", repo: thread.repo }).key
      : grouping === "project"
        ? `t3 ${name}`
        : name;
    const group = groups.get(key) ?? { key, name, rows: [], threads: [] };
    group.threads.push(thread);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function headline(sum: BoardSummary, unconfirmedWaits: number): HTMLElement {
  const where = h("p", { class: "hero-w" });
  const ids = sum.machines.map((m) => m.machine_id);
  if (ids.some((id) => localMachines.has(id))) {
    let local = 0;
    for (const m of sum.machines) if (localMachines.has(m.machine_id)) local += m.working;
    where.append(`手元 ${local} · リモート ${sum.working - local}`);
  } else {
    const busy = sum.machines.filter((m) => m.working);
    if (busy.length) where.append(busy.map((m) => `${m.machine_id} ${m.working}`).join(" · "));
    if (ids.length > 1) {
      where.append(
        busy.length ? "　" : "",
        h("button", {
          class: "linkish",
          "data-goto": "ov-machines",
          text: "手元のマシンを選ぶ",
          type: "button",
        }),
      );
    }
  }
  const counts = h("dl", { class: "hero-c" });
  const add = (label: string, n: number, cls = "") => {
    if (!n && label !== "対応待ち") return;
    counts.append(h("div", { class: cls }, h("dt", { text: label }), h("dd", { text: String(n) })));
  };
  add("対応待ち", sum.waiting, sum.waiting ? "is-att" : "");
  add("更新なし", sum.quiet);
  add("アイドル", sum.idle);
  add("状態不明", sum.unknown);
  add(unconfirmedWaits ? `未確認（うち待ち ${unconfirmedWaits}）` : "未確認", sum.unconfirmed);
  add("1日以上更新なし", sum.stale);
  return h(
    "section",
    { "aria-label": "いまの稼働数", class: "hero" },
    h(
      "div",
      { class: "hero-n" },
      h("h2", { text: "動いているエージェント" }),
      h("p", { class: "hero-v" }, h("b", { text: String(sum.working) })),
      sum.working_subagents || sum.working_threads
        ? h("p", {
            class: "hero-s",
            text: [
              `セッション\u00a0${sum.working_main}`,
              sum.working_subagents ? `サブエージェント\u00a0${sum.working_subagents}` : "",
              sum.working_threads ? `T3\u00a0Codeのみ\u00a0${sum.working_threads}` : "",
            ]
              .filter(Boolean)
              .join(" · "),
          })
        : null,
      where.childNodes.length ? where : null,
    ),
    counts,
  );
}

function empty(): HTMLElement {
  return h(
    "div",
    { class: "empty card" },
    h("h2", { class: "ov-h", text: "まだどのマシンからも報告がありません" }),
    h("p", {
      text: "マシンのsenderが最初のハートビートを送ると、ここにエージェントが並びます。",
    }),
    h(
      "p",
      null,
      "マシンにフックの設定を入れてから、そのマシンで ",
      h("code", { text: "just doctor" }),
      " を実行してください。フックの有無、未送信の件数、最後に送信できた時刻を確認できます。",
    ),
  );
}

export function renderOverview(
  sum: BoardSummary,
  waiting: SessionRow[],
  now: number,
  grouping: Grouping,
  staleOpen: boolean,
): Child[] {
  if (!machines.size) return [lostBar(), empty()];
  const unconfirmedWaits = waiting.filter((s) => stateOf(s, now) === "unconfirmed").length;
  const waits = waiting.filter((s) => stateOf(s, now) === "waiting");
  const kids: Child[] = [lostBar(), headline(sum, unconfirmedWaits)];
  const none = new Map<string, SessionRow[]>();
  const columns = (first: string) =>
    h(
      "p",
      { "aria-hidden": "true", class: "ag-h" },
      h("span", { text: first }),
      h("span", { text: "最後の動き" }),
    );

  const { sessions: rows, threads } = joined(now);
  const threadWaits = threads.filter((thread) => thread.state === "waiting");
  const threadRuns = threads.filter((thread) => thread.state === "running");
  if (waits.length + threadWaits.length) {
    kids.push(
      card(
        "対応待ち",
        "",
        columns("待ち時間"),
        h(
          "ul",
          { class: "ags" },
          ...waits.map((s) => sessionRow(s, now, null, none)),
          ...threadWaits.map((thread) =>
            threadRow(thread, now, { machine: true, project: true, source: true, waits: true }),
          ),
        ),
      ),
    );
  }

  const active: SessionRow[] = [];
  const stale: SessionRow[] = [];
  for (const s of rows) {
    if (s.lifecycle !== "active") continue;
    const state = stateOf(s, now);
    if (state === "stale") stale.push(s);
    else if (state !== "waiting") active.push(s);
  }
  // The map keeps arrival order, so rows hold still while their state updates.
  const { children, top } = nest(active);
  const switcher = h(
    "span",
    { "aria-label": "まとめ方", class: "seg", role: "group" },
    ...(["project", "machine"] as const).map((g) =>
      h("button", {
        "aria-pressed": String(g === grouping),
        "data-group": g,
        text: g === "project" ? "プロジェクト別" : "マシン別",
        type: "button",
      }),
    ),
  );
  const list = card(
    "エージェント",
    "",
    active.length + threadRuns.length ? columns("開始から") : null,
    ...groupRows(top, threadRuns, grouping).map((group) =>
      h(
        "section",
        { class: "ag-g", "data-key": group.key },
        h("h4", { class: "mono", text: group.name }),
        h(
          "ul",
          { class: "ags" },
          ...group.rows.map((s) => sessionRow(s, now, grouping, children)),
          ...group.threads.map((thread) =>
            threadRow(thread, now, {
              machine: grouping !== "machine",
              project: grouping !== "project",
              source: true,
            }),
          ),
        ),
      ),
    ),
    active.length + threadRuns.length
      ? null
      : h("p", { class: "zero", text: "進行中のセッションはありません。" }),
    stale.length
      ? h("button", {
          "aria-expanded": String(staleOpen),
          class: "linkish ag-stale",
          "data-stale": "1",
          text: `1日以上更新なし ${stale.length}件${staleOpen ? "を隠す" : "を表示"}`,
          type: "button",
        })
      : null,
    stale.length && staleOpen
      ? h("ul", { class: "ags" }, ...stale.map((s) => sessionRow(s, now, null, none)))
      : null,
  );
  list.querySelector("h3")?.append(switcher);
  kids.push(list);

  const finished = [...runs.values()]
    .sort((a, b) => b.ended_at.localeCompare(a.ended_at))
    .slice(0, FINISHED_SHOWN);
  if (finished.length) {
    const done = card(
      "最近終わった実行",
      "",
      h("ul", { class: "rls" }, ...finished.map((run) => runLine(run, true))),
    );
    done.querySelector("h3")?.append(
      h("button", {
        class: "linkish",
        "data-nav": "history",
        text: "履歴を見る",
        type: "button",
      }),
    );
    kids.push(done);
  }

  const machineBlock = card(
    "マシン",
    "",
    h("ul", { class: "list" }, ...[...machines.values()].map((m) => machineLine(m, sum, now))),
  );
  machineBlock.id = "ov-machines";
  kids.push(machineBlock);
  return kids;
}
