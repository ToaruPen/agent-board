import type { T3ThreadRow } from "../shared/t3.js";
import type { ThreadSpec } from "./dialogue.js";
import { type Child, h } from "./dom.js";
import { T3_MARKER, T3_STATE } from "./labels.js";
import {
  machines,
  sessions,
  t3Fresh,
  t3Key,
  t3ProjectName,
  t3Sources,
  t3Threads,
  titleOf,
} from "./model.js";
import { card, lostBar } from "./parts.js";
import { ageSpan } from "./time.js";

export const T3_START_ID = "t3-start";

// Kept as one node, like every composer, so the choice survives live updates.
const target = h("select", { "aria-label": "開始する場所" });
target.required = true;
let targetSig = "";
let placeLost = false;

function targets(now: number): [string, string][] {
  const found: [string, string][] = [];
  for (const source of t3Sources.values()) {
    if (!t3Fresh(source.machine_id, now)) continue;
    for (const project of source.projects) {
      found.push([
        JSON.stringify([source.machine_id, project.project_id]),
        `${project.name} · ${source.machine_id}`,
      ]);
    }
  }
  return found.sort((a, b) => a[1].localeCompare(b[1]));
}

export function canStart(now: number): boolean {
  const list = targets(now);
  const sig = JSON.stringify(list);
  if (sig !== targetSig) {
    targetSig = sig;
    const chosen = target.value;
    const kept = list.some(([value]) => value === chosen);
    // A draft may be meant for the place that just went. Nothing takes over from it by itself.
    if (chosen && !kept) placeLost = true;
    const only = list.length === 1 && !placeLost ? list[0]?.[0] : undefined;
    target.replaceChildren(
      h("option", { text: "開始する場所を選ぶ", value: "" }),
      ...list.map(([value, text]) => h("option", { text, value })),
    );
    target.value = kept ? chosen : (only ?? "");
  }
  return list.length > 0;
}

export const startSpec: ThreadSpec = {
  empty: null,
  extra: target,
  id: T3_START_ID,
  payload: (body) => {
    const [machine_id, project_id] = JSON.parse(target.value) as [string, string];
    return { body, machine_id, project_id };
  },
  placeholder: "エージェントへの指示",
  postPath: "/api/t3/start",
  readPath: "/api/t3/starts",
  send: "開始",
  title: "新しいスレッドを始める",
};

// Text sent now would become the answer to a question that this board does not show.
export function takesInstruction(thread: T3ThreadRow, now: number): boolean {
  return thread.state !== "waiting" || !t3Fresh(thread.machine_id, now);
}

export function t3ThreadSpec(thread: T3ThreadRow): ThreadSpec {
  const path = `/api/t3/messages?machine=${encodeURIComponent(thread.machine_id)}&thread=${encodeURIComponent(thread.thread_id)}`;
  return {
    empty: "このボードから送ったメッセージはまだありません。",
    id: t3Key(thread.machine_id, thread.thread_id),
    payload: (body) => ({ body }),
    postPath: path,
    readPath: path,
    send: "送信",
    title: "指示を送る",
  };
}

function marker(thread: T3ThreadRow, fresh: boolean): string {
  return fresh ? `mk ${T3_MARKER[thread.state]}` : "mk mk-unk";
}
function stateText(thread: T3ThreadRow, fresh: boolean): string {
  return `${fresh ? "" : "未確認・"}${T3_STATE[thread.state]}`;
}
function tone(thread: T3ThreadRow, fresh: boolean): string {
  if (!fresh) return "lab lab-muted";
  if (thread.state === "waiting") return "lab lab-amber";
  return thread.state === "failed" ? "lab lab-red" : "lab";
}

export function threadRow(
  thread: T3ThreadRow,
  now: number,
  options: { machine: boolean; project: boolean; source: boolean; waits?: boolean },
): HTMLLIElement {
  const fresh = t3Fresh(thread.machine_id, now);
  const meta = [
    options.project ? t3ProjectName(thread) : "",
    options.machine ? thread.machine_id : "",
    thread.model ?? thread.provider,
    thread.repo?.branch ?? "",
  ].filter(Boolean);
  const live = fresh && (thread.state === "running" || thread.state === "waiting");
  const since = live ? (options.waits ? thread.waiting_since : thread.running_since) : null;
  return h(
    "li",
    { "data-key": t3Key(thread.machine_id, thread.thread_id) },
    h(
      "button",
      {
        class: `ag${live && thread.state === "waiting" ? " is-att" : ""}`,
        "data-t3": t3Key(thread.machine_id, thread.thread_id),
        type: "button",
      },
      h("span", { class: marker(thread, fresh) }),
      h(
        "span",
        { class: "ag-b" },
        h("span", { class: "ag-t", text: thread.title || "タイトルなし" }),
        h(
          "span",
          { class: "ag-n" },
          h("span", { class: tone(thread, fresh), text: stateText(thread, fresh) }),
          options.source ? "T3 Codeからの報告のみ" : null,
        ),
        h("span", { class: "ag-m", text: meta.join(" · ") }),
      ),
      h(
        "span",
        { class: `ag-c ag-run${since ? "" : " is-past"}` },
        h("span", { class: "ag-cl", text: options.waits ? "待ち時間" : "開始から" }),
        since ? ageSpan(since, { full: true, suffix: "以上" }) : h("span", { text: "—" }),
      ),
      h(
        "span",
        { class: "ag-c ag-seen" },
        h("span", { class: "ag-cl", text: "最後の動き" }),
        ageSpan(thread.updated_at, { suffix: "前" }),
      ),
    ),
  );
}

const RANK: Record<T3ThreadRow["state"], number> = {
  failed: 2,
  idle: 2,
  running: 1,
  unknown: 2,
  waiting: 0,
};

export function renderT3Top(now: number): Child[] {
  const kids: Child[] = [lostBar(), h("h2", { class: "ov-h", text: "T3 Code" })];
  if (![...t3Sources.values()].some((source) => source.status === "ok")) {
    kids.push(
      h(
        "div",
        { class: "empty card" },
        h("p", null, h("b", { text: "T3 Codeとつながっているマシンはまだありません。" })),
        h(
          "p",
          null,
          "T3 Codeが動いているマシンの ",
          h("code", { text: "~/.agent-board/config.json" }),
          " に ",
          h("code", { text: '"t3_enabled": true' }),
          " を加えてsenderを再起動すると、スレッドの一覧が表示され、ここから指示を送れます。",
        ),
      ),
    );
  }
  return kids;
}

export function renderT3Bottom(now: number, settledOpen: boolean): Child[] {
  const open: T3ThreadRow[] = [];
  const settled: T3ThreadRow[] = [];
  for (const thread of t3Threads.values()) (thread.settled ? settled : open).push(thread);
  const byRecent = (a: T3ThreadRow, b: T3ThreadRow) =>
    RANK[a.state] - RANK[b.state] || b.updated_at.localeCompare(a.updated_at);
  open.sort(byRecent);
  settled.sort(byRecent);
  const list = (threads: T3ThreadRow[]) =>
    h(
      "ul",
      { class: "ags" },
      ...threads.map((thread) =>
        threadRow(thread, now, { machine: true, project: true, source: false }),
      ),
    );
  const problems = [...t3Sources.values()].filter(
    (source) => source.status !== "disabled" && !t3Fresh(source.machine_id, now),
  );
  if (!open.length && !settled.length && !problems.length) return [];
  return [
    card(
      "スレッド",
      "",
      open.length
        ? h(
            "p",
            { "aria-hidden": "true", class: "ag-h" },
            h("span", { text: "開始から" }),
            h("span", { text: "最後の動き" }),
          )
        : null,
      open.length
        ? list(open)
        : h("p", { class: "zero", text: "開いているスレッドはありません。" }),
      settled.length
        ? h("button", {
            "aria-expanded": String(settledOpen),
            class: "linkish ag-stale",
            "data-settled": "1",
            text: `片付いたスレッド ${settled.length}件${settledOpen ? "を隠す" : "を表示"}`,
            type: "button",
          })
        : null,
      settled.length && settledOpen ? list(settled) : null,
      ...problems.map((source) =>
        h("p", {
          class: "note",
          "data-key": source.machine_id,
          text: `${source.machine_id}: ${source.status === "unavailable" ? "T3 Codeに接続できません。起動しているか確認してください。" : "報告が止まっています。表示は最後に届いた状態です。"}`,
        }),
      ),
    ),
  ];
}

export function openLink(thread: T3ThreadRow | undefined): HTMLElement | null {
  if (!thread?.link?.startsWith("https://app.t3.codes/")) return null;
  return h("a", {
    class: "open-t3",
    href: thread.link,
    rel: "noreferrer",
    target: "_blank",
    text: "T3 Codeで開く",
  });
}

export function renderThreadTop(thread: T3ThreadRow, now: number): Child[] {
  const fresh = t3Fresh(thread.machine_id, now);
  const linked = [...sessions.values()].filter(
    (s) => s.machine_id === thread.machine_id && s.t3_thread_id === thread.thread_id,
  );
  const live = fresh && (thread.state === "running" || thread.state === "waiting");
  const since = !live
    ? null
    : thread.state === "waiting"
      ? thread.waiting_since
      : thread.running_since;
  const hint = !machines.has(thread.machine_id)
    ? ""
    : !fresh
      ? "マシンかT3 Codeに接続できていません。送った指示は、24時間以内につながれば届きます。"
      : thread.state === "running"
        ? "作業中です。送った指示は割り込まず、次のターンとして届きます。"
        : thread.state === "waiting"
          ? "質問への回答を待っています。T3 Codeで開いて回答してください。回答が済むと、ここから次の指示を送れます。"
          : "";
  return [
    lostBar(),
    h(
      "div",
      { class: "d-head card" },
      h(
        "p",
        { class: "crumb" },
        h("span", { class: "mono", text: t3ProjectName(thread) }),
        h("span", { class: "sep", text: "/" }),
        [thread.machine_id, thread.model ?? thread.provider, thread.repo?.branch]
          .filter(Boolean)
          .join(" · "),
      ),
      h("h2", { class: "d-title", text: thread.title || "タイトルなし" }),
      h(
        "p",
        { class: "d-state" },
        h("span", { class: marker(thread, fresh) }),
        h("span", {
          class: `d-label${live && thread.state === "waiting" ? " tag" : ""}`,
          text: stateText(thread, fresh),
        }),
        h(
          "span",
          { class: "d-when" },
          since
            ? ageSpan(since, { full: true, suffix: "以上" })
            : ageSpan(thread.updated_at, { full: true, suffix: "前に更新" }),
        ),
        openLink(thread),
      ),
      hint ? h("p", { class: "note", text: hint }) : null,
      linked.length
        ? h(
            "p",
            { class: "d-bg" },
            "このスレッドのセッション: ",
            ...linked.slice(0, 3).flatMap((s, i) => [
              i ? "、" : null,
              h("button", {
                class: "linkish",
                "data-sel": s.session_id,
                text: titleOf(s),
                type: "button",
              }),
            ]),
          )
        : null,
    ),
  ];
}
