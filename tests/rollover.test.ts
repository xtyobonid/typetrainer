import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { computeMetrics } from "../src/core/metrics";
import { analyze } from "../src/core/analysis";
import type { KeyEvent } from "../src/core/types";
import { Learner } from "../src/model/learner";

describe("rollover", () => {
  // "abcd" at 100 ms per key; each key held 150 ms -> every next key overlaps the previous by 50 ms
  const events: KeyEvent[] = [..."abcdefghijklmnop"].map((k, i) => [i * 100, k] as KeyEvent);
  const ups = events.map(([t]) => t + 150);

  it("measures overlap and dwell per transition", () => {
    const a = analyze(["abcdefghijklmnop"], events, 400, { ups });
    const known = a.transitions.filter((t) => t.overlap !== null);
    // the round's last two keystrokes are excluded (their releases often arrive after the round ends)
    expect(known).toHaveLength(a.transitions.length - 2);
    expect(known.every((t) => t.overlap === 50)).toBe(true);
    expect(a.dwells).toHaveLength(events.length - 2);
    expect(a.dwells.every((d) => d === 150)).toBe(true);
    const m = computeMetrics(a, () => false);
    expect(m.rolloverRate).toBe(1);
    expect(m.overlapMs).toBe(50);
    expect(m.dwellMedian).toBe(150);
  });

  it("treats missing releases as unknown, not as 'no rollover'", () => {
    const partial = ups.map((u, i) => (i % 2 ? -1 : u - 120)); // released 30 ms after press: no overlap
    const a = analyze(["abcdefghijklmnop"], events, 400, { ups: partial });
    const known = a.transitions.filter((t) => t.overlap !== null);
    expect(known.length).toBe(7); // previous key (even index) has a release, minus the excluded final tail
    expect(known.every((t) => t.overlap! < 0)).toBe(true);
    expect(analyze(["abcdefghijklmnop"], events).transitions.every((t) => t.overlap === null)).toBe(true);
  });

  it("feeds per-sequence and global rollover into the model", () => {
    const l = new Learner();
    for (let r = 0; r < 5; r++) l.update(analyze(["abcdefghijklmnop"], events, 400, { ups }), r);
    expect(l.global.o).toBeCloseTo(1);
    expect(l.bigrams.get("ab")!.o).toBeCloseTo(1);
    expect(l.global.dwell).toBeCloseTo(150);
  });
});

describe("source files", () => {
  it("are valid UTF-8 without mojibake (guards against ANSI round-trips)", () => {
    const files: string[] = [];
    const walk = (d: string) => {
      for (const f of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, f.name);
        if (f.isDirectory()) walk(p);
        else if (/\.(ts|css|html)$/.test(f.name)) files.push(p);
      }
    };
    for (const d of ["src", "tests", "server"]) walk(d);
    files.push("index.html");
    for (const f of files) {
      const buf = fs.readFileSync(f);
      const text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
      expect(/\u00c2[\u00a0-\u00bf]|\u00e2\u20ac|\u00e2\u2020|\u00c3[\u0080-\u00bf]/.test(text), f).toBe(false);
    }
  });
});
