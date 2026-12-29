import type { DialogueAuthor, DialogueStatus } from "../shared/dialogue.js";
import type { Attention, CliKind, RunOutcome, WaitKind } from "../shared/envelope.js";
import type { T3ThreadState } from "../shared/t3.js";

export type Kind =
  | "ended"
  | "failed"
  | "failed-old"
  | "idle"
  | "quiet"
  | "running"
  | "stale"
  | "unknown"
  | WaitKind;

export const CLI: Record<CliKind, string> = { "claude-code": "Claude Code", codex: "Codex" };
export const CLI_SHORT: Record<CliKind, string> = { "claude-code": "Claude", codex: "Codex" };
export const ATT: Record<Attention, string> = {
  elicitation: "MCP回答待ち",
  needs_approval: "承認待ち",
  needs_input: "入力待ち",
  none: "対応不要",
};
export const LABEL: Record<Kind, string> = {
  elicitation: ATT.elicitation,
  ended: "終了",
  failed: "失敗",
  "failed-old": "失敗",
  idle: "アイドル",
  needs_approval: ATT.needs_approval,
  needs_input: ATT.needs_input,
  quiet: "更新なし",
  running: "作業中",
  stale: "1日以上更新なし",
  unknown: "状態不明",
};
export const MARKER: Record<Kind, string> = {
  elicitation: "mk-att",
  ended: "mk-ended",
  failed: "mk-failed",
  "failed-old": "mk-failed mk-old",
  idle: "mk-idle",
  needs_approval: "mk-att",
  needs_input: "mk-att",
  quiet: "mk-unk",
  running: "mk-run",
  stale: "mk-unk",
  unknown: "mk-unk",
};
export const CALL: Record<WaitKind, string> = {
  elicitation: "MCPサーバーからの質問への回答を待っています",
  needs_approval: "ツール実行の承認を待っています",
  needs_input: "あなたの入力を待っています",
};
export const CALL_WAS: Record<WaitKind, string> = {
  elicitation: "最後の報告では、MCP回答待ちでした",
  needs_approval: "最後の報告では、承認待ちでした",
  needs_input: "最後の報告では、入力待ちでした",
};
export const OUTCOME: Record<RunOutcome, string> = {
  completed: "完了",
  failed: "失敗",
  interrupted: "中断",
  session_ended: "セッション終了",
  unknown: "終わりは未確認",
};
export const GLOSS: Record<string, string> = {
  Elicitation: "MCPからの質問",
  ElicitationResult: "MCPへの回答",
  Interrupt: "中断",
  Notification: "通知",
  PermissionDenied: "許可の拒否",
  PermissionRequest: "許可の要求",
  PostToolUse: "ツール完了",
  PostToolUseFailure: "ツール失敗",
  PreToolUse: "ツール開始",
  SessionEnd: "セッション終了",
  SessionStart: "セッション開始",
  SpoolDropped: "送信待ちの間引き",
  Stop: "応答完了",
  StopFailure: "異常終了",
  SubagentStart: "サブエージェント開始",
  SubagentStop: "サブエージェント終了",
  T3Thread: "T3 Codeのスレッドの状態",
  UserPromptSubmit: "プロンプト送信",
};
export const JOB_LANES: Record<string, string> = { long: "長時間", short: "短時間" };
export function laneLabel(id: string): string {
  return JOB_LANES[id] ?? id;
}
// The queue readers send a fixed English vocabulary. Command names such as "cargo test" stay.
const JOBS: Record<string, string> = {
  Build: "ビルド",
  Capture: "画面の撮影",
  Check: "検査",
  "JS build": "JSのビルド",
  "JS tests": "JSのテスト",
  "Lint check": "静的検査",
  "Python tests": "Pythonのテスト",
  "Queued job": "種類不明のジョブ",
  "Review check": "レビュー用の確認",
  Tests: "テスト",
};
export function jobLabel(label: string): string {
  return JOBS[label] ?? label;
}
export const T3_STATE: Record<T3ThreadState, string> = {
  failed: "失敗",
  idle: "アイドル",
  running: "作業中",
  unknown: "状態不明",
  waiting: "回答待ち",
};
export const T3_MARKER: Record<T3ThreadState, string> = {
  failed: "mk-failed",
  idle: "mk-idle",
  running: "mk-run",
  unknown: "mk-unk",
  waiting: "mk-att",
};
const TASKS: Record<string, string> = {
  "MCP task": "MCPタスク",
  "cloud session": "クラウドセッション",
  monitor: "モニター",
  shell: "シェル",
  teammate: "チームメイト",
  workflow: "ワークフロー",
};
export function taskLabel(type: string): string {
  return TASKS[type] ?? type;
}
const STATUS_LABELS: Record<DialogueStatus, string> = {
  answered: "回答済み",
  delivered: "配送済み",
  expired: "期限切れ",
  failed: "失敗",
  held_busy: "保留（実行中）",
  queued: "送信待ち",
  running: "実行中",
};
const REASONS: Record<string, string> = {
  answered_question: "送る直前に出た質問への回答として届きました。T3 Codeで確かめてください",
  busy: "ほかの作業の実行中",
  daemon_error: "マシン側の送信プログラムでエラー",
  delivery_unknown: "届いたか確認できません。送り直す前に、届いていないか確かめてください",
  dialogue_disabled: "このマシンは対話が無効です",
  empty_reply: "返信の文章がありませんでした",
  in_t3_thread: "T3 Codeのスレッドで動いているため、送っていません。スレッドから送ってください",
  interrupted: "途中で中断されました",
  invalid_project_id: "プロジェクトを指定できません",
  invalid_thread_id: "スレッドを指定できません",
  not_sent: "マシンとの通信が遅れたため、送っていません",
  question_waiting: "スレッドが質問への回答を待っているため、送っていません",
  reply_not_found: "返信を確認できません。T3 Codeで確かめてください",
  run_failed: "エージェントの実行が失敗しました",
  session_busy: "ほかの作業の実行中",
  session_moved: "セッションが別のマシンに移りました",
  session_not_found: "セッションが見つかりません",
  state_unwritable: "マシンに記録を書けないため、送っていません",
  t3_disabled: "このマシンはT3 Code連携が無効です",
  t3_failed: "t3コマンドが失敗しました。詳しくはマシンのログにあります",
  t3_not_found: "このマシンにt3コマンドがありません",
  thread_unreadable: "T3 Codeのスレッドの状態を確認できないため、送っていません",
  timeout: "時間内に返信がありませんでした",
  too_many_open: "返信待ちの指示が多すぎるため、送っていません",
  unknown_project: "このマシンにないプロジェクトです",
};
// The agent took the instruction and asks something back. That is a turn for the reader, not a failure.
const ASKS_BACK = "waiting_for_input";
export function statusOf(
  status: DialogueStatus,
  reason: string | null,
): { label: string; tone: DialogueStatus | "asks"; why: string | null } {
  if (status === "failed" && reason === ASKS_BACK) {
    return { label: "あなたの回答待ち", tone: "asks", why: null };
  }
  return {
    label: STATUS_LABELS[status],
    tone: status,
    why: reason ? (REASONS[reason] ?? reason) : null,
  };
}
export const AUTHOR_LABELS: Record<DialogueAuthor, string> = {
  agent: "エージェント",
  muse: "Muse",
  pen: "あなた",
};

// "mcp__server__do_thing" reads as "server: do_thing".
export function toolName(raw: string): string {
  const parts = raw.split("__");
  return parts[0] === "mcp" && parts.length > 2
    ? `${parts[1] ?? ""}: ${parts.slice(2).join("__")}`
    : raw;
}
