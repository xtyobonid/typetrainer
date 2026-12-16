import type { KeyGeometry } from "../core/keys";
import type { Stat } from "./learner";

/**
 * What a letter pair "should" cost this typist given the finger movement alone.
 *
 * Some pairs are slow for everyone: the same finger twice ("ce", "ed" on QWERTY),
 * a big jump on one hand, the pause before starting a word. Comparing those with
 * the average keystroke makes them look weak for ever, however much they are
 * practised. Instead each pair is compared with this typist's own speed on pairs
 * of the same kind, fitted from their data, so targets are pairs that are slow
 * *for what they are*.
 *
 * The coefficients are learnt per user and keep updating; with little data the
 * fit falls back towards the plain average (ridge penalty).
 */

export const GEOMETRY_FEATURES = [
  "same key twice",
  "same finger",
  "same finger: extra distance",
  "same hand",
  "same hand: row jump",
  "start of a word",
  "end of a word",
  "capital",
  "off the home row",
  "pinky",
] as const;

/** Features of typing b after a (without the intercept), or null if the pair can't be placed. */
export function pairFeatures(a: string, b: string, g: KeyGeometry): number[] | null {
  const B = g.place(b);
  const cap = /[A-Z]/.test(b) ? 1 : 0;
  if (a === " " && B) return [0, 0, 0, 0, 0, 1, 0, cap, B.row === 2 ? 0 : 1, B.finger === 0 || B.finger === 7 ? 1 : 0];
  const A = g.place(a);
  if (A && b === " ") return [0, 0, 0, 0, 0, 0, 1, 0, 0, 0];
  if (!A || !B) return null;
  const sameKey = a.toLowerCase() === b.toLowerCase() ? 1 : 0;
  const sameFinger = !sameKey && A.finger === B.finger ? 1 : 0;
  const sameHand = !sameKey && !sameFinger && A.finger < 4 === B.finger < 4 ? 1 : 0;
  const dist = Math.hypot(A.row - B.row, A.col - B.col);
  return [
    sameKey,
    sameFinger,
    sameFinger * Math.max(0, dist - 1),
    sameHand,
    sameHand * Math.abs(A.row - B.row),
    0,
    0,
    cap,
    B.row === 2 ? 0 : 1,
    B.finger === 0 || B.finger === 7 ? 1 : 0,
  ];
}

export interface GeometryModel {
  /** intercept followed by one coefficient per feature (log ms) */
  beta: number[];
  /** pairs the fit used */
  pairs: number;
  /** share of between-pair variation explained */
  r2: number;
  geometry: KeyGeometry;
}

/** Fit this typist's movement costs from their bigram stats (null with too little data). */
export function fitGeometry(bigrams: Map<string, Stat>, geometry: KeyGeometry, minN = 30, minPairs = 40): GeometryModel | null {
  const rows: { x: number[]; y: number; w: number }[] = [];
  for (const [gram, s] of bigrams) {
    if (s.n < minN || gram.length !== 2) continue;
    const f = pairFeatures(gram[0], gram[1], geometry);
    if (f) rows.push({ x: [1, ...f], y: s.m, w: Math.sqrt(s.n) });
  }
  if (rows.length < minPairs) return null;
  const k = rows[0].x.length;
  const A = Array.from({ length: k }, () => new Array<number>(k + 1).fill(0));
  for (const { x, y, w } of rows) {
    for (let i = 0; i < k; i++) {
      A[i][k] += w * x[i] * y;
      for (let j = 0; j < k; j++) A[i][j] += w * x[i] * x[j];
    }
  }
  // Ridge: features without much support stay near zero (= no adjustment).
  const lambda = 0.02 * rows.reduce((a, r) => a + r.w, 0);
  for (let i = 1; i < k; i++) A[i][i] += lambda;
  for (let i = 0; i < k; i++) {
    let p = i;
    for (let r = i + 1; r < k; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
    [A[i], A[p]] = [A[p], A[i]];
    if (Math.abs(A[i][i]) < 1e-12) return null;
    for (let r = 0; r < k; r++) {
      if (r === i) continue;
      const f = A[r][i] / A[i][i];
      for (let c = i; c <= k; c++) A[r][c] -= f * A[i][c];
    }
  }
  const beta = A.map((r, i) => r[k] / r[i]);
  const pred = (x: number[]) => x.reduce((a, v, i) => a + v * beta[i], 0);
  const wsum = rows.reduce((a, r) => a + r.w, 0);
  const mean = rows.reduce((a, r) => a + r.w * r.y, 0) / wsum;
  let ssr = 0;
  let sst = 0;
  for (const r of rows) {
    ssr += r.w * (r.y - pred(r.x)) ** 2;
    sst += r.w * (r.y - mean) ** 2;
  }
  return { beta, pairs: rows.length, r2: sst > 0 ? 1 - ssr / sst : 0, geometry };
}

/**
 * Movements that cost extra for every typist and that practice can't remove:
 * pressing the same key twice, using the same finger twice (and how far it
 * travels), the hand interference of two keys on one hand, and the pause
 * before a word. Reaches off the home row, row jumps, the pinky and capitals
 * are skills: they are measured, but a typist who is slow at them should
 * see those pairs flagged.
 */
export const EXCUSED: readonly boolean[] = [true, true, true, true, false, true, true, false, false, false];

/**
 * Expected ln ms for a pair, or null if the pair can't be placed.
 * `excusedOnly`: count only the unavoidable movement costs (for judging weak spots);
 * otherwise everything the fit learned (for predicting speed).
 */
export function expectedLog(m: GeometryModel, gram: string, excusedOnly = false): number | null {
  if (gram.length !== 2) return null;
  const f = pairFeatures(gram[0], gram[1], m.geometry);
  if (!f) return null;
  return f.reduce((a, v, i) => a + (excusedOnly && !EXCUSED[i] ? 0 : v * m.beta[i + 1]), m.beta[0]);
}

/** Plain-language description of what makes a pair slow by nature ("same finger", ...). */
export function describePair(gram: string, g: KeyGeometry): string | null {
  const f = gram.length === 2 ? pairFeatures(gram[0], gram[1], g) : null;
  if (!f) return null;
  if (f[0]) return "the same key twice";
  if (f[1]) return "the same finger twice";
  if (f[3] && f[4]) return "a row jump on one hand";
  if (f[5]) return "starting a word";
  return null;
}
