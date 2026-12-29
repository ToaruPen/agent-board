import type { MachineRow, PullRequestRow, RunRow, SessionRow } from "../shared/envelope.js";
import { type BoardSummary, T3_WAIT_EVENT } from "../shared/status.js";
import { type Child, h } from "./dom.js";
import { CLI, OUTCOME, taskLabel, toolName } from "./labels.js";
import {
  STALE_S,
  link,
  localMachines,
  machineState,
  machines,
  projectName,
  pullFor,
  queueTotals,
  titleOf,
  totalsPhrase,
} from "./model.js";
import { ageSpan, fmtFull, secs, shortClock } from "./time.js";

export function blk(title: string, sub: string, ...kids: Child[]): HTMLElement {
  const head = h("h3", null, title);
  if (sub) head.append(h("span", { class: "sub", text: sub }));
  return h("section", { class: "blk" }, head, ...kids);
}
export function card(title: string, sub: string, ...kids: Child[]): HTMLElement {
  const el = blk(title, sub, ...kids);
  el.classList.add("card");
  return el;
}

export function lostBar(): HTMLElement | null {
  if (link.conn !== "lost" || !link.lostAt) return null;
  return h(
    "p",
    { class: "lost-bar" },
    "ボードとの接続が切れています（",
    ageSpan(link.lostAt, { full: true, suffix: "前" }),
    "から）。表示は切断前の状態です。再接続を試みています。",
  );
}

export function toolPhrase(tool: string | null, phase: SessionRow["last_tool_phase"]): string {
  if (!tool) return "";
  return phase === "started" ? `${toolName(tool)} を実行中` : `直前のツール ${toolName(tool)}`;
}

export function waitPhrase(s: SessionRow): string {
  const tool = s.attention_evidence?.tool_name;
  const others = (s.waiters?.length ?? 1) - 1;
  const who =
    (s.attention_evidence?.agent_id ? "（サブエージェント）" : "") +
    (others > 0 ? `、ほか${others}件` : "");
  if (s.attention === "needs_approval")
    return `${tool ? `${toolName(tool)} の` : "ツールの"}実行${who}`;
  if (s.attention === "elicitation") return `MCPサーバーからの質問への回答${who}`;
  if (s.attention_evidence?.event_name === T3_WAIT_EVENT) return "T3 Codeでの質問への回答";
  if (tool === "ExitPlanMode") return `計画の承認${who}`;
  return `${tool ? "質問への回答" : "あなたの入力"}${who}`;
}

export function backgroundPhrase(s: SessionRow): string {
  return s.background_tasks.map((t) => `${taskLabel(t.type)} ${t.count}`).join("、");
}

export function modelLabel(s: Pick<SessionRow, "cli" | "model">): string {
  return s.model ? `${CLI[s.cli]} ${s.model}` : CLI[s.cli];
}

export function checksPhrase(pull: PullRequestRow): string {
  if (pull.state === "merged") return "マージ済み";
  if (pull.state === "closed") return "クローズ済み";
  const { failed, passed, pending } = pull.checks;
  if (failed) return `CI失敗 ${failed}`;
  if (pending) return "CI実行中";
  if (passed) return "CI成功";
  return pull.is_draft ? "ドラフト" : "オープン";
}

export function pullTag(s: SessionRow): HTMLElement | null {
  const pull = pullFor(s);
  if (!pull) return null;
  const bad = pull.state === "open" && pull.checks.failed > 0;
  return h(
    "span",
    { class: `pr${bad ? " is-bad" : ""}` },
    `PR #${pull.number} ${checksPhrase(pull)}`,
  );
}

export function runLength(run: RunRow): string {
  const text = fmtFull(secs(Date.parse(run.ended_at), run.started_at));
  return run.start_basis === "observed" ? `${text}以上` : text;
}

export function runLine(run: RunRow, withTitle: boolean): HTMLLIElement {
  const bad = run.outcome === "failed";
  const what = run.prompt || titleOf(run);
  return h(
    "li",
    { "data-key": run.run_id },
    h(
      "button",
      {
        class: "rl",
        "data-sel": withTitle ? run.session_id : null,
        disabled: !withTitle,
        type: "button",
      },
      h("span", { class: "rl-at", text: shortClock(run.ended_at) }),
      h(
        "span",
        { class: "rl-b" },
        h("span", { class: "rl-t", text: withTitle ? titleOf(run) : what }),
        withTitle
          ? h("span", { class: "rl-m", text: `${projectName(run)} · ${run.machine_id}` })
          : null,
      ),
      h("span", { class: `rl-o${bad ? " is-bad" : ""}`, text: OUTCOME[run.outcome] }),
      h("span", { class: "rl-d", text: runLength(run) }),
    ),
  );
}

function newestSender(): string {
  let best = "0";
  for (const m of machines.values()) {
    if (m.sender_version.localeCompare(best, undefined, { numeric: true }) > 0) {
      best = m.sender_version;
    }
  }
  return best;
}

export function machineLine(m: MachineRow, sum: BoardSummary, now: number): HTMLLIElement {
  const st = machineState(m, now);
  const newest = newestSender();
  const working = sum.machines.find((load) => load.machine_id === m.machine_id)?.working ?? 0;
  const ds = h("span", { class: "ds" });
  if (st === "silent") {
    ds.append(
      h(
        "span",
        { class: "bad" },
        "途絶 · ハートビートが",
        ageSpan(m.last_heartbeat_at, { full: true }),
        "届いていません",
      ),
      "。電源オフかsenderの停止です。",
    );
  } else {
    ds.append(h("b", { text: `稼働 ${working}` }));
    const queue = queueTotals(now, m.machine_id);
    if (queue) {
      ds.append(
        " · ",
        h("button", {
          class: "linkish",
          "data-nav": "jobs",
          text: `ジョブ ${queue.running || queue.waiting ? totalsPhrase(queue) : "なし"}`,
          type: "button",
        }),
      );
    }
    // Heartbeats are not pushed, so an old local copy says nothing about an online machine.
    if (secs(now, m.last_heartbeat_at) <= STALE_S) {
      ds.append(" · ハートビート ", ageSpan(m.last_heartbeat_at, { suffix: "前" }));
    }
  }
  if (m.spool_depth) {
    ds.append(" · ", h("b", { text: `未送信 ${m.spool_depth}件（表示が遅れています）` }));
  }
  if (m.sender_version !== newest) {
    ds.append(" · ", h("b", { text: `sender ${m.sender_version}（最新は ${newest}）` }));
  }
  const mk = st === "silent" ? "mk mk-silent" : st === "backlog" ? "mk mk-unk" : "mk mk-run";
  const local = localMachines.has(m.machine_id);
  return h(
    "li",
    { class: "li li-mc", "data-key": m.machine_id },
    h("span", { class: mk }),
    h("span", { class: "nm mono", text: m.machine_id }),
    ds,
    h("button", {
      "aria-pressed": String(local),
      class: "local",
      "data-local": m.machine_id,
      text: local ? "手元" : "手元にする",
      type: "button",
    }),
  );
}
