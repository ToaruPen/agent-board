import type { RepoRef } from "./envelope.js";

export interface ProjectRef {
  // "git": read from the repository. "path": guessed from the directory name.
  basis: "git" | "path";
  key: string;
  name: string;
}

interface Located {
  cwd: string;
  repo: RepoRef | null;
}

// Known worktree layouts, for senders that do not report the repository yet.
function nameFromPath(cwd: string): string {
  const parts = cwd.replace(/\\/g, "/").split("/").filter(Boolean);
  const claude = parts.findIndex((part, i) => part === ".claude" && parts[i + 1] === "worktrees");
  if (claude > 0) return parts[claude - 1] ?? "";
  const t3 = parts.findIndex((part, i) => part === ".t3" && parts[i + 1] === "worktrees");
  if (t3 >= 0 && parts[t3 + 2]) return parts[t3 + 2] ?? "";
  return parts[parts.length - 1] ?? "";
}

// The same owner and name on two hosts are two repositories. GitHub, and rows that do not tell
// the host, keep the plain name.
function repoKey(repo: RepoRef & { slug: string }): string {
  const slug = repo.slug.toLowerCase();
  return repo.host === null || repo.host === "github.com" ? slug : `${repo.host}/${slug}`;
}

// Resolves every row to a project. A row without repository evidence joins a known repository
// only when exactly one repository has that name; its basis stays "path".
export function resolveProjects(rows: Iterable<Located>): (row: Located) => ProjectRef {
  const slugsByName = new Map<string, Set<string>>();
  for (const { repo } of rows) {
    if (!repo?.slug) continue;
    const name = repo.name.toLowerCase();
    for (const alias of new Set([name, repo.slug.split("/").pop()?.toLowerCase() ?? name])) {
      const slugs = slugsByName.get(alias) ?? new Set<string>();
      slugs.add(repoKey({ ...repo, slug: repo.slug }));
      slugsByName.set(alias, slugs);
    }
  }
  return ({ cwd, repo }) => {
    if (repo?.slug) {
      return {
        basis: "git",
        key: repoKey({ ...repo, slug: repo.slug }),
        name: repo.slug.split("/").pop() ?? repo.name,
      };
    }
    const name = repo?.name ?? nameFromPath(cwd);
    const slugs = slugsByName.get(name.toLowerCase());
    const only = slugs?.size === 1 ? [...slugs][0] : undefined;
    return { basis: repo ? "git" : "path", key: only ?? name.toLowerCase(), name };
  };
}
