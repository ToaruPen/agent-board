import { PERF } from "./perf.js";

export const TITLE_LIMIT = 120;
export const PROMPT_LIMIT = 500;
export const MESSAGE_LIMIT = 500;
export const ENVELOPE_TEXT_LIMIT = 4_096;
export const ID_LIMIT = 256;
export const T3_ID_LIMIT = 256;
export const SHORT_FIELD_LIMIT = 128;
export const SOURCE_LIMIT = 64;
export const PATH_LIMIT = 1_024;
export const MAX_BACKGROUND_TASKS = 20;
export const MAX_BACKGROUND_TASK_COUNT = 10_000;
export const MAX_RUN_WAITS = 20;
export const MAX_RUNNING_SUBAGENTS = 50;
export const MAX_STOPPED_SUBAGENTS = 20;
export const MAX_WAITERS = MAX_RUNNING_SUBAGENTS + 1;
export const MAX_INGEST_BYTES = PERF.ingestMaxBytes;
export const MAX_INGEST_EVENTS = PERF.ingestMaxEvents;
export const EVENT_WINDOW_PER_SESSION = PERF.eventsPerSessionCap;

export function truncate(value: string, limit: number): string {
  if (value.length <= limit) return value;
  return value.slice(0, limit);
}
