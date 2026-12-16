import type { DrillItem, RoundSpec, Source } from "../core/types";
import type { DrillCandidate, Learner, Target } from "../model/learner";
import type { Vocab } from "../model/vocab";
import type { Policy } from "../policy/policy";
import { hashString, shuffle, type Rng } from "./rng";

/**
 * Short, occasional drill rounds for words that spaced review is not fixing
 * (e.g. "career" typed as "carrer" again and again) and for one weak letter pair.
 *
 * Why this shape: blocked repetition makes the item faster within minutes, but
 * in motor-learning studies much of that gain does not last, while varied and
 * spaced practice is retained better (contextual interference). So the repeats
 * are few, wrapped around other words sharing the trouble spot, drill rounds do
 * not count toward any statistics, and a quarter of eligible words are left out
 * on purpose so the app can measure whether drilling actually helps this user.
 */

/** Share of stuck words never drilled (comparison arm). */
export const DRILL_CONTROL_FRACTION = 0.25;
/** Drill rounds as a share of practice rounds before any evidence is in. */
export const BASE_DRILL_SHARE = 0.06;

export function drillArm(word: string): "drill" | "control" {
  return (hashString("drill:" + word) % 1000) / 1000 < DRILL_CONTROL_FRACTION ? "control" : "drill";
}

const LOWER = /^[a-z]+$/;

/** Common training words containing `gram` (wordsContaining is in frequency order). */
function related(v: Vocab, gram: string, exclude: Set<string>, n: number, rng: Rng): string[] {
  const pool = v
    .wordsContaining(gram)
    .slice(0, 200)
    .filter((i) => (v.zipf[i] ?? 0) >= 3.3)
    .map((i) => v.words[i])
    .filter((w) => !exclude.has(w) && w.length > 2 && LOWER.test(w));
  return shuffle(pool.slice(0, 40), rng).slice(0, n);
}

function pickIndex(weights: number[], rng: Rng): number {
  const total = weights.reduce((a, b) => a + Math.max(0, b), 0);
  let x = rng() * total;
  for (let i = 0; i < weights.length; i++) {
    x -= Math.max(0, weights[i]);
    if (x <= 0) return i;
  }
  return weights.length - 1;
}

/** The few letters around where the word goes wrong, e.g. "ree" in career. */
export function troubleSpot(word: string, pos: number | null): string | undefined {
  if (pos === null) return undefined;
  const lo = Math.max(0, pos - 1);
  return word.slice(lo, Math.min(word.length, lo + 3));
}

export function buildDrill(
  policy: Policy,
  v: Vocab,
  learner: Learner,
  targets: Target[],
  rng: Rng,
  weight: (word: string) => number,
): RoundSpec | null {
  const cands: DrillCandidate[] = learner.drillCandidates(weight).filter((c) => LOWER.test(c.word) && !v.isHeldOut(c.word));
  const drilled: DrillCandidate[] = [];
  const controls: DrillCandidate[] = [];
  const top = cands.slice(0, 40);
  // Controls: the same selection rule, so both groups are equally "stuck".
  for (const c of top) if (drillArm(c.word) === "control" && controls.length < 2) controls.push(c);
  // Drilled: rotate through the stuck words, weighted towards the neediest.
  const pool = top.filter((c) => drillArm(c.word) === "drill").slice(0, 12);
  while (drilled.length < 2 && pool.length) {
    const i = pickIndex(pool.map((c) => c.need), rng);
    drilled.push(pool.splice(i, 1)[0]);
  }
  const words: string[] = [];
  const sources: Source[] = [];
  const marks: string[] = [];
  const used = new Set<string>(cands.map((c) => c.word)); // never show a control word
  const push = (...ws: string[]) => ws.forEach((w) => (words.push(w), sources.push("drill")));

  for (const c of drilled) {
    const spot = troubleSpot(c.word, c.pos);
    const rel = related(v, spot && spot.length >= 2 ? spot : c.word.slice(0, 3), used, 2, rng);
    rel.forEach((w) => used.add(w));
    // the start of the word up to the trouble spot, then the word, then the word among relatives
    const prefix = c.pos !== null && c.pos >= 2 && c.pos < c.word.length - 1 ? c.word.slice(0, c.pos + 1) : null;
    if (prefix) push(prefix, prefix);
    push(c.word, c.word);
    if (rel[0]) push(rel[0]);
    push(c.word);
    if (rel[1]) push(rel[1]);
    push(c.word);
    marks.push(spot && spot.length >= 2 ? spot : c.word);
  }

  // One weak letter sequence, practised across different words.
  const g = targets.find((t) => t.gram.trim().length >= 2 && /^ ?[a-z]+ ?$/.test(t.gram) && v.wordsContaining(t.gram).length >= 6);
  if (g) {
    const rel = related(v, g.gram, used, drilled.length ? 6 : 10, rng);
    if (rel.length >= 4) {
      const core = g.gram.trim();
      push(core, core, ...rel.slice(0, Math.ceil(rel.length / 2)), core, ...rel.slice(Math.ceil(rel.length / 2)));
      marks.push(g.gram);
    }
  }
  if (words.length < 8) return null;

  const item = (c: DrillCandidate, arm: DrillItem["arm"]): DrillItem => {
    const s = learner.words.get(c.word)!;
    return { word: c.word, arm, m: s.n ? s.m : null, e: s.e, a: s.a, ...(troubleSpot(c.word, c.pos) ? { spot: troubleSpot(c.word, c.pos) } : {}) };
  };
  return {
    kind: "drill",
    purpose: "practice",
    words,
    sources,
    targets: marks,
    policyId: policy.id,
    drill: [...drilled.map((c) => item(c, "drill")), ...controls.map((c) => item(c, "control"))],
  };
}

export interface DrillArm {
  n: number;
  /** mean change in error rate (negative = fewer errors) */
  dErr: number;
  /** mean relative change in time per key (negative = faster) */
  dSpeed: number;
  /** combined outcome per word (error change + log speed change) and its standard error */
  y: number;
  se: number;
}

export interface DrillReadout {
  drill: DrillArm;
  control: DrillArm;
  /** combined advantage of drilling (negative = drilling helps), null until enough words */
  effect: number | null;
  /** effect / its standard error */
  z: number | null;
  verdict: string;
  /** drill share this evidence suggests (before the user's preference) */
  share: number;
}

/** Words need this many ordinary typings after being chosen before they count. */
export const DRILL_FOLLOW_UP = 3;
const MIN_PER_ARM = 6;

/**
 * Compare words drilled with stuck words deliberately left out, using how
 * they went in ordinary rounds afterwards (drill rounds never update word
 * stats). Both arms were picked by the same rule, so regression to the mean
 * affects them equally; the gap estimates what drilling itself did.
 */
export function drillReadout(log: DrillItem[], learner: Learner): DrillReadout {
  const first = new Map<string, DrillItem>();
  for (const it of log) if (!first.has(it.word)) first.set(it.word, it);
  const ys = { drill: [] as number[][], control: [] as number[][] };
  for (const it of first.values()) {
    const s = learner.words.get(it.word);
    if (!s || s.a - it.a < DRILL_FOLLOW_UP) continue;
    const dErr = s.e - it.e;
    const dLog = it.m !== null && s.n ? s.m - it.m : 0;
    ys[it.arm].push([dErr, dLog]);
  }
  const arm = (xs: number[][]): DrillArm => {
    const n = xs.length;
    const mean = (k: number) => (n ? xs.reduce((a, x) => a + x[k], 0) / n : 0);
    const comb = xs.map((x) => x[0] + x[1]);
    const y = n ? comb.reduce((a, b) => a + b, 0) / n : 0;
    const sd = n > 1 ? Math.sqrt(comb.reduce((a, x) => a + (x - y) ** 2, 0) / (n - 1)) : 0;
    return { n, dErr: mean(0), dSpeed: Math.exp(mean(1)) - 1, y, se: n ? sd / Math.sqrt(n) : 0 };
  };
  const d = arm(ys.drill);
  const c = arm(ys.control);
  if (d.n < MIN_PER_ARM || c.n < MIN_PER_ARM) {
    return {
      drill: d,
      control: c,
      effect: null,
      z: null,
      verdict: `Collecting: ${d.n} drilled and ${c.n} comparison words have been typed often enough since (needs ${MIN_PER_ARM} each).`,
      share: BASE_DRILL_SHARE,
    };
  }
  const effect = d.y - c.y;
  const se = Math.sqrt(d.se ** 2 + c.se ** 2) || 1e-9;
  const z = effect / se;
  // Dose follows the evidence, but never reaches zero: the measurement must keep running.
  const share = z < -1 ? BASE_DRILL_SHARE * 2 : z > 1 ? BASE_DRILL_SHARE * 0.4 : BASE_DRILL_SHARE;
  const pp = (x: number) => `${x > 0 ? "+" : ""}${Math.round(x * 100)}`;
  const verdict =
    `Drilled words: errors ${pp(d.dErr)} pts, speed ${pp(d.dSpeed)}% (n=${d.n}). Left-out words: errors ${pp(c.dErr)} pts, speed ${pp(c.dSpeed)}% (n=${c.n}). ` +
    (z < -1 ? "Drilling looks like it helps you, so drills come up more often." : z > 1 ? "Drilling isn't helping so far, so drills come up less often." : "No clear difference yet; drills stay occasional.");
  return { drill: d, control: c, effect, z, verdict, share };
}
