import { describe, expect, it } from "vitest";
import { fatigueCurve } from "../src/coach/report";
import { habitSummary } from "../src/coach/insights";
import { analyze } from "../src/core/analysis";
import { classifyError, handOf, KeyGeometry, LAYOUTS, matchPreset, presetMap, QWERTY } from "../src/core/keys";
import { computeMetrics } from "../src/core/metrics";
import type { KeyEvent, RoundRecord } from "../src/core/types";
import { cleanText } from "../src/gen/custom";
import { Generator } from "../src/gen/generator";
import { seeded } from "../src/gen/rng";
import { Learner } from "../src/model/learner";
import { Vocab } from "../src/model/vocab";
import { DEFAULT_POLICY } from "../src/policy/policy";
import { migrateUi } from "../src/settings";
import { bindingProblem, matchKey } from "../src/ui/keybinds";

const type = (text: string, step = 100): KeyEvent[] => [...text].map((c, i) => [i * step, c]);

describe("error kinds", () => {
  it("classifies slips", () => {
    expect(classifyError("s", "t", "e", "t")).toBe("anticipation");
    expect(classifyError("s", " ", "e", " ")).toBe("early-sep");
    expect(classifyError("s", "d", "e", "t")).toBe("adjacent");
    expect(classifyError("t", "e", "e", "s")).toBe("double");
    expect(classifyError("T", "t", " ", "h")).toBe("shift");
    expect(classifyError(" ", "x", "e", "n")).toBe("overrun");
    expect(classifyError("a", "p", " ", "n")).toBe("other");
  });

  it("tags attempts in analysis and measures time lost to mistakes", () => {
    const ev: KeyEvent[] = [[0, "b"], [100, "e"], [200, "t"], [500, "Backspace"], [700, "s"], [800, "t"]];
    const an = analyze(["best"], ev, 400, { mode: "strict" });
    const err = an.attempts.find((a) => !a.ok)!;
    expect(err).toMatchObject({ ch: "s", next: "t", typed: "t", kind: "anticipation" });
    // wrong t (100) + backspace (300) + re-entry s (200) = 600 of 800 active ms
    expect(an.lostMs).toBe(600);
    const m = computeMetrics(an, () => false);
    expect(m.err_anticipation).toBe(1);
    expect(m.lostShare).toBeCloseTo(0.75, 5);
    expect(analyze(["best"], type("best"), 400).lostMs).toBe(0);
  });
});

describe("keyboard layouts", () => {
  it("uses the layout for neighbour-key slips", () => {
    const dvorak = new KeyGeometry(presetMap("dvorak"));
    // e and u are neighbours on Dvorak's home row, not on QWERTY
    expect(classifyError("e", "u", " ", "n", QWERTY)).toBe("other");
    expect(classifyError("e", "u", " ", "n", dvorak)).toBe("adjacent");
    const qwertz = new KeyGeometry(presetMap("qwertz"));
    expect(qwertz.adjacent("z", "t")).toBe(true);
    expect(QWERTY.adjacent("z", "t")).toBe(false);
  });

  it("recognises a detected layout map", () => {
    expect(matchPreset(presetMap("colemak"))).toBe("colemak");
    expect(matchPreset(presetMap("qwerty"))).toBe("qwerty");
    const odd = { ...presetMap("qwerty"), KeyA: "x", KeyS: "y", KeyD: "z" };
    expect(matchPreset(odd)).toBeNull();
  });

  it("every preset covers the main block", () => {
    for (const name of Object.keys(LAYOUTS)) {
      const m = presetMap(name);
      expect(Object.keys(m).filter((c) => c.startsWith("Key"))).toHaveLength(26);
    }
  });
});

describe("Shift", () => {
  it("maps physical keys to hands", () => {
    expect(handOf("KeyT")).toBe("L");
    expect(handOf("KeyY")).toBe("R");
    expect(handOf("Digit9")).toBe("R");
    expect(handOf("Space")).toBeNull();
  });

  it("records which Shift was used relative to the key's hand", () => {
    const ev: KeyEvent[] = [[0, "T"], [100, "o"], [200, " "], [300, "J"], [400, "o"]];
    const codes = ["KeyT", "KeyO", "Space", "KeyJ", "KeyO"];
    const an = analyze(["To", "Jo"], ev, 400, { codes, shifts: [[0, "L", 60], [3, "L", 80]] });
    expect(an.shifts).toEqual([
      { side: "L", hand: "L", lead: 60, ok: true },
      { side: "L", hand: "R", lead: 80, ok: true },
    ]);
    const l = new Learner();
    l.update(an, 1);
    expect(l.habits).toMatchObject({ shiftN: 2, shiftSame: 1, shiftL: 2 });
  });
});

describe("habit summary", () => {
  it("ranks error kinds and needs enough Shift data", () => {
    const hs = habitSummary({ errKinds: { adjacent: 2, anticipation: 6 }, lostMs: 100, activeMs: 1000, shiftN: 5, shiftSame: 5, shiftLead: 0, shiftLeadN: 0, shiftL: 0, shiftR: 0 })!;
    expect(hs.kinds[0]).toMatchObject({ kind: "anticipation", share: 0.75 });
    expect(hs.lostShare).toBeCloseTo(0.1);
    expect(hs.sameHandShift).toBeNull();
  });
});

describe("keybinds", () => {
  const ev = (key: string, mods: Partial<KeyboardEvent> = {}) => ({ key, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...mods }) as KeyboardEvent;
  it("matches combos exactly", () => {
    expect(matchKey(ev("Tab"), "Tab")).toBe(true);
    expect(matchKey(ev("Tab", { shiftKey: true }), "Tab")).toBe(false);
    expect(matchKey(ev("Tab", { shiftKey: true }), "Shift+Tab")).toBe(true);
    expect(matchKey(ev("R", { ctrlKey: true, shiftKey: true }), "Ctrl+Shift+r")).toBe(true);
  });
  it("refuses keys that type text", () => {
    expect(bindingProblem("r", [])).toMatch(/types text/);
    expect(bindingProblem("Shift+r", [])).toMatch(/types text/);
    expect(bindingProblem("Space", [])).toMatch(/types text/);
    expect(bindingProblem("Ctrl+Alt+q", [])).toMatch(/AltGr/);
    expect(bindingProblem("Tab", ["Tab"])).toMatch(/already/);
    expect(bindingProblem("F2", ["Tab"])).toBeNull();
    expect(bindingProblem("Ctrl+Enter", [])).toBeNull();
  });
});

describe("settings", () => {
  it("migrates v0.7 settings", () => {
    const ui = migrateUi({ captions: false, cardEvery: 6, codeRounds: "off" });
    expect(ui.captions).toBe(false);
    expect(ui.kinds.code).toBe("off");
    expect(ui.cardMinutes).toBe(3);
    expect("cardEvery" in ui).toBe(false);
    expect(ui.keys.skip).toBe("Tab");
    expect(migrateUi({ kinds: { words: "off", prose: "off", code: "off" } }).kinds.words).toBe("normal");
  });
});

describe("your own texts", () => {
  it("cleans pasted text into typeable sentences", () => {
    const s = cleanText("Hi Sam \u2014 thanks for the \u201Cquick\u201D reply. Let\u2019s meet at 10.\n\nOk. Caf\u00e9 is closed tomorrow, sadly!");
    expect(s).toEqual(['Hi Sam - thanks for the "quick" reply.', "Let's meet at 10.", "is closed tomorrow, sadly!"]);
  });

  it("serves them in prose rounds at the chosen share", () => {
    const v = new Vocab([["the", 7], ["of", 6.8]]);
    const g = new Generator(v, { train: ["Corpus sentence one.", "Corpus sentence two."], heldout: [] }, () => new Learner());
    g.customSentences = ["My own words here.", "Another line of mine."];
    g.customShare = 1;
    const r = g.prose(DEFAULT_POLICY, [], seeded(1));
    expect(r.sources.every((s) => s === "custom")).toBe(true);
    g.customShare = 0;
    expect(g.prose(DEFAULT_POLICY, [], seeded(1)).sources[0]).toBe("prose");
  });

  it("limits word rounds to the everyday vocabulary when asked", () => {
    const words: [string, number][] = Array.from({ length: 400 }, (_, i) => [`w${String.fromCharCode(97 + (i % 26))}${i}`, 7 - i * 0.01]);
    const v = new Vocab(words);
    const g = new Generator(v, { train: [], heldout: [] }, () => new Learner());
    const p = { ...DEFAULT_POLICY, params: { ...DEFAULT_POLICY.params, vocabLimit: 100, exploreZipfMax: 7 } };
    const r = g.wordsRound(p, g.targets(p), seeded(3));
    expect(r.words.length).toBeGreaterThan(10);
    expect(r.words.every((w) => (v.rank.get(w) ?? 0) < 100)).toBe(true);
  });
});

describe("fatigue", () => {
  it("compares later rounds with the start of the same session", () => {
    const mk = (ts: number, wpm: number) => ({ ts, purpose: "practice", kind: "words", aborted: false, summary: { durationMs: 60_000, wpm, wordsTyped: 30 } }) as unknown as RoundRecord;
    const session = (t0: number) => Array.from({ length: 30 }, (_, i) => mk(t0 + i * 61_000, i < 10 ? 100 : 90));
    const f = fatigueCurve([...session(0), ...session(10 * 3_600_000)]);
    expect(f.sessions).toBe(2);
    expect(f.buckets[0].rel).toBeCloseTo(0, 5);
    expect(f.buckets[1].rel).toBeCloseTo(-0.1, 5);
  });
});
