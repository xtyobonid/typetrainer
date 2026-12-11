import type { Analysis } from "./analysis";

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
  for (const k of Object.keys(m)) if (!Number.isFinite(m[k])) delete m[k];
  return m;
}
