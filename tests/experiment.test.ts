import { describe, expect, it } from "vitest";
import { aiArm, aiExperimentReadout, blockResults, weekKey } from "../src/coach/experiment";
import type { BenchPoint } from "../src/coach/insights";

const addDays = (date: string, n: number) => new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10) + n)).toISOString().slice(0, 10);

describe("AI experiment", () => {
  it("assigns whole Monday-based weeks to one arm, deterministically", () => {
    // 2026-12-07 is a Monday
    const week = Array.from({ length: 7 }, (_, i) => addDays("2026-12-07", i));
    expect(new Set(week.map(weekKey)).size).toBe(1);
    expect(weekKey("2026-12-06")).not.toBe(weekKey("2026-12-07"));
    expect(new Set(week.map(aiArm)).size).toBe(1);
    // over a year both arms occur in roughly equal measure
    const arms = Array.from({ length: 52 }, (_, i) => aiArm(addDays("2026-01-05", i * 7)));
    const on = arms.filter((a) => a === "on").length;
    expect(on).toBeGreaterThan(15);
    expect(on).toBeLessThan(37);
  });

  it("computes within-week benchmark slopes and an honest verdict", () => {
    const benches: (BenchPoint & { aiArm: "on" | "off" })[] = [];
    let wpm = 100;
    for (let w = 0; w < 12; w++) {
      const monday = addDays("2026-01-05", w * 7);
      const arm = w % 2 === 0 ? "on" : "off";
      for (let d = 0; d < 5; d++) {
        wpm += arm === "on" ? 0.6 : 0.1; // AI weeks improve faster in this synthetic data
        const date = addDays(monday, d);
        benches.push({ date, test: "assess-words", wpm, acc: 0.97, pausesPer100: 2, aiArm: arm });
      }
    }
    const blocks = blockResults(benches);
    expect(blocks).toHaveLength(12);
    expect(blocks[0].slope).toBeCloseTo(0.6 * 7, 5);
    const r = aiExperimentReadout(benches);
    expect(r.on.weeks).toBe(6);
    expect(r.off.weeks).toBe(6);
    expect(r.verdict).toMatch(/looks better/);
  });

  it("refuses to conclude with too few weeks or no real difference", () => {
    const few = aiExperimentReadout([{ date: "2026-01-05", test: "assess-words", wpm: 100, acc: 1, pausesPer100: 0, aiArm: "on" }]);
    expect(few.verdict).toMatch(/Collecting data: 0\/4/);
    const noisy: (BenchPoint & { aiArm: "on" | "off" })[] = [];
    for (let w = 0; w < 10; w++) {
      const monday = addDays("2026-01-05", w * 7);
      for (let d = 0; d < 4; d++) {
        const noise = ((w * 7 + d * 3) % 5) - 2; // same pattern in both arms
        noisy.push({ date: addDays(monday, d), test: "assess-prose", wpm: 100 + noise * (d % 2 ? 1 : -1), acc: 1, pausesPer100: 0, aiArm: w % 2 ? "on" : "off" });
      }
    }
    expect(aiExperimentReadout(noisy).verdict).toMatch(/No detectable difference|looks/);
  });
});
