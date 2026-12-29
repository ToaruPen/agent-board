import type { RepoRef } from "./envelope.js";

// T3 Code threads of a machine, as its own `t3 thread` command reports them.

export type T3ThreadState = "failed" | "idle" | "running" | "unknown" | "waiting";

export interface T3ThreadRow {
  // The folder the thread works in. Null when the machine did not look it up.
  cwd: string | null;
  // The page of the thread in the T3 Code web app, as the command printed it.
  link: string | null;
  machine_id: string;
  model: string | null;
  parent_thread_id: string | null;
  project_id: string;
  provider: string;
  repo: RepoRef | null;
  // When the machine first saw the current run. The run started no later than this.
  running_since: string | null;
  settled: boolean;
  state: T3ThreadState;
  thread_id: string;
  title: string;
  updated_at: string;
  // When the machine first saw the thread waiting for a person. The wait began no later than this.
  waiting_since: string | null;
}

export interface T3ProjectRow {
  name: string;
  project_id: string;
}

// "disabled": t3_enabled is off in the config of the machine.
export type T3SourceStatus = "disabled" | "ok" | "unavailable";

export interface T3SourceRow {
  machine_id: string;
  observed_at: string;
  projects: T3ProjectRow[];
  status: T3SourceStatus;
}

// Threads are read about once a minute.
export const T3_STALE_MS = 180_000;
