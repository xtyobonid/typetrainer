import { describe, expect, it } from "vitest";
import { analyze } from "../src/core/analysis";
import type { KeyEvent, RoundRecord, RoundSpec } from "../src/core/types";
import { seeded } from "../src/gen/rng";
import { foldRound } from "../src/model/fold";
import { Learner } from "../src/model/learner";
import { accuracy, CALIBRATION_ROUNDS, outcomeOf, passageDifficulty, Projector, SESSION_GAP_MS } from "../src/model/projection";
import { Vocab } from "../src/model/vocab";
import { migrateUi } from "../src/settings";
import { fingerOf, KeyGeometry, presetMap, QWERTY } from "../src/core/keys";

const WORDS: [string, number][] = [
  "the", "of", "and", "to", "in", "that", "with", "this", "from", "they", "have", "there", "think", "thing",
  "other", "these", "three", "those", "through", "zebra", "puzzle", "quiz", "jazz", "fizz", "buzz", "lazy", "maze",
].map((w, i) => [w, 7 - i * 0.12] as [string, number]);

/** Typist: "z" is slow; `speed` scales everything (a good or bad day). */
function simulate(words: string[], rng: () => number, speed = 1): KeyEvent[] {
  const text = words.join(" ");
  const ev: KeyEvent[] = [];
  let t = 0;
  for (let i = 0; i < text.length; i++) {
    t += ((text[i] === "z" ? 260 : 90) + rng() * 30) * speed;
    ev.push([Math.round(t * 10) / 10, text[i]]);
  }
  return ev;
}

function spec(words: string[]): RoundSpec {
  return { kind: "words", purpose: "practice", words, sources: words.map(() => "natural"), targets: [], policyId: "p", spaceMode: "strict" };
}

/** Records the way App.record does: project from the model before the round, fold, then learn. */
function play(L: Learner, P: Projector, v: Vocab, words: string[], ts: number, rng: () => number, speed = 1) {
  const s = spec(words);
  const proj = P.project(s, L, ts);
  const events = simulate(words, rng, speed);
  const an = analyze(words, events, 400, { mode: "strict" });
  const rec: RoundRecord = { ...s, ts, date: "2026-01-01", events, aborted: false, summary: an.summary, metrics: {}, projection: proj, appVersion: "test" };
  const out = outcomeOf(an);
  foldRound(L, v, an, s, ts + an.summary.durationMs);
  return { proj, rec, ev: P.observe(rec, proj, out) };
}

describe("passage difficulty", () => {
  it("expects passages full of slow sequences to take longer", () => {
    const v = new Vocab(WORDS);
    const L = new Learner();
    const rng = seeded(1);
    for (let r = 0; r < 30; r++) {
      const ws = Array.from({ length: 20 }, () => v.words[Math.floor(rng() * v.size)]);
      L.update(analyze(ws, simulate(ws, rng)), r);
    }
    const easy = passageDifficulty({ words: ["the", "other", "think", "that", "these", "three"] }, L);
    const hard = passageDifficulty({ words: ["jazz", "fizz", "buzz", "maze", "puzzle", "lazy"] }, L);
    expect(hard.cleanMs / hard.chars).toBeGreaterThan((1.3 * easy.cleanMs) / easy.chars);
    // ...and roughly at the right level: ~105 ms mean interval for plain text
    const perKey = easy.cleanMs / (easy.chars - 1);
    expect(perKey).toBeGreaterThan(85);
    expect(perKey).toBeLessThan(135);
  });
});

describe("Projector", () => {
  it("learns this typist's level, beats nothing-learned, and keeps calibrated ranges", () => {
    const v = new Vocab(WORDS);
    const L = new Learner();
    const P = new Projector();
    const rng = seeded(7);
    let ts = Date.UTC(2026, 0, 1, 9);
    for (let r = 0; r < 120; r++) {
      const ws = Array.from({ length: 25 }, () => v.words[Math.floor(rng() * v.size)]);
      play(L, P, v, ws, ts, rng);
      ts += 60_000;
    }
    const late = P.evaluations.filter((e) => e.n >= CALIBRATION_ROUNDS);
    const a = accuracy(late)!;
    expect(a.n).toBe(100);
    expect(a.mape).toBeLessThan(0.06);
    expect(Math.abs(a.bias)).toBeLessThan(0.03);
    expect(a.within).toBeGreaterThan(0.6);
  });

  it("projects only from what came before: replaying the same log reproduces every projection", () => {
    const v = new Vocab(WORDS);
    const runs = [0, 1].map(() => {
      const L = new Learner();
      const P = new Projector();
      const rng = seeded(11);
      const out: number[] = [];
      let ts = Date.UTC(2026, 0, 1, 9);
      for (let r = 0; r < 30; r++) {
        const ws = Array.from({ length: 15 }, () => v.words[Math.floor(rng() * v.size)]);
        out.push(play(L, P, v, ws, ts, rng, r % 7 === 0 ? 1.3 : 1).proj.wpm);
        ts += r === 15 ? 3 * 3_600_000 : 90_000;
      }
      return { out, P };
    });
    expect(runs[1].out).toEqual(runs[0].out);
    // and the persisted state continues identically
    const copy = Projector.fromJSON(JSON.parse(JSON.stringify(runs[0].P.toJSON())))!;
    const L = new Learner();
    const s = spec(["the", "jazz", "other"]);
    expect(copy.project(s, L, 5e12)).toEqual(runs[0].P.project(s, L, 5e12));
  });

  it("treats a long break as a new session", () => {
    const v = new Vocab(WORDS);
    const L = new Learner();
    const P = new Projector();
    const rng = seeded(3);
    const t0 = Date.UTC(2026, 0, 1, 9);
    const { rec } = play(L, P, v, ["the", "other"], t0, rng);
    const end = rec.ts + rec.summary.durationMs;
    const soon = P.project(spec(["the"]), L, end + 60_000).x;
    const later = P.project(spec(["the"]), L, end + SESSION_GAP_MS + 60_000).x;
    expect(soon[4]).toBeCloseTo(0.5); // second round of the session
    expect(later[4]).toBe(1); // first round of a new one
    expect(later[6]).toBeGreaterThan(soon[6]); // longer rest
  });

  it("does not learn from aborted rounds, but counts them in the session", () => {
    const L = new Learner();
    const P = new Projector();
    const s = spec(["the", "other"]);
    const proj = P.project(s, L, 1000);
    const events = simulate(["the"], seeded(1));
    const an = analyze(s.words, events, 400, { mode: "strict" });
    const ev = P.observe({ ...s, ts: 1000, aborted: true, summary: an.summary }, proj, outcomeOf(an));
    expect(ev).toBeNull();
    expect(P.rounds).toBe(0);
    expect(P.project(s, L, 2000 + an.summary.durationMs).x[4]).toBeCloseTo(0.5);
  });

  it("rejects state from another version", () => {
    expect(Projector.fromJSON({ v: 999 })).toBeNull();
    expect(Projector.fromJSON(null)).toBeNull();
  });
});

describe("projection setting", () => {
  it("defaults to showing it after rounds", () => {
    expect(migrateUi({}).projection).toBe("after");
    expect(migrateUi({ projection: "before" }).projection).toBe("before");
    expect(migrateUi({ projection: "bogus" }).projection).toBe("after");
  });
});

describe("finger mapping", () => {
  it("follows standard touch-typing fingering on the layout in use", () => {
    expect(fingerOf(QWERTY.code("a"))).toBe("LP");
    expect(fingerOf(QWERTY.code("g"))).toBe("LI");
    expect(fingerOf(QWERTY.code("h"))).toBe("RI");
    expect(fingerOf(QWERTY.code("P"))).toBe("RP");
    expect(fingerOf(QWERTY.code("("))).toBe("RR"); // shifted 9
    expect(fingerOf(QWERTY.code("2"))).toBe("LR");
    expect(fingerOf(QWERTY.code(" "))).toBe("T");
    const dvorak = new KeyGeometry(presetMap("dvorak"));
    expect(fingerOf(dvorak.code("o"))).toBe("LR"); // o sits on the S key in Dvorak
  });
});

describe("word model", () => {
  it("learns that rare words are slower than their letter sequences suggest", () => {
    const v = new Vocab(WORDS);
    const zipf = (w: string) => {
      const r = v.rank.get(w);
      return r === undefined ? undefined : v.zipf[r];
    };
    const L = new Learner();
    const P = new Projector();
    const rng = seeded(5);
    let ts = Date.UTC(2026, 0, 1, 9);
    for (let r = 0; r < 60; r++) {
      const words = Array.from({ length: 25 }, () => v.words[Math.floor(rng() * v.size)]);
      // the typist hesitates on the rarer half of the list, whatever its letters
      const text = words.join(" ");
      const events: KeyEvent[] = [];
      let t = 0;
      let wi = 0;
      for (const c of text) {
        if (c === " ") wi++;
        t += 90 + rng() * 30 + (v.rank.get(words[wi])! >= v.size / 2 ? 40 : 0);
        events.push([Math.round(t), c]);
      }
      const s = spec(words);
      const proj = P.project(s, L, ts, zipf);
      const an = analyze(words, events, 400, { mode: "strict" });
      const out = outcomeOf(an, { spec: s, learner: L, zipf });
      foldRound(L, v, an, s, ts + an.summary.durationMs);
      P.observe({ ...s, ts, aborted: false, summary: an.summary }, proj, out);
      ts += 60_000;
    }
    const freq = P.wordWeights().coef.find((c) => c.name.startsWith("frequency"))!;
    expect(P.wordWeights().n).toBeGreaterThan(1000);
    expect(freq.v).toBeLessThan(-0.05); // more frequent -> faster than its sequences
  });
});
