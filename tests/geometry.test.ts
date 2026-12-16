import { describe, expect, it } from "vitest";
import { analyze } from "../src/core/analysis";
import { KeyGeometry, presetMap, QWERTY } from "../src/core/keys";
import type { KeyEvent } from "../src/core/types";
import { describePair, expectedLog, fitGeometry, pairFeatures } from "../src/model/geometry";
import { Learner } from "../src/model/learner";

describe("finger movement", () => {
  it("knows fingers and movement kinds per layout", () => {
    expect(QWERTY.place("c")?.finger).toBe(QWERTY.place("e")?.finger); // left middle
    expect(describePair("ce", QWERTY)).toBe("the same finger twice");
    expect(describePair("th", QWERTY)).toBeNull(); // alternating hands
    expect(describePair(" b", QWERTY)).toBe("starting a word");
    // on Dvorak c and e are on different hands
    expect(describePair("ce", new KeyGeometry(presetMap("dvorak")))).toBeNull();
    expect(pairFeatures("k", "!", QWERTY)).not.toBeNull(); // shifted symbol of a known key
  });

  it("judges a same-finger pair against same-finger pairs, not the average", () => {
    // Synthetic typist: alternating/other pairs 90 ms, every same-finger pair 160 ms,
    // except "ce", which is 160 ms too (normal for its movement), and "ad" at 180 ms
    // (slow for an ordinary same-hand pair).
    const letters = "abcdefghijklmnoprstuvwy";
    const pairs: string[] = [];
    for (const a of letters) for (const b of letters) if (a !== b) pairs.push(a + b);
    const ms = (g: string) => {
      if (g === "ad") return 180;
      const f = pairFeatures(g[0], g[1], QWERTY)!;
      return f[1] ? 160 : f[3] ? 105 : 90;
    };
    const l = new Learner();
    const ev: KeyEvent[] = [];
    let t = 0;
    const words = pairs.slice(0, 300);
    const text = words.join(" ");
    for (let i = 0; i < text.length; i++) {
      const prev = text[i - 1];
      t += prev && prev !== " " && text[i] !== " " ? ms(prev + text[i]) : 95;
      ev.push([t, text[i]]);
    }
    for (let r = 0; r < 40; r++) l.update(analyze(words, ev), r);
    const m = fitGeometry(l.bigrams, QWERTY)!;
    expect(m).not.toBeNull();
    expect(Math.exp(m.beta[2])).toBeGreaterThan(1.4); // same finger costs extra
    const ce = l.bigrams.get("ce")!;
    expect(Math.exp(expectedLog(m, "ce")!) / Math.exp(ce.m)).toBeGreaterThan(0.85);
    const freq = new Map(pairs.slice(0, 300).map((p) => [p, 0.01]));
    const top = l.targets(freq, { errorPenaltyMs: 400, exploreBonus: 0, shrinkK: 8, freqExponent: 0.6, noiseMargin: 0.1 }).slice(0, 3);
    expect(top[0].gram).toBe("ad");
    expect(top.some((x) => x.gram === "ce")).toBe(false);
  });

  it("falls back to the plain average with little data", () => {
    expect(fitGeometry(new Learner().bigrams, QWERTY)).toBeNull();
  });

  it("still flags slow reaches: they are a skill, not an excuse", () => {
    // Fast on the home row (85 ms), slow on every pair landing off it (140 ms).
    const letters = "abcdefghijklmnoprstuvwy";
    const pairs: string[] = [];
    for (const a of letters) for (const b of letters) if (a !== b) pairs.push(a + b);
    const words = pairs.slice(0, 300);
    const text = words.join(" ");
    const ev: KeyEvent[] = [];
    let t = 0;
    for (let i = 0; i < text.length; i++) {
      const prev = text[i - 1];
      const off = QWERTY.place(text[i])?.row !== 2;
      t += prev && prev !== " " && text[i] !== " " ? (off ? 140 : 85) : 95;
      ev.push([t, text[i]]);
    }
    const l = new Learner();
    for (let r = 0; r < 40; r++) l.update(analyze(words, ev), r);
    const m = fitGeometry(l.bigrams, QWERTY)!;
    expect(Math.exp(m.beta[9])).toBeGreaterThan(1.3); // "off the home row" is measured...
    const freq = new Map(words.map((p) => [p, 0.01]));
    const top = l.targets(freq, { errorPenaltyMs: 400, exploreBonus: 0, shrinkK: 8, freqExponent: 0.6, noiseMargin: 0.1 }).slice(0, 10);
    // ...and the pairs it slows down are still the weak spots
    expect(top.every((x) => x.gram.length !== 2 || QWERTY.place(x.gram[1])?.row !== 2)).toBe(true);
    expect(top.length).toBe(10);
  });
});
