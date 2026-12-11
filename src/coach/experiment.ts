import { hashString } from "../gen/rng";
import type { BenchPoint } from "./insights";

/**
 * Experiment: does practising with AI-written passages in your own registers
 * improve benchmark performance more than practising with the corpus?
 *
 * Randomisation unit is the calendar week, not the day: skill gains accumulate
 * and carry over for days, so alternating daily would mostly measure noise.
 * Each week is assigned "on" or "off" by a fixed hash (auditable, not
 * manipulable). The outcome is the benchmark *trend within* each week.
 */

const DAY = 86_400_000;

/** Days since 1970-01-01 for a local YYYY-MM-DD date. */
function dayNumber(date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / DAY);
}

/** Monday-based week key, e.g. "w2905". */
export function weekKey(date: string): string {
  // 1970-01-01 was a Thursday; +3 makes weeks start on Monday.
  return `w${Math.floor((dayNumber(date) + 3) / 7)}`;
}

export function aiArm(date: string): "on" | "off" {
  return hashString("ai-arm:" + weekKey(date)) % 2 === 0 ? "on" : "off";
}

export interface BlockResult {
  week: string;
  arm: "on" | "off";
  test: BenchPoint["test"];
  days: number;
  /** least-squares benchmark slope, wpm per week */
  slope: number;
}

function slope(points: { x: number; y: number }[]): number {
  const n = points.length;
  const mx = points.reduce((a, p) => a + p.x, 0) / n;
  const my = points.reduce((a, p) => a + p.y, 0) / n;
  let num = 0;
  let den = 0;
  for (const p of points) {
    num += (p.x - mx) * (p.y - my);
    den += (p.x - mx) ** 2;
  }
  return den > 0 ? num / den : 0;
}

/** Benchmark slope per (week, test) for weeks run under the experiment. */
export function blockResults(benches: (BenchPoint & { aiArm?: "on" | "off" })[], minDays = 3): BlockResult[] {
  const groups = new Map<string, (BenchPoint & { aiArm?: "on" | "off" })[]>();
  for (const b of benches) {
    if (!b.aiArm) continue;
    const key = `${weekKey(b.date)}|${b.test}|${b.aiArm}`;
    groups.set(key, [...(groups.get(key) ?? []), b]);
  }
  const out: BlockResult[] = [];
  for (const [key, bs] of groups) {
    const days = new Set(bs.map((b) => b.date)).size;
    if (days < minDays) continue;
    const [week, test, arm] = key.split("|") as [string, BenchPoint["test"], "on" | "off"];
    out.push({ week, arm, test, days, slope: slope(bs.map((b) => ({ x: dayNumber(b.date), y: b.wpm }))) * 7 });
  }
  return out.sort((a, b) => a.week.localeCompare(b.week));
}

export interface ArmSummary {
  weeks: number;
  mean: number | null;
  se: number | null;
}

function summarise(xs: number[]): ArmSummary {
  if (!xs.length) return { weeks: 0, mean: null, se: null };
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  if (xs.length < 2) return { weeks: xs.length, mean: m, se: null };
  const v = xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1);
  return { weeks: xs.length, mean: m, se: Math.sqrt(v / xs.length) };
}

export const MIN_WEEKS_PER_ARM = 4;

export interface AiExperimentReadout {
  on: ArmSummary;
  off: ArmSummary;
  verdict: string;
}

/**
 * Compare benchmark gains per week between AI-on and AI-off weeks. Both
 * benchmarks are pooled per week (averaged) so each week counts once.
 */
export function aiExperimentReadout(benches: (BenchPoint & { aiArm?: "on" | "off" })[]): AiExperimentReadout {
  const blocks = blockResults(benches);
  const perWeek = new Map<string, { arm: "on" | "off"; slopes: number[] }>();
  for (const b of blocks) {
    const w = perWeek.get(b.week) ?? { arm: b.arm, slopes: [] };
    w.slopes.push(b.slope);
    perWeek.set(b.week, w);
  }
  const arm = (a: "on" | "off") => [...perWeek.values()].filter((w) => w.arm === a).map((w) => w.slopes.reduce((x, y) => x + y, 0) / w.slopes.length);
  const on = summarise(arm("on"));
  const off = summarise(arm("off"));
  let verdict: string;
  if (on.weeks < MIN_WEEKS_PER_ARM || off.weeks < MIN_WEEKS_PER_ARM) {
    verdict = `Collecting data: ${on.weeks}/${MIN_WEEKS_PER_ARM} AI weeks and ${off.weeks}/${MIN_WEEKS_PER_ARM} non-AI weeks with at least 3 benchmark days.`;
  } else {
    const diff = on.mean! - off.mean!;
    const se = Math.sqrt((on.se ?? 0) ** 2 + (off.se ?? 0) ** 2);
    const f = (x: number) => `${x > 0 ? "+" : ""}${x.toFixed(1)}`;
    if (se === 0 ? Math.abs(diff) < 1e-9 : Math.abs(diff) < 2 * se) {
      verdict = `No detectable difference yet: AI weeks ${f(on.mean!)} vs non-AI weeks ${f(off.mean!)} wpm/week (difference ${f(diff)} ± ${(2 * se).toFixed(1)}).`;
    } else {
      verdict = `AI weeks ${f(on.mean!)} vs non-AI weeks ${f(off.mean!)} wpm/week: AI-written practice looks ${diff > 0 ? "better" : "worse"} (difference ${f(diff)} ± ${(2 * se).toFixed(1)}, ~95% interval).`;
    }
  }
  return { on, off, verdict };
}
