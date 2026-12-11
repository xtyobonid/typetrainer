import { describe, expect, it } from "vitest";
import { transferWeekly } from "../src/coach/report";
import { analyze } from "../src/core/analysis";
import { matchedPenalty, type WordSample } from "../src/core/metrics";
import type { KeyEvent, RoundRecord } from "../src/core/types";
import { Learner } from "../src/model/learner";

describe("matched unfamiliar-word penalty", () => {
  it("removes the frequency/length confound", () => {
    // Speed depends only on rarity and length, NOT on novelty. Novel words are mostly rare+long.
    const ms = (z: number, len: number) => 100 + (6 - z) * 20 + len * 5;
    const s: WordSample[] = [];
    for (let i = 0; i < 40; i++) {
      s.push([5.5, 4, ms(5.5, 4), 0]); // common, short, familiar
      s.push([3, 9, ms(3, 9), 1]); // rare, long, novel
      if (i % 4 === 0) {
        s.push([3, 9, ms(3, 9), 0]);
        s.push([5.5, 4, ms(5.5, 4), 1]);
      }
    }
    const naive = s.filter((x) => x[3]).reduce((a, x) => a + x[2], 0) / s.filter((x) => x[3]).length / (s.filter((x) => !x[3]).reduce((a, x) => a + x[2], 0) / s.filter((x) => !x[3]).length) - 1;
    expect(naive).toBeGreaterThan(0.3); // the raw comparison invents a big penalty
    expect(matchedPenalty(s)!.penalty).toBeCloseTo(0, 5); // the matched one does not
  });

  it("detects a real novelty penalty within strata", () => {
    const s: WordSample[] = [];
    for (let i = 0; i < 20; i++) s.push([4, 6, 150, 0], [4, 6, 180, 1]);
    expect(matchedPenalty(s)!.penalty).toBeCloseTo(0.2, 5);
    expect(matchedPenalty([[4, 6, 150, 0]])).toBeNull();
  });

  it("is used by the weekly readout when samples exist", () => {
    const samples: WordSample[] = Array.from({ length: 60 }, (_, i) => [4, 6, i % 2 ? 165 : 150, (i % 2) as 0 | 1]);
    const r = { purpose: "practice", kind: "words", ts: Date.UTC(2026, 0, 5), metrics: {}, wordSamples: samples } as unknown as RoundRecord;
    const w = transferWeekly([r]);
    expect(w[0].matched).toBe(true);
    expect(w[0].penaltyPct).toBeCloseTo(10, 0);
  });
});

describe("speed prior", () => {
  it("survives as pseudo-observations instead of being overwritten by the first keystroke", () => {
    const l = new Learner();
    l.applySpeedPrior(100); // 120 ms per key
    const ev: KeyEvent[] = [[0, "a"], [300, "b"]]; // one slow 300 ms transition
    l.update(analyze(["ab"], ev), 1);
    expect(l.typicalIki).toBeGreaterThan(115);
    expect(l.typicalIki).toBeLessThan(125);
    const fresh = new Learner();
    fresh.update(analyze(["ab"], ev), 1);
    expect(fresh.typicalIki).toBeCloseTo(300);
  });
});
