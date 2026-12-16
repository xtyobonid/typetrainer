import { describe, expect, it } from "vitest";
import { analyze } from "../src/core/analysis";
import type { KeyEvent } from "../src/core/types";
import { Generator } from "../src/gen/generator";
import { seeded } from "../src/gen/rng";
import { parseMonkeytypeCsv } from "../src/io/monkeytype";
import { Learner } from "../src/model/learner";
import { Vocab } from "../src/model/vocab";
import { DEFAULT_POLICY, makePolicy, validateParams } from "../src/policy/policy";

const WORDS: [string, number][] = [
  "the", "of", "and", "to", "in", "that", "with", "this", "from", "they", "have", "there", "think", "thing",
  "other", "these", "three", "those", "through", "weather", "whether", "rhythm", "zebra", "puzzle", "quiz",
  "jazz", "fizz", "buzz", "dizzy", "lazy", "crazy", "maze", "blaze", "glaze", "graze", "frozen", "dozen",
].map((w, i) => [w, 7 - i * 0.12] as [string, number]);

/** Type words with per-bigram delays: anything containing "z" is slow. */
function simulate(words: string[], rng = seeded(3)): KeyEvent[] {
  const text = words.join(" ");
  const ev: KeyEvent[] = [];
  let t = 0;
  for (let i = 0; i < text.length; i++) {
    const slow = text[i] === "z";
    t += (slow ? 260 : 90) + rng() * 20;
    ev.push([t, text[i]]);
  }
  return ev;
}

describe("Learner", () => {
  it("ranks a genuinely slow sequence above normal ones", () => {
    const v = new Vocab(WORDS);
    const l = new Learner();
    const rng = seeded(1);
    for (let r = 0; r < 30; r++) {
      const ws = Array.from({ length: 20 }, () => v.words[Math.floor(rng() * v.size)]);
      l.update(analyze(ws, simulate(ws, rng)), r);
    }
    const top = l.targets(v.ngramFreq, { errorPenaltyMs: 400, exploreBonus: 0, shrinkK: 8, freqExponent: 0.6, noiseMargin: 0.1 }).slice(0, 5);
    expect(top.every((t) => t.gram.includes("z"))).toBe(true);
    expect(l.typicalIki).toBeGreaterThan(80);
    expect(l.typicalIki).toBeLessThan(200);
  });

  it("schedules slow words for review and round-trips through JSON", () => {
    const l = new Learner();
    l.global.m = Math.log(100);
    const slow: KeyEvent[] = [[0, "p"], [100, "u"], [800, "z"], [900, "z"], [1000, "l"], [1100, "e"]];
    l.update(analyze(["puzzle"], slow), 1000);
    // One mildly slow attempt is not enough to queue a word...
    expect(l.words.get("puzzle")!.due).toBe(0);
    l.update(analyze(["puzzle"], slow), 1000);
    // ...a second one is.
    expect(l.words.get("puzzle")!.due).toBeGreaterThan(1000);
    expect(l.dueWords(1000 + 11 * 60_000, 5)).toEqual(["puzzle"]);
    const copy = Learner.fromJSON(JSON.parse(JSON.stringify(l.toJSON())))!;
    expect(copy.words.get("puzzle")).toEqual(l.words.get("puzzle"));
  });

  it("queues a clearly slow word at once, and a fluent attempt clears a first slip", () => {
    const l = new Learner();
    l.global.m = Math.log(100);
    l.global.n = 10_000; // a settled typical speed
    l.update(analyze(["puzzle"], [[0, "p"], [100, "u"], [1400, "z"], [1500, "z"], [1600, "l"], [1700, "e"]]), 1000);
    expect(l.words.get("puzzle")!.due).toBeGreaterThan(0);
    const fluent: KeyEvent[] = [[0, "t"], [100, "h"], [200, "e"], [300, "m"]];
    l.update(analyze(["them"], [[0, "t"], [100, "x"], [200, "Backspace"], [300, "h"], [400, "e"], [500, "m"]]), 1000);
    expect(l.words.get("them")!.s).toBe(1);
    l.update(analyze(["them"], fluent), 2000);
    expect(l.words.get("them")!.s).toBe(0);
    expect(l.words.get("them")!.due).toBe(0);
  });

  it("charges a letter typed too early to the pair, not to the skipped letter", () => {
    const l = new Learner();
    // "best" typed as "bet" + correction: the s was overtaken by the t
    l.update(analyze(["best"], [[0, "b"], [100, "e"], [200, "t"], [300, "Backspace"], [400, "s"], [500, "t"]]), 1);
    expect(l.bigrams.get("st")!.e).toBeGreaterThan(0);
    expect(l.chars.get("s")?.e ?? 0).toBe(0);
    expect(l.habits.errKinds.anticipation).toBe(1);
  });
});

describe("Generator", () => {
  const v = new Vocab(WORDS);
  const corpus = { train: ["The weather was lazy today.", "They think, therefore they are!"], heldout: ["Held out sentence here."] };

  it("never puts held-out words in practice", () => {
    // force some held-out words by using a large synthetic vocab
    const alpha = (i: number) => {
      let s = "";
      do {
        s += "abcdefghijklmnopqrstuvwxyz"[i % 26];
        i = Math.floor(i / 26);
      } while (i > 0);
      return s + "q";
    };
    const big = new Vocab(Array.from({ length: 2000 }, (_, i) => [alpha(i), 7 - i * 0.002] as [string, number]));
    const g = new Generator(big, corpus, () => new Learner());
    const held = new Set(big.words.filter((_, i) => big.heldout[i]));
    expect(held.size).toBeGreaterThan(50);
    for (let i = 0; i < 20; i++) {
      const spec = g.practice(DEFAULT_POLICY, seeded(i));
      if (spec.kind === "words") expect(spec.words.some((w) => held.has(w))).toBe(false);
    }
    const a = g.assessWords("2026-01-01");
    expect(a.words.every((w) => held.has(w))).toBe(true);
    expect(g.assessWords("2026-01-01")).toEqual(a); // deterministic per day
  });

  it("builds every round kind with the requested size", () => {
    const g = new Generator(v, corpus, () => new Learner());
    const w = g.wordsRound(DEFAULT_POLICY, g.targets(DEFAULT_POLICY), seeded(2));
    expect(w.words.length).toBeGreaterThan(20);
    expect(new Set(w.words).size).toBe(w.words.length);
    expect(g.prose(DEFAULT_POLICY, [], seeded(2)).words.length).toBeGreaterThan(3);
    const code = g.code(DEFAULT_POLICY, [], seeded(2));
    expect(code.words.join(" ")).toMatch(/[(){};=]/);
  });
});

describe("Policy", () => {
  it("clamps out-of-range values and normalises weights", () => {
    const { params, notes } = validateParams({ roundWords: 500, mix: { natural: 2, targeted: 2 }, bogus: 1 });
    expect(params.roundWords).toBe(80);
    expect(params.mix.natural + params.mix.targeted + params.mix.review + params.mix.explore).toBeCloseTo(1, 2);
    expect(notes.some((n) => n.includes("bogus"))).toBe(true);
    const p = makePolicy(params, "ai", "test", DEFAULT_POLICY.id, 123);
    expect(p.parentId).toBe(DEFAULT_POLICY.id);
    expect(p.id).toMatch(/^p/);
  });
});

describe("Monkeytype import", () => {
  it("parses the results CSV", () => {
    const csv = `_id,isPb,wpm,acc,rawWpm,consistency,charStats,mode,mode2,quoteLength,restartCount,testDuration,afkDuration,incompleteTestSeconds,punctuation,numbers,language,funbox,difficulty,lazyMode,blindMode,bailedOut,tags,timestamp
abc,true,107.2,97.5,110,80,"100;2;0;0",time,30,-1,0,30,0,0,false,false,english,none,normal,false,false,false,,1700000000000
def,false,85,95,90,75,"90;3;0;0",time,60,-1,0,60,0,0,false,false,english_10k,none,normal,false,false,false,,1700000100000`;
    const r = parseMonkeytypeCsv(csv);
    expect(r).toHaveLength(2);
    expect(r[0]).toMatchObject({ extId: "abc", wpm: 107.2, language: "english", mode: "time", mode2: "30" });
    expect(r[1].language).toBe("english_10k");
  });
});
