import type { BackgroundTask, CliKind, EventEnvelope, RepoRef } from "../shared/envelope.js";
import { newEventId } from "../shared/ids.js";
import {
  ENVELOPE_TEXT_LIMIT,
  ID_LIMIT,
  MAX_BACKGROUND_TASKS,
  MAX_BACKGROUND_TASK_COUNT,
  PATH_LIMIT,
  SHORT_FIELD_LIMIT,
  SOURCE_LIMIT,
  truncate,
} from "../shared/limits.js";
import { isValidT3Id } from "../shared/t3-wire.js";
import { readRepoRef } from "./repo.js";

export const SENDER_VERSION = "0.2.0";

const PRINTABLE_ASCII_RE = /^[\x21-\x7e]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function str(value: unknown, maxLength?: number): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  if (maxLength !== undefined && value.length > maxLength) return undefined;
  return value;
}

function safeStr(value: unknown, maxLength: number): string | undefined {
  const parsed = str(value, maxLength);
  if (!parsed || /[\r\n\0]/.test(parsed)) return undefined;
  return parsed;
}

function validEnvId(value: string | undefined, maxLen: number = ID_LIMIT): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen || !PRINTABLE_ASCII_RE.test(trimmed)) return undefined;
  return trimmed;
}

function extractBackgroundTasks(raw: unknown): BackgroundTask[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  if (raw.length === 0) return [];
  const counts = new Map<string, number>();
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const type = safeStr(item.type, SOURCE_LIMIT);
    if (!type) continue;
    if (
      typeof item.count === "number" &&
      Number.isInteger(item.count) &&
      item.count >= 0 &&
      item.count <= MAX_BACKGROUND_TASK_COUNT
    ) {
      counts.set(type, Math.min(MAX_BACKGROUND_TASK_COUNT, (counts.get(type) ?? 0) + item.count));
    } else if (item.count === undefined) {
      // Raw task entry (e.g. { id, type, command, description }): aggregate count by type only.
      counts.set(type, Math.min(MAX_BACKGROUND_TASK_COUNT, (counts.get(type) ?? 0) + 1));
    }
  }
  const tasks: BackgroundTask[] = [];
  for (const [type, count] of counts) {
    tasks.push({ count, type });
    if (tasks.length >= MAX_BACKGROUND_TASKS) break;
  }
  return tasks;
}

export function detectCli(raw: Record<string, unknown>): CliKind {
  if (raw.cli === "codex" || typeof raw["thread-id"] === "string") return "codex";
  if (typeof raw.transcript_path === "string" && raw.transcript_path.includes("codex")) {
    return "codex";
  }
  return "claude-code";
}

export interface PayloadOptions {
  env?: NodeJS.ProcessEnv;
  readRepo?: (cwd: string) => RepoRef | undefined;
}

export function payloadToEnvelope(
  rawValue: unknown,
  cliVersion = "unknown",
  makeId: () => string = newEventId,
  cliOverride?: CliKind,
  options: PayloadOptions = {},
): EventEnvelope {
  if (!isRecord(rawValue)) throw new Error("hook payload must be an object");
  const sessionId =
    safeStr(rawValue.session_id, ID_LIMIT) ??
    safeStr(rawValue["thread-id"], ID_LIMIT) ??
    safeStr(rawValue.thread_id, ID_LIMIT);
  const eventName =
    safeStr(rawValue.hook_event_name, SHORT_FIELD_LIMIT) ??
    safeStr(rawValue.event_name, SHORT_FIELD_LIMIT) ??
    safeStr(rawValue.type, SHORT_FIELD_LIMIT);
  if (!sessionId || !eventName) throw new Error("hook payload is missing session or event name");
  const cli = cliOverride ?? detectCli(rawValue);
  const toolInput = isRecord(rawValue.tool_input) ? rawValue.tool_input : undefined;
  const envelope: EventEnvelope = {
    cli,
    cli_version: safeStr(cliVersion, SHORT_FIELD_LIMIT) ?? "unknown",
    event_id: makeId(),
    event_name: eventName,
    occurred_at: new Date().toISOString(),
    sender_version: SENDER_VERSION,
    session_id: sessionId,
    v: 1,
  };

  const agentId = safeStr(rawValue.agent_id, ID_LIMIT);
  if (agentId !== undefined) envelope.agent_id = agentId;
  const agentType = safeStr(rawValue.agent_type ?? toolInput?.subagent_type, SHORT_FIELD_LIMIT);
  if (agentType !== undefined) envelope.agent_type = agentType;
  const cwd = safeStr(rawValue.cwd, PATH_LIMIT);
  if (cwd !== undefined) envelope.cwd = cwd;
  if (typeof rawValue.last_assistant_message === "string" && rawValue.last_assistant_message) {
    envelope.last_assistant_message = truncate(
      rawValue.last_assistant_message,
      ENVELOPE_TEXT_LIMIT,
    );
  }
  const model = safeStr(rawValue.model, SHORT_FIELD_LIMIT);
  if (model !== undefined) envelope.model = model;
  const notificationType = safeStr(rawValue.notification_type ?? rawValue.message, ID_LIMIT);
  if (notificationType !== undefined) envelope.notification_type = notificationType;
  if (typeof rawValue.prompt === "string" && rawValue.prompt) {
    envelope.prompt = truncate(rawValue.prompt, ENVELOPE_TEXT_LIMIT);
  }
  const source = safeStr(rawValue.source, SOURCE_LIMIT);
  if (source !== undefined) envelope.source = source;
  const toolName = safeStr(rawValue.tool_name, ID_LIMIT);
  if (toolName !== undefined) envelope.tool_name = toolName;
  const turnId = safeStr(rawValue.turn_id ?? rawValue.prompt_id, ID_LIMIT);
  if (turnId !== undefined) envelope.turn_id = turnId;
  const backgroundTasks = extractBackgroundTasks(rawValue.background_tasks);
  if (backgroundTasks !== undefined) envelope.background_tasks = backgroundTasks;

  // Allowlisted environment variables only (passed by the hook, never by the daemon).
  const env = options.env;
  if (env) {
    const rawT3 = env.T3CODE_THREAD_ID;
    if (typeof rawT3 === "string" && rawT3.length > 0) {
      if (isValidT3Id(rawT3) && PRINTABLE_ASCII_RE.test(rawT3)) {
        envelope.t3_thread_id = rawT3;
      } else {
        envelope.t3_thread_id_invalid = true;
      }
    }
    // In a Claude hook CLAUDE_CODE_SESSION_ID is the session itself, not a parent.
    // A codex hook inheriting CLAUDE_CODE_SESSION_ID, or a claude-code hook inheriting
    // CODEX_THREAD_ID, is evidence of a parent session when different from its own session_id.
    const parentCandidate =
      cli === "codex" ? validEnvId(env.CLAUDE_CODE_SESSION_ID) : validEnvId(env.CODEX_THREAD_ID);
    if (parentCandidate !== undefined && parentCandidate !== sessionId) {
      envelope.parent_session_id = parentCandidate;
    }
  }

  // Repository evidence from filesystem reads only (no git subprocess).
  if (cwd !== undefined && agentId === undefined) {
    const repo = (options.readRepo ?? readRepoRef)(cwd);
    if (repo !== undefined) envelope.repo = repo;
  }

  return envelope;
}
