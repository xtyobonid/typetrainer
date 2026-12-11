import { describe, expect, it } from "vitest";
import { analyze } from "../src/core/analysis";
import { Engine } from "../src/core/engine";
import { BACKSPACE, CTRL_BACKSPACE, type KeyEvent } from "../src/core/types";

/** Type `text` key by key with a fixed interval. */
function keys(text: string, iki = 100, start = 0): KeyEvent[] {
  return [...text].map((k, i) => [start + i * iki, k] as KeyEvent);
}

describe("Engine", () => {
  it("completes on the final correct letter", () => {
    const e = new Engine(["ab", "cd"]);
    for (const k of "ab cd") e.apply(k);
    expect(e.done).toBe(true);
    expect(e.typed).toEqual(["ab", "cd"]);
  });

  it("ignores space on an empty word and allows extras", () => {
    const e = new Engine(["ab", "cd"]);
    expect(e.apply(" ")).toBe(false);
    for (const k of "abx") e.apply(k);
    expect(e.current).toBe("abx");
    e.apply(" ");
    expect(e.index).toBe(1);
  });

  it("only backspaces into a previous word that is wrong", () => {
    const ok = new Engine(["ab", "cd"]);
    for (const k of "ab ") ok.apply(k);
    expect(ok.apply(BACKSPACE)).toBe(false);

    const bad = new Engine(["ab", "cd"]);
    for (const k of "ax ") bad.apply(k);
    expect(bad.apply(BACKSPACE)).toBe(true);
    expect(bad.index).toBe(0);
    bad.apply(CTRL_BACKSPACE);
    expect(bad.current).toBe("");
  });
});

describe("analyze", () => {
  it("computes wpm for clean typing", () => {
    // 10 chars "abcd efghi" at 100ms -> 900ms; 10 correct chars => 2 words / 0.015 min
    const a = analyze(["abcd", "efghi"], keys("abcd efghi"));
    expect(a.summary.acc).toBe(1);
    expect(a.summary.wpm).toBeCloseTo(10 / 5 / (900 / 60000), 5);
    expect(a.transitions).toHaveLength(9);
    expect(a.words.every((w) => w.clean)).toBe(true);
    expect(a.words[1].initIki).toBe(100);
    expect(a.words[1].msPerKey).toBeCloseTo(100);
  });

  it("attributes the first error with bigram context and breaks transitions", () => {
    const ev: KeyEvent[] = [
      [0, "t"],
      [100, "g"], // wrong, expected h
      [200, BACKSPACE],
      [300, "h"],
      [400, "e"],
    ];
    const a = analyze(["the"], ev);
    const err = a.attempts.find((x) => !x.ok)!;
    expect(err.prev + err.ch).toBe("th");
    expect(err.typed).toBe("g");
    // t->g wrong, g->BS, BS->h (chain broken), h->e clean
    expect(a.transitions.map((t) => t.prev + t.ch)).toEqual(["he"]);
    expect(a.words[0].clean).toBe(false);
    expect(a.words[0].correct).toBe(true);
    expect(a.summary.corrections).toBe(1);
    // only first attempts count
    expect(a.attempts.filter((x) => x.ch === "h")).toHaveLength(1);
  });

  it("records cross-word context and counts hesitations", () => {
    const ev: KeyEvent[] = [
      [0, "a"],
      [100, "b"],
      [200, " "],
      [900, "c"], // long initiation
      [1000, "d"],
    ];
    const a = analyze(["ab", "cd"], ev, 400);
    const init = a.transitions.find((t) => t.pos === 0 && t.word === 1)!;
    expect(init.prev2 + init.prev + init.ch).toBe("b c");
    expect(a.summary.hesitations).toBe(1);
    expect(a.words[1].initIki).toBe(700);
  });

  it("ignores AFK gaps", () => {
    const a = analyze(["ab", "cd"], [[0, "a"], [100, "b"], [200, " "], [9000, "c"], [9100, "d"]]);
    expect(a.transitions.some((t) => t.iki > 3000)).toBe(false);
  });

  it("is deterministic (replay equals live)", () => {
    const ev = keys("hello wrold world", 90);
    expect(analyze(["hello", "world", "world"], ev)).toEqual(analyze(["hello", "world", "world"], ev));
  });
});
