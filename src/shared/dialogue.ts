import type { CliKind } from "./envelope.js";

export const MUSE_THREAD_ID = "muse";

export type DialogueAuthor = "agent" | "muse" | "pen";

export type DialogueStatus =
  | "answered"
  | "delivered"
  | "expired"
  | "failed"
  | "held_busy"
  | "queued"
  | "running";

export const TERMINAL_STATUSES: readonly DialogueStatus[] = ["answered", "expired", "failed"];

export type DialogueRoute = "cli" | "t3";

export interface DialogueMessage {
  author: DialogueAuthor;
  body: string;
  created_at: string;
  expires_at: string;
  // The session board_seq at the moment the command was last held busy.
  last_offer_seq?: number | null;
  machine_id: string | null;
  message_id: string;
  // Set on legacy 5eb92c6 delivered/running messages: never requeue automatically.
  no_requeue?: boolean;
  // Target T3 project id for a t3_start command.
  project_id?: string | null;
  reason: string | null;
  reply_to: string | null;
  // Persisted on first offer so a message never switches between T3 and plain CLI.
  route?: DialogueRoute | null;
  session_id: string | null;
  status: DialogueStatus;
  // When the sender confirmed T3 Code accepted the instruction.
  t3_accepted_at?: string | null;
  // Target T3 thread id for a t3_send command (or after t3_start creates a thread).
  t3_thread_id?: string | null;
  thread_id: string;
  updated_at: string;
}

export interface AuditEntry {
  action: string;
  actor: string;
  at: string;
  audit_id: number;
  detail: string | null;
  message_id: string;
}

export interface SessionPendingCommand {
  body: string;
  cli: CliKind;
  cwd: string;
  kind?: "session";
  message_id: string;
  session_id: string;
}

export interface T3SendPendingCommand {
  body: string;
  kind: "t3_send";
  message_id: string;
  thread_id: string;
}

export interface T3StartPendingCommand {
  body: string;
  kind: "t3_start";
  message_id: string;
  project_id: string;
}

export type PendingCommand = SessionPendingCommand | T3SendPendingCommand | T3StartPendingCommand;

export type CommandResultStatus = "answered" | "failed" | "held_busy" | "running";

export interface CommandResult {
  // True once T3 Code accepted the instruction (t3 thread send/start returned ok).
  accepted?: boolean;
  reason?: string;
  reply?: string;
  status: CommandResultStatus;
  // Reported by t3_start once T3 Code assigns a thread id.
  thread_id?: string;
}
