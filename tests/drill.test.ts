import { describe, expect, it } from "vitest";
import { analyze } from "../src/core/analysis";
import type { DrillItem, KeyEvent } from "../src/core/types";
import { BASE_DRILL_SHARE, buildDrill, drillArm, drillReadout, troubleSpot } from "../src/gen/drill";
import { seeded } from "../src/gen/rng";
import { foldRound } from "../src/model/fold";
import { Learner } from "../src/model/learner";
import { Vocab } from "../src/model/vocab";
import { DEFAULT_POLICY } from "../src/policy/policy";

const type = (text: string, step = 100): KeyEvent[] => [...text].map((c, i) => [i * step, c]);
/** "career" typed as "carrer", corrected */
const carrer: KeyEvent[] = [[0, "c"], [100, "a"], [200, "r"], [300, "r"], [400, "Backspace"], [500, "e"], [600, "e"], [700, "r"]];

const WORDS: [string, number][] = [
  "the", "career", "careers", "care", "cared", "careful", "referee", "agree", "free", "three", "street", "green", "degree",
  "growth", "grow", "ground", "group", "since", "piece", "place", "price", "voice", "dance", "chance", "office", "science",
].map((w, i) => [w, 6.5 - i * 0.05] as [string, number]);

describe("drills", () => {
  it("records where in a word the errors happen", () => {
    const l = new Learner();
    for (let i = 0; i < 3; i++) l.update(analyze(["career"], carrer, 400, { mode: "strict" }), i);
    expect(l.words.get("career")!.ep).toEqual({ 3: 3 });
    expect(troubleSpot("career", 3)).toBe("ree");
  });

  it("finds words review isn't fixing, and drill rounds never touch the statistics", () => {
    const v = new Vocab(WORDS);
    const l = new Learner();
    for (let i = 0; i < 6; i++) foldRound(l, v, analyze(["career"], carrer, 400, { mode: "strict" }), { purpose: "practice", kind: "words" }, i * 1000);
    const cand = l.drillCandidates();
    expect(cand[0]).toMatchObject({ word: "career", pos: 3 });
    const before = JSON.stringify([...l.words, ...l.bigrams, l.global]);
    foldRound(l, v, analyze(["career", "career"], type("career career")), { purpose: "practice", kind: "drill", drill: [] }, 9999);
    expect(JSON.stringify([...l.words, ...l.bigrams, l.global])).toBe(before);
    expect(l.totals.rounds).toBe(7);
  });

  it("builds a drill around the trouble spot and never shows a comparison word", () => {
    const v = new Vocab(WORDS);
    const l = new Learner();
    l.global.n = 5000;
    for (const w of ["career", "growth", "degree", "street", "careful", "office"]) {
      for (let i = 0; i < 6; i++) {
        const ev: KeyEvent[] = [[0, w[0]], [100, "x"], [200, "Backspace"], ...[...w.slice(1)].map((c, j) => [300 + j * 100, c] as KeyEvent)];
        foldRound(l, v, analyze([w], ev, 400, { mode: "strict" }), { purpose: "practice", kind: "words" }, i * 1000);
      }
    }
    const d = buildDrill(DEFAULT_POLICY, v, l, [], seeded(1), () => 1)!;
    expect(d.kind).toBe("drill");
    const drilled = d.drill!.filter((x) => x.arm === "drill").map((x) => x.word);
    const controls = d.drill!.filter((x) => x.arm === "control").map((x) => x.word);
    expect(drilled.length).toBeGreaterThan(0);
    for (const w of drilled) expect(d.words.filter((x) => x === w).length).toBeGreaterThanOrEqual(3);
    for (const w of controls) expect(d.words).not.toContain(w);
  });

  it("assigns arms by a fixed hash at roughly the control fraction", () => {
    expect(drillArm("career")).toBe(drillArm("career"));
    const words = Array.from({ length: 2000 }, (_, i) => `w${i}`);
    const share = words.filter((w) => drillArm(w) === "control").length / words.length;
    expect(share).toBeGreaterThan(0.2);
    expect(share).toBeLessThan(0.3);
  });

  it("adapts how often drills come up to the measured effect", () => {
    const l = new Learner();
    const log: DrillItem[] = [];
    const add = (word: string, arm: DrillItem["arm"], eNow: number) => {
      log.push({ word, arm, m: Math.log(150), e: 0.7, a: 5 });
      l.words.set(word, { n: 8, m: Math.log(150), a: 9, e: eNow, i: 0, ni: 0, first: 0, last: 0, due: 1, ivl: 1, f: 0, r: 0 });
    };
    expect(drillReadout(log, l).effect).toBeNull();
    expect(drillReadout(log, l).share).toBe(BASE_DRILL_SHARE);
    for (let i = 0; i < 8; i++) add(`d${i}`, "drill", 0.2 + (i % 2) * 0.05);
    for (let i = 0; i < 8; i++) add(`c${i}`, "control", 0.6 + (i % 2) * 0.05);
    const helps = drillReadout(log, l);
    expect(helps.effect!).toBeLessThan(0);
    expect(helps.share).toBeGreaterThan(BASE_DRILL_SHARE);
    // and the other way round: drilling doesn't help -> fewer drills, but never none
    for (let i = 0; i < 8; i++) l.words.get(`d${i}`)!.e = 0.9;
    const hurts = drillReadout(log, l);
    expect(hurts.share).toBeLessThan(BASE_DRILL_SHARE);
    expect(hurts.share).toBeGreaterThan(0);
  });

  it("keeps the drill log through save and load", () => {
    const l = new Learner();
    l.logDrill([{ word: "career", arm: "drill", m: 5, e: 0.7, a: 6 }]);
    l.logDrill([{ word: "career", arm: "drill", m: 4, e: 0.1, a: 20 }]); // first entry wins
    const copy = Learner.fromJSON(JSON.parse(JSON.stringify(l.toJSON())))!;
    expect(copy.drills).toEqual([{ word: "career", arm: "drill", m: 5, e: 0.7, a: 6 }]);
  });
});
