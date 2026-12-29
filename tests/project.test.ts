import assert from "node:assert/strict";
import test from "node:test";
import type { RepoRef } from "../src/shared/envelope.js";
import { resolveProjects } from "../src/shared/project.js";

const repo = (slug: string | null, name: string): RepoRef => ({
  branch: "main",
  host: slug ? "github.com" : null,
  name,
  slug,
  worktree: false,
});

test("worktrees of one repository share a project whatever their folders are called", () => {
  const rows = [
    { cwd: "/example/shop", repo: repo("acme/shop", "shop") },
    { cwd: "/example/worktrees/a1b2", repo: repo("Acme/Shop", "shop") },
  ];
  const project = resolveProjects(rows);
  assert.deepEqual(
    rows.map((row) => project(row).key),
    ["acme/shop", "acme/shop"],
  );
  assert.equal(rows.map((row) => project(row).basis).join(), "git,git");
});

test("without repository evidence known worktree layouts are guessed and marked as such", () => {
  const project = resolveProjects([]);
  for (const cwd of [
    "/home/u/.t3/worktrees/shop/feat-x",
    "/home/u/shop/.claude/worktrees/feat-x",
    "C:\\src\\shop",
    "/home/u/shop/",
  ]) {
    assert.deepEqual(project({ cwd, repo: null }), { basis: "path", key: "shop", name: "shop" });
  }
  assert.equal(project({ cwd: "", repo: null }).name, "");
});

test("a guessed project joins a repository only when its name is unambiguous", () => {
  const guess = { cwd: "/example/shop", repo: null };
  const one = [{ cwd: "/a", repo: repo("acme/shop", "shop") }, guess];
  assert.equal(resolveProjects(one)(guess).key, "acme/shop");
  assert.equal(resolveProjects(one)(guess).basis, "path");
  const two = [...one, { cwd: "/b", repo: repo("other/shop", "shop") }];
  assert.equal(resolveProjects(two)(guess).key, "shop");
});

test("the same name on another host is another project", () => {
  const github = { cwd: "/example/a", repo: repo("acme/shop", "shop") };
  const other = {
    cwd: "/example/b",
    repo: { ...repo("acme/shop", "shop"), host: "git.example.test" },
  };
  const project = resolveProjects([github, other]);
  assert.equal(project(github).key, "acme/shop");
  assert.equal(project(other).key, "git.example.test/acme/shop");
});
