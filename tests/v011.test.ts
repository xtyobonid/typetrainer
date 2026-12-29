import { describe, expect, it } from "vitest";
import { isBlocked, cleanSentence } from "../src/gen/blocklist";
import { Generator } from "../src/gen/generator";
import { seeded } from "../src/gen/rng";
import { Learner, type Target } from "../src/model/learner";
import { Vocab } from "../src/model/vocab";
import { DEFAULT_POLICY } from "../src/policy/policy";
import { analyze } from "../src/core/analysis";
import type { KeyEvent } from "../src/core/types";

describe("v0.11", () => {
  it("blocks slurs and explicit words from vocabulary and corpus", () => {
    expect(isBlocked("Fuck,")).toBe(true);
    expect(isBlocked("analysis")).toBe(false);
    expect(cleanSentence("what the fuck is this")).toBe(false);
    const v = new Vocab([["the", 7], ["shit", 5], ["house", 5]]);
    expect(v.words).toEqual(["the", "house"]);
  });

  it("capitalises words in some word rounds when capitals are weak", () => {
    const words: [string, number][] = Array.from({ length: 400 }, (_, i) => [`${"tab"[i % 3]}w${String.fromCharCode(97 + (i % 26))}${i}`, 6 - i * 0.005]);
    const v = new Vocab(words);
    const g = new Generator(v, { train: [], heldout: [] }, () => new Learner());
    const t: Target = { gram: "T", kind: "char", cost: 1, score: 10, expMs: 250, baselineMs: 110, errRate: 0.1, n: 100 };
    const rounds = Array.from({ length: 20 }, (_, i) => g.wordsRound(DEFAULT_POLICY, [t], seeded(i)));
    const withCaps = rounds.filter((r) => r.words.some((w) => w.startsWith("T")));
    expect(withCaps.length).toBeGreaterThan(2);
    expect(withCaps.length).toBeLessThan(16);
    for (const r of withCaps) expect(r.targets).toContain("T");
  });

  it("lets a review word graduate once it has caught up", () => {
    const l = new Learner();
    l.global.n = 10_000;
    l.global.m = Math.log(100);
    const slow: KeyEvent[] = [[0, "p"], [100, "u"], [1500, "z"], [1600, "z"], [1700, "l"], [1800, "e"]];
    const fast: KeyEvent[] = [[0, "p"], [90, "u"], [180, "z"], [270, "z"], [360, "l"], [450, "e"]];
    let t = 1_000_000;
    l.update(analyze(["puzzle"], slow), t);
    expect(l.words.get("puzzle")!.due).toBeGreaterThan(0);
    for (let i = 0; i < 12 && l.words.get("puzzle")!.due > 0; i++) {
      t = l.words.get("puzzle")!.due + 1;
      l.update(analyze(["puzzle"], fast), t);
    }
    expect(l.words.get("puzzle")!.due).toBe(0);
    expect(l.words.get("puzzle")!.r).toBeGreaterThanOrEqual(3);
  });
});
