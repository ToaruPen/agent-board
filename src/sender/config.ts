import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PERF } from "../shared/perf.js";

export const SENDER_PERF = PERF;

export interface QueueAdapterConfig {
  adapter: "goccha-places";
  coresFile?: string;
  id?: string;
  queueDir?: string;
}

export interface SenderConfig {
  configPath: string;
  dialogueEnabled: boolean;
  endpoint: string;
  githubEnabled: boolean;
  home: string;
  machineId: string;
  queues: QueueAdapterConfig[];
  spoolDir: string;
  statePath: string;
  t3Bin: string;
  t3Enabled: boolean;
  t3Projects: string[];
  tokenPath: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function senderHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENT_BOARD_HOME ?? join(homedir(), ".agent-board");
}

function parseQueuesConfig(raw: unknown): QueueAdapterConfig[] {
  if (!Array.isArray(raw)) return [];
  const list: QueueAdapterConfig[] = [];
  for (const item of raw) {
    if (!isRecord(item) || item.adapter !== "goccha-places") continue;
    const entry: QueueAdapterConfig = { adapter: "goccha-places" };
    if (typeof item.id === "string" && item.id.trim()) entry.id = item.id.trim();
    if (typeof item.queue_dir === "string" && item.queue_dir.trim()) {
      entry.queueDir = item.queue_dir.trim();
    }
    if (typeof item.cores_file === "string" && item.cores_file.trim()) {
      entry.coresFile = item.cores_file.trim();
    }
    list.push(entry);
    if (list.length >= PERF.queueMaxSnapshotsPerPost) break;
  }
  return list;
}

function parseT3Projects(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) {
      out.push(item.trim());
      if (out.length >= PERF.t3MaxProjects) break;
    }
  }
  return out;
}

// What an endpoint answers when it does not take this kind of report: an older Worker (404, or 401
// when it wants a person signed in) or Cloudflare Access sending the caller to its login page.
// Reports must not follow that redirect, because the login page itself answers 200.
export function endpointRefuses(status: number): boolean {
  return (status >= 300 && status < 400) || status === 401 || status === 403 || status === 404;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): SenderConfig {
  const home = senderHome(env);
  const configPath = join(home, "config.json");
  if (!existsSync(configPath)) throw new Error(`missing config at ${configPath}`);
  const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
  if (!isRecord(parsed)) throw new Error("config must be an object");
  const endpoint = parsed.endpoint;
  const machineId = parsed.machine_id;
  if (typeof endpoint !== "string" || typeof machineId !== "string") {
    throw new Error("config requires endpoint and machine_id strings");
  }
  if ("token" in parsed || "api_key" in parsed) {
    throw new Error("config must not contain a token");
  }
  const t3Bin =
    typeof parsed.t3_bin === "string" && parsed.t3_bin.trim()
      ? parsed.t3_bin.trim()
      : (env.AGENT_BOARD_T3_BIN ?? "t3");
  return {
    configPath,
    dialogueEnabled: parsed.dialogue_enabled !== false,
    endpoint: endpoint.replace(/\/$/, ""),
    githubEnabled: parsed.github_enabled === true,
    home,
    machineId,
    queues: parseQueuesConfig(parsed.queues),
    spoolDir: join(home, "spool"),
    statePath: join(home, "state.json"),
    t3Bin,
    t3Enabled: parsed.t3_enabled === true,
    t3Projects: parseT3Projects(parsed.t3_projects),
    tokenPath: join(home, "token"),
  };
}

export function loadToken(config: SenderConfig): string {
  if (!existsSync(config.tokenPath)) throw new Error(`missing token at ${config.tokenPath}`);
  const token = readFileSync(config.tokenPath, "utf8").trim();
  if (!token) throw new Error("token file is empty");
  return token;
}
