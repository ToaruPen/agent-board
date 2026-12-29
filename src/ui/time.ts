import { h, setText } from "./dom.js";

// Event times are on the server clock. A phone or laptop clock can be off, so ages are measured
// against the server time that came with the last snapshot.
let offsetMs = 0;

export function syncClock(serverTime: string | undefined): void {
  const at = Date.parse(serverTime ?? "");
  if (Number.isFinite(at)) offsetMs = at - Date.now();
}
export function nowMs(): number {
  return Date.now() + offsetMs;
}

export function secs(now: number, iso: string): number {
  return Math.max(0, Math.floor((now - Date.parse(iso)) / 1000));
}
function pad(n: number): string {
  return String(n).padStart(2, "0");
}
export function fmtFull(s: number): string {
  if (s < 60) return `${s}秒`;
  if (s < 3600) return `${Math.floor(s / 60)}分${pad(s % 60)}秒`;
  if (s < 86400) return `${Math.floor(s / 3600)}時間${pad(Math.floor((s % 3600) / 60))}分`;
  return `${Math.floor(s / 86400)}日${Math.floor((s % 86400) / 3600)}時間`;
}
function fmtShort(s: number): string {
  if (s < 60) return `${s}秒`;
  if (s < 3600) return `${Math.floor(s / 60)}分`;
  if (s < 86400) return `${Math.floor(s / 3600)}時間`;
  return `${Math.floor(s / 86400)}日`;
}
export function clock(iso: string): string {
  const d = new Date(iso);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
// Hour and minute, with the date when it is not today.
export function shortClock(iso: string): string {
  const d = new Date(iso);
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const today = new Date(nowMs()).toDateString() === d.toDateString();
  return today ? time : `${d.getMonth() + 1}/${d.getDate()} ${time}`;
}

interface AgeOptions {
  full?: boolean;
  strong?: boolean;
  suffix?: string;
}
export function ageText(iso: string, full: boolean, suffix: string): string {
  const s = secs(nowMs(), iso);
  return (full ? fmtFull(s) : fmtShort(s)) + suffix;
}
export function ageSpan(iso: string, opts: AgeOptions = {}): HTMLSpanElement {
  const el = h("span", {
    class: `age${opts.strong ? " strong" : ""}`,
    "data-at": iso,
    "data-f": opts.full ? "full" : "short",
    "data-suffix": opts.suffix ?? "",
  });
  el.textContent = ageText(iso, opts.full === true, opts.suffix ?? "");
  return el;
}
export function tickAges(): void {
  for (const el of document.querySelectorAll<HTMLElement>(".age[data-at]")) {
    setText(el, ageText(el.dataset.at ?? "", el.dataset.f === "full", el.dataset.suffix ?? ""));
  }
}
