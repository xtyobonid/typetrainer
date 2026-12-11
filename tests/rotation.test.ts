import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { Generator } from "../src/gen/generator";
import { Learner } from "../src/model/learner";
import { Vocab } from "../src/model/vocab";

const alpha = (i: number) => {
  let s = "";
  do {
    s += "abcdefghijklmnopqrstuvwxyz"[i % 26];
    i = Math.floor(i / 26);
  } while (i > 0);
  return s + "q";
};

describe("held-out rotation", () => {
  const v = new Vocab(Array.from({ length: 8000 }, (_, i) => [alpha(i), 7 - i * 0.0005] as [string, number]));
  const g = new Generator(v, { train: [], heldout: ["Held out."] }, () => new Learner());
  const day = (i: number) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);

  function simulate(rotate: boolean, days: number) {
    const seen = new Map<string, number>();
    const zipfs: number[] = [];
    for (let d = 0; d < days; d++) {
      const spec = g.assessWords(day(d), rotate ? (w) => seen.get(w) ?? 0 : () => 0);
      for (const w of spec.words) {
        seen.set(w, (seen.get(w) ?? 0) + 1);
        zipfs.push(v.zipf[v.rank.get(w)!]);
      }
    }
    const repeats = [...seen.values()].reduce((a, n) => a + n - 1, 0);
    return { repeats, meanZipf: zipfs.reduce((a, b) => a + b, 0) / zipfs.length };
  }

  it("spreads benchmarks over fresh words without changing difficulty", () => {
    // ~770 held-out words here; 15 days x 40 = 600 draws fit in the pool
    const fixed = simulate(false, 15);
    const rot = simulate(true, 15);
    expect(rot.repeats).toBeLessThan(fixed.repeats);
    expect(Math.abs(rot.meanZipf - fixed.meanZipf)).toBeLessThan(0.1);
  });

  it("on the real vocabulary: fewer repeats over 120 days, same difficulty", () => {
    const real = new Vocab(JSON.parse(fs.readFileSync("public/data/words.json", "utf-8")));
    const rg = new Generator(real, { train: [], heldout: ["x."] }, () => new Learner());
    const run = (rotate: boolean) => {
      const seen = new Map<string, number>();
      let z = 0;
      let n = 0;
      for (let d = 0; d < 120; d++) {
        for (const w of rg.assessWords(day(d), rotate ? (x) => seen.get(x) ?? 0 : () => 0).words) {
          seen.set(w, (seen.get(w) ?? 0) + 1);
          z += real.zipf[real.rank.get(w)!];
          n++;
        }
      }
      const repeats = [...seen.values()].reduce((a, k) => a + k - 1, 0) / n;
      return { repeats, zipf: z / n };
    };
    const fixed = run(false);
    const rot = run(true);
    console.log(`repeat share: fixed ${(fixed.repeats * 100).toFixed(1)}% vs rotating ${(rot.repeats * 100).toFixed(1)}%; mean zipf ${fixed.zipf.toFixed(3)} vs ${rot.zipf.toFixed(3)}`);
    expect(rot.repeats).toBeLessThan(fixed.repeats * 0.8);
    expect(Math.abs(rot.zipf - fixed.zipf)).toBeLessThan(0.05);
  });

  it("is deterministic for a given day and history", () => {
    const seen = () => 0;
    expect(g.assessWords("2026-03-01", seen)).toEqual(g.assessWords("2026-03-01", seen));
    expect(g.assessWords("2026-03-01").words).toHaveLength(40);
    expect(g.assessWords("2026-03-01").words.every((w) => v.isHeldOut(w))).toBe(true);
  });
});
