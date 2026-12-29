import { readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { RepoRef } from "../shared/envelope.js";
import { ID_LIMIT } from "../shared/limits.js";

const MAX_WALK_DEPTH = 64;
const MAX_CONFIG_BYTES = 256 * 1024;
const VALID_HOST_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;

function safeStat(path: string) {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

function safeReadSmall(path: string, maxBytes = 8192): string | null {
  try {
    const info = statSync(path);
    if (!info.isFile() || info.size > maxBytes) return null;
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function cleanName(raw: string): string {
  const trimmed = raw.replace(/\.git$/i, "").trim();
  return (trimmed || raw.trim()).slice(0, ID_LIMIT);
}

function cleanSlug(rawPath: string): string | null {
  const normalized = rawPath
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
  if (!normalized || normalized.length > ID_LIMIT) return null;
  if (!normalized.includes("/")) return null;
  if (/[\s@:\r\n\0]/.test(normalized)) return null;
  const segments = normalized.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    return null;
  }
  return normalized;
}

function cleanHost(rawHost: string): string | null {
  const host = rawHost.trim().toLowerCase();
  if (!host || host.length > ID_LIMIT) return null;
  if (!VALID_HOST_RE.test(host)) return null;
  return host;
}

/**
 * Parses a Git remote URL and strips any embedded credentials, userinfo, query
 * strings, and fragments before extracting host and owner/repo slug.
 */
export function parseRemoteUrl(rawUrl: string): { host: string | null; slug: string | null } {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return { host: null, slug: null };

  // Strip query string and fragment first so tokens in query params can never survive.
  const withoutQuery = trimmed.replace(/[?#].*$/, "");

  // Reject local Windows drive paths and POSIX absolute/relative paths.
  if (
    /^[a-zA-Z]:[\\/]/.test(withoutQuery) ||
    withoutQuery.startsWith("/") ||
    withoutQuery.startsWith("./") ||
    withoutQuery.startsWith("../") ||
    withoutQuery.startsWith("\\\\")
  ) {
    return { host: null, slug: null };
  }

  // Scheme URLs: https://, http://, ssh://, git:// (reject file://).
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(withoutQuery)) {
    if (/^file:\/\//i.test(withoutQuery)) return { host: null, slug: null };
    // Strip everything up to the last '@' inside the authority section before parsing.
    const stripped = withoutQuery.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/]*@/, "$1");
    try {
      const parsed = new URL(stripped);
      parsed.username = "";
      parsed.password = "";
      const host = cleanHost(parsed.hostname);
      const slug = cleanSlug(parsed.pathname);
      if (!host) return { host: null, slug: null };
      return { host, slug };
    } catch {
      return { host: null, slug: null };
    }
  }

  // SCP-like syntax: [user[:pass]@]host:owner/repo[.git]
  // Strip any userinfo up to the last '@' that appears before any '/'.
  const slashIndex = withoutQuery.indexOf("/");
  const prefix = slashIndex === -1 ? withoutQuery : withoutQuery.slice(0, slashIndex);
  const atIndex = prefix.lastIndexOf("@");
  const afterAt = atIndex === -1 ? withoutQuery : withoutQuery.slice(atIndex + 1);
  const colonIndex = afterAt.indexOf(":");
  if (colonIndex <= 0) return { host: null, slug: null };
  const hostPart = afterAt.slice(0, colonIndex);
  const pathPart = afterAt.slice(colonIndex + 1);
  // Reject Windows drive letter after stripping (just in case).
  if (hostPart.length === 1 && /^[a-zA-Z]$/.test(hostPart)) {
    return { host: null, slug: null };
  }
  const host = cleanHost(hostPart);
  const slug = cleanSlug(pathPart);
  if (!host) return { host: null, slug: null };
  return { host, slug };
}

function parseOriginUrlFromConfig(configText: string): string | null {
  const lines = configText.split(/\r?\n/);
  let inOrigin = false;
  for (const line of lines) {
    const sectionMatch = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (sectionMatch) {
      const header = (sectionMatch[1] ?? "").trim();
      inOrigin = /^remote\s+"origin"$/i.test(header);
      continue;
    }
    if (!inOrigin) continue;
    const urlMatch = line.match(/^\s*url\s*=\s*(.+?)\s*$/i);
    if (urlMatch) {
      const value = (urlMatch[1] ?? "").trim();
      if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
        return value.slice(1, -1);
      }
      return value;
    }
  }
  return null;
}

function parseHeadBranch(headText: string): string | null {
  const trimmed = headText.trim();
  if (!trimmed.startsWith("ref:")) return null;
  const ref = trimmed.slice(4).trim();
  if (!ref.startsWith("refs/heads/")) return null;
  const branch = ref.slice("refs/heads/".length).trim();
  if (!branch || branch.length > ID_LIMIT || /[\r\n\0]/.test(branch)) return null;
  return branch;
}

function resolveGitPath(baseDir: string, target: string): string {
  const normalized = target.trim().replace(/\\/g, "/");
  if (isAbsolute(normalized) || /^[a-zA-Z]:\//.test(normalized)) return normalized;
  return resolve(baseDir, normalized);
}

interface GitDirs {
  commonDir: string;
  gitDir: string;
  name: string;
  worktree: boolean;
}

function isBareGitDir(dir: string): boolean {
  const head = safeReadSmall(join(dir, "HEAD"), 1024);
  if (!head) return false;
  const objects = safeStat(join(dir, "objects"));
  if (!objects?.isDirectory()) return false;
  const trimmed = head.trim();
  return trimmed.startsWith("ref:") || /^[0-9a-f]{40,64}$/i.test(trimmed);
}

function locateGitDirs(startDir: string): GitDirs | null {
  let current = resolve(startDir);
  for (let depth = 0; depth < MAX_WALK_DEPTH; depth += 1) {
    const dotGit = join(current, ".git");
    const stat = safeStat(dotGit);
    if (stat?.isDirectory()) {
      return {
        commonDir: dotGit,
        gitDir: dotGit,
        name: cleanName(basename(current)),
        worktree: false,
      };
    }
    if (stat?.isFile()) {
      const content = safeReadSmall(dotGit, 4096);
      if (!content) return null;
      const match = content.match(/^\s*gitdir:\s*(.+?)\s*$/m);
      if (!match?.[1]) return null;
      const gitDir = resolveGitPath(current, match[1]);
      if (!safeStat(gitDir)?.isDirectory()) return null;
      const commondirContent = safeReadSmall(join(gitDir, "commondir"), 4096);
      if (commondirContent?.trim()) {
        const commonDir = resolveGitPath(gitDir, commondirContent.trim());
        if (!safeStat(commonDir)?.isDirectory()) return null;
        const commonBase = basename(commonDir);
        const mainName =
          commonBase === ".git" ? basename(dirname(commonDir)) : cleanName(commonBase);
        return {
          commonDir,
          gitDir,
          name: cleanName(mainName),
          worktree: resolve(commonDir) !== resolve(gitDir),
        };
      }
      return {
        commonDir: gitDir,
        gitDir,
        name: cleanName(basename(current)),
        worktree: false,
      };
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  // Fallback: bare repository without a .git directory.
  let bareCandidate = resolve(startDir);
  for (let depth = 0; depth < MAX_WALK_DEPTH; depth += 1) {
    if (isBareGitDir(bareCandidate)) {
      return {
        commonDir: bareCandidate,
        gitDir: bareCandidate,
        name: cleanName(basename(bareCandidate)),
        worktree: false,
      };
    }
    const parent = dirname(bareCandidate);
    if (parent === bareCandidate) break;
    bareCandidate = parent;
  }

  return null;
}

/**
 * Reads repository metadata from the filesystem only (no git process).
 * Any failure returns undefined so the hook stays silent, fast, and exit-0.
 */
export function readRepoRef(cwd: string): RepoRef | undefined {
  try {
    if (!cwd || !safeStat(cwd)?.isDirectory()) return undefined;
    const dirs = locateGitDirs(cwd);
    if (!dirs || !dirs.name) return undefined;
    const headText = safeReadSmall(join(dirs.gitDir, "HEAD"), 1024);
    if (headText === null) return undefined;
    const branch = parseHeadBranch(headText);
    const configText = safeReadSmall(join(dirs.commonDir, "config"), MAX_CONFIG_BYTES);
    const originUrl = configText ? parseOriginUrlFromConfig(configText) : null;
    const { host, slug } = originUrl ? parseRemoteUrl(originUrl) : { host: null, slug: null };
    return {
      branch,
      host,
      name: dirs.name,
      slug,
      worktree: dirs.worktree,
    };
  } catch {
    return undefined;
  }
}
