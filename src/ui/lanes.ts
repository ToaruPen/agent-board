import type { RunRow } from "../shared/envelope.js";

// A run on the timeline. Open runs have no end of their own; the caller passes the edge to draw.
export interface Bar {
  endMs: number;
  open: boolean;
  run: RunRow;
  startMs: number;
}

// Packs overlapping runs into as few rows as possible. The number of rows is the peak number of
// sessions at work at once. A session goes back to its previous row when that row is free.
export function packLanes(bars: Bar[]): Bar[][] {
  const lanes: { bars: Bar[]; endMs: number }[] = [];
  const lastLane = new Map<string, number>();
  for (const bar of [...bars].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)) {
    const own = lastLane.get(bar.run.session_id);
    const free = (index: number) => (lanes[index]?.endMs ?? 0) <= bar.startMs;
    let at = own !== undefined && free(own) ? own : lanes.findIndex((_, index) => free(index));
    if (at < 0) {
      at = lanes.length;
      lanes.push({ bars: [], endMs: 0 });
    }
    const lane = lanes[at];
    if (!lane) continue;
    lane.bars.push(bar);
    lane.endMs = bar.endMs;
    lastLane.set(bar.run.session_id, at);
  }
  return lanes.map((lane) => lane.bars);
}

// Evenly spaced clock ticks at round local hours, at most `max` of them.
export function hourTicks(fromMs: number, toMs: number, max: number): number[] {
  const hour = 3_600_000;
  const steps = [0.5, 1, 2, 3, 6, 12, 24, 48].map((n) => n * hour);
  const step = steps.find((size) => (toMs - fromMs) / size <= max) ?? 48 * hour;
  const midnight = new Date(fromMs);
  midnight.setHours(0, 0, 0, 0);
  const ticks: number[] = [];
  for (let at = midnight.getTime(); at < toMs; at += step) if (at > fromMs) ticks.push(at);
  return ticks;
}
