import type { SessionRow, StoredEvent, SubagentInfo } from "../shared/envelope.js";
import { MESSAGE_LIMIT, PROMPT_LIMIT, TITLE_LIMIT } from "../shared/limits.js";
import { PERF } from "../shared/perf.js";
import {
  QUIET_MS,
  T3_WAIT_EVENT,
  inT3Thread,
  lastActivityAt,
  subagentWait,
  subagentWorking,
} from "../shared/status.js";
import { type Child, h } from "./dom.js";
import { ATT, CALL, CALL_WAS, GLOSS, toolName } from "./labels.js";
import {
  events,
  type View,
  clipped,
  eventsFailed,
  instructionOf,
  machines,
  online,
  projectName,
  projectOf,
  pullFor,
  requestOf,
  runningAgents,
  runs,
  sessions,
  shown,
  t3Key,
  t3Threads,
  titleOf,
  view,
} from "./model.js";
import {
  backgroundPhrase,
  blk,
  checksPhrase,
  lostBar,
  modelLabel,
  runLength,
  runLine,
  waitPhrase,
} from "./parts.js";
import { openLink } from "./t3.js";
import { ageSpan, clock, fmtFull, secs, shortClock } from "./time.js";

export const EVENTS_SHOWN = 12;
const RUNS_SHOWN = 8;
const STOPPED_SHOWN = 5;

function textBlock(title: string, text: string, limit: number, emptyCopy: string): HTMLElement {
  if (!text) return blk(title, "", h("p", { class: "txt none", text: emptyCopy }));
  const p = h("p", { class: "txt", text: shown(text, limit) });
  if (clipped(text, limit)) {
    p.append(h("span", { class: "clip", text: `保存時に${limit}文字で切られています。` }));
  }
  return blk(title, "", p);
}

function fact(dl: HTMLElement, k: string, ...kids: Child[]): void {
  dl.append(h("dt", { text: k }), h("dd", null, ...kids));
}

function jump(s: SessionRow): HTMLElement {
  return h("button", {
    class: "linkish",
    "data-sel": s.session_id,
    text: titleOf(s),
    type: "button",
  });
}

function callBox(s: SessionRow, v: View): HTMLElement | null {
  if (s.attention === "none" || s.lifecycle !== "active") return null;
  const ev = s.attention_evidence;
  const dl = h("dl");
  fact(dl, "待っている内容", waitPhrase(s));
  if (ev) fact(dl, "根拠", `${GLOSS[ev.event_name] ?? ev.event_name}　${clock(ev.at)}`);
  const inThread = ev?.event_name === T3_WAIT_EVENT;
  const question = !inThread && s.attention === "needs_input" && s.last_message;
  return h(
    "div",
    { class: `call${v.unconf ? " is-unconf" : ""}` },
    h("p", { class: "call-h", text: v.unconf ? CALL_WAS[s.attention] : CALL[s.attention] }),
    dl,
    h("p", {
      class: "call-foot",
      text: inThread
        ? "質問の内容はT3 Codeで確認して、そこで回答してください。"
        : `${question ? "質問の内容は「最後の応答」にあることがあります。" : ""}このボードからは応答できません。${s.machine_id} の端末で応答してください。`,
    }),
    inThread && s.t3_thread_id
      ? openLink(t3Threads.get(t3Key(s.machine_id, s.t3_thread_id)))
      : null,
  );
}

function notes(s: SessionRow, v: View): Child[] {
  const m = machines.get(s.machine_id);
  if (v.unconf) {
    return [
      h(
        "p",
        { class: "note is-red" },
        h("span", { class: "mono", text: s.machine_id }),
        m
          ? h("span", null, " からのハートビートが ", ageSpan(m.last_heartbeat_at, { full: true }))
          : " からのハートビートが",
        " 届いていません。下の内容は、最後に届いた状態です。",
      ),
    ];
  }
  if (v.kind === "quiet" || v.kind === "stale") {
    return [
      h("p", {
        class: "note",
        text:
          v.kind === "quiet"
            ? `${QUIET_MS / 60_000}分以上イベントが届いていません。時間のかかるツール実行か、止まっているかは、このデータからは区別できません。`
            : "1日以上イベントが届いていません。終了の通知が届かないまま閉じられた可能性があります。",
      }),
    ];
  }
  return [];
}

function tiles(s: SessionRow, v: View, now: number): HTMLElement {
  const dl = h("dl", { class: "dims" });
  const tile = (k: string, val: Child, sub: Child) =>
    dl.append(
      h(
        "div",
        { class: "dim" },
        h("dt", { text: k }),
        h("dd", null, val, sub ? h("span", { class: "raw" }, sub) : null),
      ),
    );
  if (s.run && s.lifecycle === "active") {
    const observed = s.run.start_basis === "observed";
    tile(
      "この実行の開始から",
      ageSpan(s.run.started_at, { full: true, suffix: observed ? "以上" : "" }),
      `${shortClock(s.run.started_at)} ${observed ? "に最初の動きを確認" : "開始"}`,
    );
  } else if (s.last_run) {
    tile("前回の実行", runLength(s.last_run), `${shortClock(s.last_run.ended_at)} 終了`);
  }
  tile(
    "最後の動き",
    ageSpan(lastActivityAt(s), { full: true, suffix: "前" }),
    clock(lastActivityAt(s)),
  );
  if (s.last_tool) {
    const started = s.last_tool_phase === "started" && (v.kind === "running" || v.kind === "quiet");
    tile(started ? "実行中のツール" : "直前のツール", toolName(s.last_tool), null);
  }
  const working = s.subagents.filter((a) => subagentWorking(s, a, online(s, now), now)).length;
  if (working) tile("サブエージェント", `${working} が作業中`, null);
  return dl;
}

export function renderDetailTop(s: SessionRow, now: number): Child[] {
  const v = view(s, now);
  const title = h("h2", { class: "d-title", text: titleOf(s) });
  if (!s.title) title.append(h("span", { class: "sid mono", text: s.session_id.slice(0, 8) }));
  const tone =
    v.att && !v.unconf
      ? " tag"
      : v.att
        ? " is-amber"
        : v.kind === "failed"
          ? " is-red"
          : v.dim
            ? " is-muted"
            : "";
  // The tiles below already give both times of a running or idle session.
  const timed = v.kind !== "running" && v.kind !== "idle";
  const background = backgroundPhrase(s);
  const instruction = instructionOf(s);
  const texts: Child[] = [];
  if (instruction) texts.push(textBlock("いまの指示", instruction, PROMPT_LIMIT, ""));
  texts.push(
    textBlock("最後の応答", s.last_message, MESSAGE_LIMIT, "応答はまだ記録されていません。"),
  );
  const request = requestOf(s);
  if (request) texts.unshift(textBlock("依頼", request, PROMPT_LIMIT, ""));
  return [
    lostBar(),
    h(
      "div",
      { class: "d-head card" },
      h(
        "p",
        { class: "crumb" },
        h("span", { class: "mono", text: projectName(s) }),
        h("span", { class: "sep", text: "/" }),
        `${s.machine_id} · ${modelLabel(s)}`,
      ),
      title,
      h(
        "p",
        { class: "d-state" },
        h("span", { class: v.mk }),
        h("span", { class: `d-label${tone}`, text: v.label }),
        timed || v.unconf
          ? h("span", { class: "d-when" }, ageSpan(v.age.at, { full: true, suffix: v.age.suffix }))
          : null,
      ),
      callBox(s, v),
      ...notes(s, v),
      tiles(s, v, now),
      background
        ? h("p", {
            class: "d-bg",
            text: `裏で継続中: ${background}。エージェントの数には含めません。`,
          })
        : null,
    ),
    h("div", { class: "card" }, ...texts),
    threadHint(s),
  ];
}

// Instructions for a session inside a T3 Code thread go to the thread, which the reader picks.
export function sendsToThread(s: SessionRow): boolean {
  return inT3Thread(s) && Boolean(machines.get(s.machine_id)?.features?.includes("t3"));
}

function threadHint(s: SessionRow): HTMLElement | null {
  // While T3 Code asks something, the box at the top says where to answer.
  if (!sendsToThread(s) || s.attention_evidence?.event_name === T3_WAIT_EVENT) return null;
  const key = s.t3_thread_id ? t3Key(s.machine_id, s.t3_thread_id) : "";
  const thread = t3Threads.get(key);
  return h(
    "section",
    { class: "blk card" },
    h("h3", { text: "指示を送る" }),
    h(
      "p",
      { class: "zero" },
      "T3 Codeのスレッドの中で動いています。",
      ...(thread
        ? [
            "指示はスレッドから送ります: ",
            h("button", {
              class: "linkish",
              "data-t3": key,
              text: thread.title || "タイトルなし",
              type: "button",
            }),
          ]
        : ["指示はT3 Codeから送ってください。"]),
    ),
  );
}

function subagentLine(s: SessionRow, a: SubagentInfo, now: number): HTMLLIElement {
  const works = subagentWorking(s, a, online(s, now), now);
  const waits = online(s, now) ? subagentWait(s, a) : null;
  const running = a.status === "running";
  const status = h("span", { class: "st" });
  if (!running) {
    const length =
      a.started_at && a.stopped_at ? fmtFull(secs(Date.parse(a.stopped_at), a.started_at)) : "";
    status.append(
      a.stop_basis === "inferred" ? "停止（推定）" : "停止",
      length ? ` · ${length}` : "",
    );
  } else {
    status.append(waits ? ATT[waits.kind] : works ? "作業中" : "更新なし");
    const at = waits ? waits.at : works ? a.started_at : (a.last_event_at ?? a.started_at);
    if (at) status.append(" · ", ageSpan(at, { full: true }));
  }
  return h(
    "li",
    { class: `li li-sub${running ? "" : " is-stopped"}`, "data-key": a.agent_id },
    h("span", {
      class: `mk ${waits ? "mk-att" : works ? "mk-run" : running ? "mk-unk" : "mk-ended"}`,
    }),
    h("b", { text: a.agent_type }),
    h("span", { class: "id", text: a.last_tool ? toolName(a.last_tool) : "" }),
    status,
  );
}

function subagentBlock(s: SessionRow, now: number): HTMLElement | null {
  if (!s.subagents.length) return null;
  const running = runningAgents(s);
  const stopped = s.subagents.filter((a) => a.status !== "running");
  return blk(
    "サブエージェント",
    stopped.length > STOPPED_SHOWN ? `停止は新しい${STOPPED_SHOWN}件まで` : "",
    h(
      "ul",
      { class: "list" },
      ...[...running, ...stopped.slice(0, STOPPED_SHOWN)].map((a) => subagentLine(s, a, now)),
    ),
  );
}

function eventLine(e: StoredEvent, evidence: boolean): HTMLLIElement {
  const env = e.envelope;
  const d = h("span", { class: "d" });
  const about = [env.tool_name ? toolName(env.tool_name) : "", env.agent_type ?? ""].filter(
    Boolean,
  );
  d.append(about.join("　"));
  if (env.pulse_count && env.pulse_count > 1) d.append(` ×${env.pulse_count}`);
  if (evidence) d.append(h("span", { class: "tag", text: "根拠" }));
  return h(
    "li",
    { class: "li li-ev", "data-key": env.event_id, title: env.event_name },
    h("span", { class: "t", text: clock(env.occurred_at) }),
    h("span", { text: GLOSS[env.event_name] ?? env.event_name }),
    d,
  );
}

function eventBlock(s: SessionRow): HTMLElement {
  const loaded = events.get(s.session_id);
  const evs = loaded ? [...loaded].reverse().slice(0, EVENTS_SHOWN) : [];
  const raisedBy = s.attention !== "none" ? s.attention_evidence?.event_name : undefined;
  const evidence = evs.find((e) => e.envelope.event_name === raisedBy);
  const zero = !loaded
    ? "読み込んでいます。"
    : eventsFailed.has(s.session_id)
      ? "イベントを読み込めませんでした。"
      : "保存されているイベントはありません。";
  return blk(
    "最近のイベント",
    `新しい${EVENTS_SHOWN}件。${PERF.eventRetentionDays}日で消えます`,
    evs.length
      ? h("ul", { class: "list" }, ...evs.map((e) => eventLine(e, e === evidence)))
      : h("p", { class: "zero", text: zero }),
  );
}

function infoBlock(s: SessionRow): HTMLElement {
  const info = h("dl", { class: "facts" });
  const pull = pullFor(s);
  if (pull) {
    const base = `https://github.com/${pull.repo}`;
    fact(
      info,
      "PR",
      h("a", {
        href: `${base}/pull/${pull.number}`,
        rel: "noreferrer",
        target: "_blank",
        text: `#${pull.number} ${pull.title}`,
      }),
      `　${checksPhrase(pull)}　`,
      ageSpan(pull.checked_at, { suffix: "前に確認" }),
    );
    if (pull.issues.length) {
      fact(
        info,
        "関連Issue",
        ...pull.issues.flatMap((n) => [
          h("a", {
            href: `${base}/issues/${n}`,
            rel: "noreferrer",
            target: "_blank",
            text: `#${n}`,
          }),
          " ",
        ]),
      );
    }
  }
  const parent = s.parent_session_id ? sessions.get(s.parent_session_id) : undefined;
  if (s.parent_session_id) {
    fact(
      info,
      "起動元",
      parent ? jump(parent) : h("span", { class: "mono", text: s.parent_session_id }),
      "　起動時の環境変数から推定",
    );
  }
  const children = [...sessions.values()].filter((x) => x.parent_session_id === s.session_id);
  if (children.length) {
    fact(info, "起動した先", ...children.flatMap((child) => [jump(child), h("br")]));
  }
  const basis = projectOf(s).basis;
  fact(
    info,
    "プロジェクト",
    s.repo?.slug ?? projectName(s),
    basis === "path" ? "　フォルダ名から推定" : "",
  );
  if (s.repo?.branch) {
    fact(
      info,
      "ブランチ",
      h("span", { class: "mono", text: s.repo.branch }),
      s.repo.worktree ? "　worktree" : "",
    );
  }
  fact(info, "作業ディレクトリ", h("span", { class: "mono", text: s.cwd || "報告なし" }));
  if (s.t3_thread_id) {
    const key = t3Key(s.machine_id, s.t3_thread_id);
    const thread = t3Threads.get(key);
    fact(
      info,
      "T3 Code",
      thread
        ? h("button", { class: "linkish", "data-t3": key, text: thread.title, type: "button" })
        : h("span", { class: "mono", text: s.t3_thread_id }),
      openLink(thread),
    );
  }
  fact(
    info,
    "セッションID",
    h("span", { class: "mono", text: s.session_id }),
    h("button", { class: "copy", "data-copy": s.session_id, text: "コピー", type: "button" }),
  );
  fact(info, "ツールイベント", `${s.tool_pulses}件（開始と完了を別々に数えます）`);
  if (s.dropped_tool_events) {
    fact(
      info,
      "取りこぼし",
      `senderが${s.dropped_tool_events}件を送れませんでした。上の数は下限です。`,
    );
  }
  return blk("セッション情報", "", info);
}

export function renderDetailBottom(s: SessionRow, now: number): Child[] {
  const past = [...runs.values()]
    .filter((run) => run.session_id === s.session_id)
    .sort((a, b) => b.ended_at.localeCompare(a.ended_at))
    .slice(0, RUNS_SHOWN);
  return [
    h(
      "div",
      { class: "card" },
      subagentBlock(s, now),
      past.length
        ? blk(
            "これまでの実行",
            `新しい${RUNS_SHOWN}件まで`,
            h("ul", { class: "rls" }, ...past.map((run) => runLine(run, false))),
          )
        : null,
      eventBlock(s),
      infoBlock(s),
    ),
  ];
}
