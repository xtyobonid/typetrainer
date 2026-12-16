import type { Analysis } from "./analysis";

/** One clean word: [zipf rounded to 0.5, length, ms per keystroke, 1 if typed for the first time]. */
export type WordSample = [number, number, number, 0 | 1];

/**
 * Unfamiliar-word penalty, matched on word frequency and length. Words typed
 * for the first time are mostly rarer and longer than familiar ones, which
 * makes them slower regardless of familiarity; comparing them only within
 * the same (frequency band, length) stratum removes that confound.
 * Returns the mean log-ratio as a relative penalty (0.1 = novel words 10% slower).
 */
export function matchedPenalty(samples: WordSample[]): { penalty: number; matched: number } | null {
  const strata = new Map<string, { n: number[]; f: number[] }>();
  for (const [z, len, ms, novel] of samples) {
    if (!(ms > 0)) continue;
    const key = `${z}|${Math.min(len, 10)}`;
    const s = strata.get(key) ?? { n: [], f: [] };
    (novel ? s.n : s.f).push(Math.log(ms));
    strata.set(key, s);
  }
  let num = 0;
  let den = 0;
  for (const { n, f } of strata.values()) {
    if (!n.length || !f.length) continue;
    const w = Math.min(n.length, f.length);
    const diff = n.reduce((a, x) => a + x, 0) / n.length - f.reduce((a, x) => a + x, 0) / f.length;
    num += w * diff;
    den += w;
  }
  return den > 0 ? { penalty: Math.exp(num / den) - 1, matched: den } : null;
}

function quantile(xs: number[], q: number): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const i = (s.length - 1) * q;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return s[lo] + (s[hi] - s[lo]) * (i - lo);
}

function geoMean(xs: number[]): number {
  if (!xs.length) return NaN;
  return Math.exp(xs.reduce((a, x) => a + Math.log(x), 0) / xs.length);
}

/**
 * Round-level measurements frozen at record time. `novel*` vs `familiar*`
 * compares clean words never typed before this round with words typed before:
 * a passive, continuous transfer signal (the "unfamiliar-word penalty").
 */
export function computeMetrics(an: Analysis, seenBefore: (w: string) => boolean): Record<string, number> {
  const ikis = an.transitions.map((t) => t.iki);
  const inits = an.words.map((w) => w.initIki).filter((x): x is number => x !== null);
  const novel: number[] = [];
  const familiar: number[] = [];
  for (const w of an.words) {
    if (w.msPerKey === null || w.word.length < 3) continue;
    (seenBefore(w.word) ? familiar : novel).push(w.msPerKey);
  }
  const m: Record<string, number> = {
    pauses500: ikis.filter((x) => x > 500).length,
    medianIki: quantile(ikis, 0.5),
    p90Iki: quantile(ikis, 0.9),
    initMedian: quantile(inits, 0.5),
    novelN: novel.length,
    familiarN: familiar.length,
  };
  // Rollover: next key pressed before the previous one was released.
  const known = an.transitions.filter((t) => t.overlap !== null);
  if (known.length >= 10) {
    const rolled = known.filter((t) => t.overlap! > 0);
    m.rolloverN = known.length;
    m.rolloverRate = rolled.length / known.length;
    if (rolled.length) m.overlapMs = rolled.reduce((a, t) => a + t.overlap!, 0) / rolled.length;
  }
  if (an.dwells.length >= 10) m.dwellMedian = quantile(an.dwells, 0.5);
  if (novel.length) m.novelMsPerKey = geoMean(novel);
  if (familiar.length) m.familiarMsPerKey = geoMean(familiar);
  // Rhythm: spread of clean intervals relative to the median (lower = more even).
  if (ikis.length >= 20) m.ikiSpread = (quantile(ikis, 0.75) - quantile(ikis, 0.25)) / quantile(ikis, 0.5);
  // Share of active time spent on mistakes (wrong keys, backspacing, getting going again).
  if (an.summary.durationMs > 0) m.lostShare = an.lostMs / an.summary.durationMs;
  const errs = an.attempts.filter((a) => a.kind);
  if (errs.length) {
    m.errN = errs.length;
    for (const a of errs) m[`err_${a.kind}`] = (m[`err_${a.kind}`] ?? 0) + 1;
  }
  const sh = an.shifts.filter((s) => s.hand && s.side !== "B");
  if (sh.length) {
    m.shiftN = sh.length;
    m.shiftSame = sh.filter((s) => s.side === s.hand).length;
  }
  for (const k of Object.keys(m)) if (!Number.isFinite(m[k])) delete m[k];
  return m;
}
