import { describe, expect, it } from "vitest";
import { CardScheduler, describeExperiment, initialCardState, itemExperiment, weekSummary, weeklyCard, type BenchPoint } from "../src/coach/insights";
import { analyze } from "../src/core/analysis";
import type { KeyEvent, RoundRecord } from "../src/core/types";
import { Learner } from "../src/model/learner";
import { DEFAULT_PARAMS, isControlGram } from "../src/policy/policy";

/** Learner where every bigram of `words` was typed at `ms` per key. */
function typeWords(l: Learner, words: string[], ms: (g: string) => number, reps: number) {
  for (let r = 0; r < reps; r++) {
    for (const w of words) {
      const ev: KeyEvent[] = [];
      let t = 0;
      for (let i = 0; i < w.length; i++) {
        if (i > 0) t += ms(w[i - 1] + w[i]);
        ev.push([t, w[i]]);
      }
      l.update(analyze([w], ev), r);
    }
  }
}

describe("weekly summary", () => {
  const A = "abcdefghijklmnopqrstuvwxyz";
  // ~25 words covering many distinct bigrams, so both arms get enough sequences
  const words = Array.from({ length: 25 }, (_, i) => Array.from({ length: 8 }, (_, j) => A[(i * 7 + j * (i % 5 + 3)) % 26]).join(""));
  const grams = [...new Set(words.flatMap((w) => [...w].slice(1).map((c, i) => w[i] + c)))];
  const freq = new Map(grams.map((g) => [g, 0.01]));
  const ctl = grams.filter((g) => isControlGram(g, 0.2));

  it("separates targeted from control sequences", () => {
    expect(ctl.length).toBeGreaterThan(2);
    const l = new Learner();
    // all slow at first
    typeWords(l, words, () => 200, 12);
    const snap = { ...l.snapshot("2026-01-01") };
    // later: targeted ones improved a lot, control ones only a little
    typeWords(l, words, (g) => (isControlGram(g, 0.2) ? 190 : 120), 25);
    const e = itemExperiment(l, snap, freq, { ...DEFAULT_PARAMS, exploreBonus: 0 });
    expect(e.targeted.n).toBeGreaterThan(e.control.n);
    expect(e.targeted.change!).toBeLessThan(e.control.change!);
    expect(describeExperiment(e)).toMatch(/helps/);
  });

  it("summarises the week from snapshots and benchmarks", () => {
    const l = new Learner();
    typeWords(l, words, () => 150, 3);
    const s1 = l.snapshot("2026-01-01");
    s1.totals = { ...s1.totals, ms: 0 };
    const s2 = { ...l.snapshot("2026-01-08"), totals: { ...l.totals, ms: 20 * 60000 } };
    l.totals.ms = 50 * 60000;
    const b = (date: string, wpm: number): BenchPoint => ({ date, test: "assess-words", wpm, acc: 0.97, pausesPer100: 2 });
    const w = weekSummary(l, [s1, s2, l.snapshot("2026-01-12")], [b("2026-01-05", 90), b("2026-01-13", 94)], freq, DEFAULT_PARAMS, "2026-01-15")!;
    expect(w.since).toBe("2026-01-08");
    expect(Math.round(w.minutes)).toBe(30);
    expect(Math.round(w.minutesPrev!)).toBe(20);
    expect(w.bench[0]).toMatchObject({ now: 94, prev: 90 });
    expect(weeklyCard(w).body).toMatch(/30 min over 1 day \(week before: 20\)\. Unfamiliar words 90 → 94 wpm/);
  });

  it("is shown once per week, ahead of the normal rotation", () => {
    const l = new Learner();
    typeWords(l, words, () => 150, 2);
    const snaps = [l.snapshot("2026-01-01")];
    const sched = new CardScheduler(initialCardState(), 100);
    const rec = (date: string) => ({ purpose: "practice", kind: "words", sources: [], date, aborted: false }) as unknown as RoundRecord;
    const ctx = (date: string) => ({ learner: l, before: { ...l.totals }, record: rec(date), events: { graduated: [], queued: [], recovered: [] }, snapshots: snaps, benches: [], freq, params: DEFAULT_PARAMS, targets: [] });
    expect(sched.next(ctx("2026-01-05"))).toBeNull(); // no week of history yet
    expect(sched.next(ctx("2026-01-09"))?.kind).toBe("weekly");
    expect(sched.next(ctx("2026-01-10"))).toBeNull();
    expect(sched.next(ctx("2026-01-16"))?.kind).toBe("weekly");
  });
});
