import type { SessionRow } from "../shared/envelope.js";
import type { BoardSummary } from "../shared/status.js";
import type { T3ThreadRow } from "../shared/t3.js";
import { byId, fill, h, setAttr, setClass, setText } from "./dom.js";
import { CLI_SHORT } from "./labels.js";
import {
  type View,
  forgetProjects,
  joined,
  link,
  machineSilent,
  machines,
  nav,
  projectName,
  projectOf,
  queueTotals,
  selectedId,
  sessions,
  t3Fresh,
  t3Key,
  t3ProjectName,
  t3Threads,
  titleOf,
  totalsPhrase,
  view,
  waitAt,
} from "./model.js";
import { setFavicon } from "./theme.js";
import { ageSpan, ageText } from "./time.js";

const NAV = [
  ["nav-over", "overview"],
  ["nav-history", "history"],
  ["nav-jobs", "jobs"],
  ["nav-t3", "t3"],
] as const;
const waitList = byId<HTMLUListElement>("wait-list");
const projList = byId<HTMLUListElement>("proj-list");

interface Project {
  active: string[];
  ended: string[];
  // Whether the project had an active session when it was placed. New projects go after these.
  hadActive: boolean;
  key: string;
  label: string;
  name: string;
}

interface Row {
  age: HTMLSpanElement;
  btn: HTMLButtonElement;
  lab: HTMLSpanElement;
  li: HTMLLIElement;
  meta: HTMLSpanElement;
  mk: HTMLSpanElement;
  sig: string;
  t: HTMLSpanElement;
  where: "tree" | "wait";
}

interface ProjectEls {
  btn: HTMLButtonElement;
  endBtn: HTMLButtonElement;
  endKids: HTMLUListElement;
  endLi: HTMLLIElement;
  endN: HTMLSpanElement;
  endTags: HTMLSpanElement;
  kids: HTMLUListElement;
  li: HTMLLIElement;
  n: HTMLSpanElement;
  sig: string;
  tags: HTMLSpanElement;
}

export const sidebar = { sorted: false };
let projects: Project[] = [];
const projByKey = new Map<string, Project>();
// Project assignment is frozen at first sight and reset only at a sort moment.
export const projOf = new Map<string, string>();
const knownProjects = new Set<string>();
export const expanded = new Set<string>();
export const endedOpen = new Set<string>();
const rowEls = new Map<string, Row[]>();
export const waitEls = new Map<string, Row>();
export const projEls = new Map<string, ProjectEls>();
let waitOrder: string[] = [];
export function waitingIds(): string[] {
  return waitOrder;
}
export function projectFor(id: string): Project | undefined {
  const key = projOf.get(id);
  return key === undefined ? undefined : projByKey.get(key);
}
export function tickMarker(id: string): void {
  for (const r of rowEls.get(id) ?? []) {
    r.mk.classList.remove("tick");
    void r.mk.offsetWidth;
    r.mk.classList.add("tick");
  }
}

const CHEV =
  '<svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M4 2 8 6 4 10" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>';
export function chev(): HTMLSpanElement {
  const c = h("span", { class: "chev" });
  c.innerHTML = CHEV;
  return c;
}

function makeRow(id: string, where: Row["where"]): Row {
  const mk = h("span", { class: "mk" });
  const t = h("span", { class: "row-t" });
  const lab = h("span", { class: "lab" });
  const meta = h("span", { class: "meta" });
  const age = ageSpan(new Date(0).toISOString());
  const btn = h(
    "button",
    { class: "row", "data-sel": id, type: "button" },
    mk,
    h("span", { class: "row-b" }, t, h("span", { class: "row-m" }, lab, age, meta)),
  );
  const row: Row = { age, btn, lab, li: h("li", null, btn), meta, mk, sig: "", t, where };
  const list = rowEls.get(id);
  if (list) list.push(row);
  else rowEls.set(id, [row]);
  return row;
}

function paintRow(r: Row, s: SessionRow, v: View): void {
  const isSel = selectedId() === s.session_id;
  const working = s.lifecycle === "active" ? s.subagent_count : 0;
  const meta =
    r.where === "wait" ? [projectName(s), s.machine_id] : [s.machine_id, CLI_SHORT[s.cli]];
  if (r.where !== "wait" && working) meta.push(`サブ${working}`);
  const sig = [
    v.mk,
    v.label,
    v.age.at,
    v.age.suffix,
    v.age.strong,
    v.dim,
    s.title,
    meta,
    isSel,
  ].join("|");
  if (sig === r.sig) return;
  r.sig = sig;
  setClass(r.mk, v.mk);
  setClass(r.btn, `row${v.dim ? " is-dim" : ""}`);
  setAttr(r.btn, "aria-current", isSel ? "true" : "false");
  setText(r.t, titleOf(s));
  setClass(r.lab, v.lab);
  setText(r.lab, v.label);
  setText(r.meta, `· ${meta.join(" · ")}`);
  setClass(r.age, `age${v.age.strong ? " strong" : ""}`);
  r.age.dataset.at = v.age.at;
  r.age.dataset.suffix = v.age.suffix;
  setText(r.age, ageText(v.age.at, false, v.age.suffix));
}

function buildProject(p: Project): ProjectEls {
  const name = h("span", { class: `proj-name${p.name ? "" : " plain"}`, text: p.label });
  const tags = h("span", { class: "proj-tags" });
  const n = h("span", { class: "proj-n" });
  const btn = h(
    "button",
    { "aria-expanded": "false", class: "proj", "data-proj": p.key, type: "button" },
    chev(),
    name,
    tags,
    n,
  );
  const kids = h("ul", { class: "proj-kids", hidden: true });
  for (const id of p.active) kids.append(makeRow(id, "tree").li);
  const endN = h("span", { class: "endt-l" });
  const endTags = h("span");
  const endBtn = h(
    "button",
    { "aria-expanded": "false", class: "endt", "data-ended": p.key, type: "button" },
    chev(),
    endN,
    endTags,
  );
  const endKids = h("ul", { class: "ended-kids", hidden: true });
  for (const id of p.ended) endKids.append(makeRow(id, "tree").li);
  const endLi = h("li", null, endBtn, endKids);
  kids.append(endLi);
  const els: ProjectEls = {
    btn,
    endBtn,
    endKids,
    endLi,
    endN,
    endTags,
    kids,
    li: h("li", null, btn, kids),
    n,
    sig: "",
    tags,
  };
  projEls.set(p.key, els);
  return els;
}

function treeZero(): void {
  const zero = projects.length
    ? null
    : h("li", {
        class: "tree-zero",
        id: "tree-zero",
        text: machines.size
          ? "進行中・終了ともにセッションはありません。"
          : "プロジェクトはまだありません。",
      });
  const existing = document.getElementById("tree-zero");
  if (zero && existing) setText(existing, zero.textContent ?? "");
  else if (zero) projList.append(zero);
  else existing?.remove();
}

function buildSidebar(): void {
  rowEls.clear();
  waitEls.clear();
  projEls.clear();
  waitList.replaceChildren();
  projList.replaceChildren(...projects.map((p) => buildProject(p).li));
  treeZero();
}

// Sort moment (initial load, tab returning from hidden). Rebuilds the tree in name order.
export function resort(): void {
  forgetProjects();
  projects = [];
  projByKey.clear();
  projOf.clear();
  for (const s of sessions.values()) {
    const { key, name } = projectOf(s);
    let p = projByKey.get(key);
    if (!p) {
      p = {
        active: [],
        ended: [],
        hadActive: false,
        key,
        label: name || "作業ディレクトリ不明",
        name,
      };
      projByKey.set(key, p);
    }
    projOf.set(s.session_id, key);
    (s.lifecycle === "active" ? p.active : p.ended).push(s.session_id);
  }
  const lastAt = (id: string) => sessions.get(id)?.last_event_at ?? "";
  const byRecent = (a: string, b: string) => lastAt(b).localeCompare(lastAt(a));
  projects = [...projByKey.values()];
  for (const p of projects) {
    p.active.sort(byRecent);
    p.ended.sort(byRecent);
    p.hadActive = p.active.length > 0;
  }
  projects.sort((a, b) => {
    if (!a.name !== !b.name) return a.name ? -1 : 1;
    if (a.hadActive !== b.hadActive) return a.hadActive ? -1 : 1;
    return a.key.localeCompare(b.key);
  });
  for (const p of projects) {
    if (knownProjects.has(p.key)) continue;
    knownProjects.add(p.key);
    if (p.hadActive) expanded.add(p.key);
  }
  sidebar.sorted = true;
  buildSidebar();
}

// A session first seen between sort moments goes to the end of its project's list. A new
// project goes to the end of the active-projects group; nothing above it moves.
export function placeNew(s: SessionRow): void {
  const { key, name } = projectOf(s);
  const active = s.lifecycle === "active";
  projOf.set(s.session_id, key);
  let p = projByKey.get(key);
  if (!p) {
    p = {
      active: [],
      ended: [],
      hadActive: active,
      key,
      label: name || "作業ディレクトリ不明",
      name,
    };
    projByKey.set(key, p);
    let at = projects.length;
    if (key !== "") {
      const found = active
        ? projects.findIndex((q) => !q.hadActive || q.key === "")
        : projects.findIndex((q) => q.key === "");
      if (found >= 0) at = found;
    }
    (active ? p.active : p.ended).push(s.session_id);
    const els = buildProject(p);
    const before = projects[at];
    projList.insertBefore(els.li, before ? (projEls.get(before.key)?.li ?? null) : null);
    projects.splice(at, 0, p);
    knownProjects.add(key);
    if (active) expanded.add(key);
    treeZero();
    return;
  }
  const els = projEls.get(key);
  if (!els) return;
  if (active) {
    p.active.push(s.session_id);
    els.kids.insertBefore(makeRow(s.session_id, "tree").li, els.endLi);
  } else {
    p.ended.push(s.session_id);
    els.endKids.append(makeRow(s.session_id, "tree").li);
  }
}

// A row whose repository became known after it was placed belongs elsewhere in the tree.
function misplaced(): boolean {
  for (const s of sessions.values()) {
    const project = projectOf(s);
    if (project.basis === "git" && projOf.get(s.session_id) !== project.key) return true;
  }
  return false;
}

function threadWait(thread: T3ThreadRow): HTMLLIElement {
  const key = t3Key(thread.machine_id, thread.thread_id);
  const chosen = nav.selection.kind === "t3-thread" && nav.selection.key === key;
  return h(
    "li",
    { "data-key": key },
    h(
      "button",
      { "aria-current": String(chosen), class: "row", "data-t3": key, type: "button" },
      h("span", { class: "mk mk-att" }),
      h(
        "span",
        { class: "row-b" },
        h("span", { class: "row-t", text: thread.title }),
        h(
          "span",
          { class: "row-m" },
          h("span", { class: "lab lab-amber", text: "回答待ち" }),
          thread.waiting_since
            ? ageSpan(thread.waiting_since, { strong: true, suffix: "以上" })
            : null,
          h("span", {
            class: "meta",
            text: `· ${t3ProjectName(thread)} · ${thread.machine_id}`,
          }),
        ),
      ),
    ),
  );
}

export function paintSidebar(sum: BoardSummary, now: number): SessionRow[] {
  if (sidebar.sorted && misplaced()) resort();
  const waiting: SessionRow[] = [];
  let need = 0;
  const per = new Map<string, { active: number; failed: number; wait: number }>();
  for (const s of sessions.values()) {
    const v = view(s, now);
    for (const r of rowEls.get(s.session_id) ?? []) paintRow(r, s, v);
    const key = projOf.get(s.session_id) ?? "";
    let c = per.get(key);
    if (!c) {
      c = { active: 0, failed: 0, wait: 0 };
      per.set(key, c);
    }
    if (v.kind === "failed") c.failed += 1;
    if (s.lifecycle !== "active") continue;
    if (v.kind !== "stale") c.active += 1;
    if (!v.att) continue;
    c.wait += 1;
    waiting.push(s);
    if (!v.unconf) need += 1;
  }

  // Oldest wait first, so a new wait always lands at the end and existing rows stay put.
  waiting.sort((a, b) => waitAt(a).localeCompare(waitAt(b)));
  waitOrder = waiting.map((s) => s.session_id);
  const keep = new Set(waitOrder);
  for (const [id, r] of waitEls) {
    if (keep.has(id)) continue;
    r.li.remove();
    waitEls.delete(id);
    rowEls.set(
      id,
      (rowEls.get(id) ?? []).filter((x) => x !== r),
    );
  }
  const threadWaits = joined(now).threads.filter((thread) => thread.state === "waiting");
  const loose = waiting.length - need;
  need += threadWaits.length;
  fill(
    byId("wait-t3"),
    threadWaits.map((thread) => threadWait(thread)),
  );
  const zero = document.getElementById("wait-zero");
  const anyWait = waiting.length + threadWaits.length > 0;
  if (!anyWait && !zero) {
    waitList.append(
      h("li", { class: "wait-zero", id: "wait-zero", text: "対応待ちはありません。" }),
    );
  }
  if (anyWait && zero) zero.remove();
  waiting.forEach((s, i) => {
    let r = waitEls.get(s.session_id);
    if (!r) {
      r = makeRow(s.session_id, "wait");
      waitEls.set(s.session_id, r);
      paintRow(r, s, view(s, now));
    }
    if (waitList.children[i] !== r.li) waitList.insertBefore(r.li, waitList.children[i] ?? null);
  });
  const wn = byId("wait-n");
  setClass(wn, need ? "tag" : "");
  setText(wn, need ? String(need) : waiting.length ? "" : "0");
  setText(byId("wait-note"), loose ? `ほか未確認 ${loose}件` : "");

  for (const p of projects) {
    const e = projEls.get(p.key);
    if (!e) continue;
    const c = per.get(p.key) ?? { active: 0, failed: 0, wait: 0 };
    const open = expanded.has(p.key);
    const endOpen = endedOpen.has(p.key);
    const sig = [c.wait, c.failed, c.active, open, endOpen, p.ended.length].join("|");
    if (sig === e.sig) continue;
    e.sig = sig;
    setAttr(e.btn, "aria-expanded", String(open));
    e.kids.hidden = !open;
    e.tags.replaceChildren();
    if (c.wait) e.tags.append(h("span", { class: "tag", text: `待ち${c.wait}` }));
    if (c.failed) e.tags.append(h("span", { class: "cnt-red", text: `失敗${c.failed}` }));
    setText(e.n, c.active ? `進行中${c.active}` : "終了のみ");
    e.endLi.hidden = p.ended.length === 0;
    setAttr(e.endBtn, "aria-expanded", String(endOpen));
    e.endKids.hidden = !endOpen;
    setText(e.endN, `終了・失敗 ${p.ended.length}件`);
    e.endTags.replaceChildren();
    if (c.failed) e.endTags.append(h("span", { class: "cnt-red", text: `失敗${c.failed}` }));
  }

  const parts = [`稼働 ${sum.working}`];
  if (sum.quiet) parts.push(`更新なし ${sum.quiet}`);
  if (sum.idle) parts.push(`アイドル ${sum.idle}`);
  setText(byId("over-sum"), machines.size ? parts.join(" · ") : "");
  for (const [id, kind] of NAV) {
    setAttr(byId(id), "aria-current", nav.selection.kind === kind ? "true" : "false");
  }
  // A thread page belongs to the T3 Code entry.
  if (nav.selection.kind === "t3-thread") setAttr(byId("nav-t3"), "aria-current", "true");
  const totals = queueTotals(now);
  setText(byId("jobs-sum"), totals ? totalsPhrase(totals) : "");
  let threadsRunning = 0;
  for (const thread of t3Threads.values()) {
    if (thread.state === "running" && t3Fresh(thread.machine_id, now)) threadsRunning += 1;
  }
  setText(byId("t3-sum"), threadsRunning ? `作業中 ${threadsRunning}` : "");

  const conn = link.conn;
  const lost = conn !== "live";
  document.body.dataset.conn = lost ? "lost" : "live";
  const connEl = byId("conn");
  if (connEl.dataset.sig !== conn) {
    connEl.dataset.sig = conn;
    setClass(connEl, `conn${conn === "lost" ? " is-lost" : ""}`);
    connEl.replaceChildren(
      h("span", { class: lost ? "mk mk-silent" : "mk mk-run" }),
      conn === "live" ? "接続済み" : conn === "lost" ? "切断" : "接続しています",
    );
  }
  let silent = 0;
  for (const m of machines.values()) if (machineSilent(m, now)) silent += 1;
  const fm = byId("foot-m");
  const fsig = `${machines.size}|${silent}`;
  if (fm.dataset.sig !== fsig) {
    fm.dataset.sig = fsig;
    fm.replaceChildren(`マシン ${machines.size}台`);
    if (silent) fm.append(" · ", h("span", { class: "bad", text: `途絶 ${silent}台` }));
  }

  const title =
    conn === "lost"
      ? "切断 · Agent Board"
      : need
        ? `対応待ち${need}件 · Agent Board`
        : sum.working
          ? `稼働${sum.working} · Agent Board`
          : "Agent Board";
  if (document.title !== title) document.title = title;
  setFavicon(conn === "lost" ? "lost" : need ? "wait" : "none");
  return waiting;
}
