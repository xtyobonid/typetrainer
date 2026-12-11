import { describe, expect, it } from "vitest";
import { analyze } from "../src/core/analysis";
import { Engine } from "../src/core/engine";
import { BACKSPACE, type KeyEvent } from "../src/core/types";
import { codeLines, fillTemplate } from "../src/gen/code";
import { Generator } from "../src/gen/generator";
import { layoutCodeText, layoutLines, parseCodeText } from "../src/gen/layout";
import { seeded } from "../src/gen/rng";
import { Learner } from "../src/model/learner";
import { Vocab } from "../src/model/vocab";
import { DEFAULT_POLICY } from "../src/policy/policy";

const keys = (s: string, iki = 100): KeyEvent[] => [...s].map((k, i) => [i * iki, k] as KeyEvent);

describe("strict space", () => {
  it("inserts a mid-word space as an error instead of skipping", () => {
    const e = new Engine(["hello", "world"], "strict");
    for (const k of "hel ") e.apply(k);
    expect(e.index).toBe(0);
    expect(e.current).toBe("hel ");
    e.apply(BACKSPACE);
    for (const k of "lo world") e.apply(k);
    expect(e.done).toBe(true);
    expect(e.typed).toEqual(["hello", "world"]);
  });

  it("still ignores a space on an empty word and advances past a wrong full-length word", () => {
    const e = new Engine(["ab", "cd"], "strict");
    expect(e.apply(" ")).toBe(false);
    for (const k of "ax ") e.apply(k);
    expect(e.index).toBe(1);
  });

  it("skip mode keeps the old behaviour (old recordings replay identically)", () => {
    const e = new Engine(["hello", "world"]);
    for (const k of "hel ") e.apply(k);
    expect(e.index).toBe(1);
  });

  it("analysis attributes the early space as an error on the missing letter", () => {
    const ev: KeyEvent[] = [[0, "h"], [100, "e"], [200, " "], [300, BACKSPACE], [400, "y"], [500, " "], [600, "a"]];
    const a = analyze(["hey", "a"], ev, 400, { mode: "strict" });
    const err = a.attempts.find((x) => !x.ok)!;
    expect(err.ch).toBe("y");
    expect(err.typed).toBe(" ");
    expect(a.words[0].correct).toBe(true);
    expect(a.summary.wordsCorrect).toBe(2);
  });
});

describe("multi-line code", () => {
  it("lays out lines with separators and indentation", () => {
    const laid = layoutLines([
      { indent: 0, text: "if (x) {" },
      { indent: 1, text: "return y;" },
      { indent: 0, text: "}" },
    ]);
    expect(laid.words).toEqual(["if", "(x)", "{", "return", "y;", "}"]);
    expect(laid.seps).toEqual([" ", " ", "\n", " ", "\n", " "]);
    expect(laid.indent).toEqual([0, 0, 0, 1, 1, 0]);
    expect(parseCodeText("def f():\n    return 1\n\n    pass").map((l) => l.indent)).toEqual([0, 1, 1]);
    expect(layoutCodeText("a b\n\tc").indent).toEqual([0, 0, 1]);
  });

  it("expects Enter at line ends and records newline context", () => {
    const words = ["x;", "y;"];
    const a = analyze(words, keys("x;\ny;"), 400, { seps: ["\n", " "], mode: "strict" });
    expect(a.summary.acc).toBe(1);
    expect(a.transitions.map((t) => t.prev + t.ch)).toContain(";\n");
    expect(a.transitions.map((t) => t.prev + t.ch)).toContain("\ny");
    // a space where Enter was expected advances but counts as an error
    const b = analyze(words, keys("x; y;"), 400, { seps: ["\n", " "], mode: "strict" });
    expect(b.attempts.find((x) => !x.ok)?.ch).toBe("\n");
  });

  it("generates balanced, indented blocks", () => {
    const rng = seeded(4);
    const pick = (l: string[]) => l[Math.floor(rng() * l.length)];
    const fill = (t: string) => fillTemplate(t, () => "item", rng);
    for (let i = 0; i < 20; i++) {
      const js = codeLines("js", 6, pick, fill, rng);
      expect(js.length).toBeGreaterThanOrEqual(6);
      const text = js.map((l) => l.text).join("\n");
      expect((text.match(/\{/g) ?? []).length).toBe((text.match(/\}/g) ?? []).length);
      expect(js.some((l) => l.indent > 0) || js.every((l) => !l.text.endsWith("{"))).toBe(true);
    }
    const py = codeLines("py", 6, pick, fill, rng);
    expect(py.some((l) => l.text.endsWith(":"))).toBe(true);
  });

  it("code rounds carry separators and indentation", () => {
    const v = new Vocab([["the", 7], ["item", 5], ["value", 5], ["count", 5]]);
    const g = new Generator(v, { train: ["A sentence here."], heldout: [] }, () => new Learner());
    const spec = g.code(DEFAULT_POLICY, [], seeded(9));
    expect(spec.seps).toHaveLength(spec.words.length);
    expect(spec.seps!.filter((s) => s === "\n").length).toBeGreaterThanOrEqual(5);
  });

  it("never produces code rounds when their weight is zero (code rounds switched off)", () => {
    const v = new Vocab([["the", 7], ["item", 5], ["value", 5], ["count", 5]]);
    const g = new Generator(v, { train: ["A sentence here."], heldout: [] }, () => new Learner());
    const off = { ...DEFAULT_POLICY, params: { ...DEFAULT_POLICY.params, kindWeights: { ...DEFAULT_POLICY.params.kindWeights, code: 0 } } };
    const kinds = new Set(Array.from({ length: 200 }, (_, i) => g.practice(off, seeded(i)).kind));
    expect(kinds.has("code")).toBe(false);
    expect(kinds.has("words") && kinds.has("prose")).toBe(true);
  });
});
