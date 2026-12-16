import type { Analysis } from "../core/analysis";
import type { Projection, Purpose, RoundKind, RoundRecord, RoundSpec } from "../core/types";
import type { Learner, Stat } from "./learner";

/**
 * Projected speed per round, in two layers:
 *
 * 1. Passage difficulty (no training of its own): the expected time of every
 *    keystroke from this typist's trigram -> bigram -> char statistics (shrunk
 *    towards the coarser level when under-sampled), blended with per-word
 *    timings for familiar words, plus the expected number of first-try errors
 *    times the time a mistake usually costs. It improves as the learner does.
 * 2. A small correction model for what the text can't explain: time in the
 *    session, warm-up, rest, time of day, unfamiliar words, today's form, ...
 *    It predicts ln(actual / passage estimate) with recency-weighted ridge
 *    regression: old rounds fade out, and coefficients the recent data says
 *    nothing about shrink back to 0 (= trust the passage estimate).
 *
 * Everything is recomputable from the raw log (live recording and replay call
 * the same code in the same order), like the learner itself.
 */
export const PROJECTION_VERSION = 2;

/** pseudo-samples behind the coarser level when shrinking a sequence estimate */
const SHRINK_K = 6;
/** pseudo-attempts behind the coarser level when shrinking an error rate */
const SHRINK_E = 30;
/**
 * Intervals are roughly log-normal and the model stores their log-mean, but
 * time adds up arithmetically: mean = exp(m + sigma^2 / 2), sigma ~ 0.4.
 */
const HALF_VAR = 0.08;
/** weight of a familiar word's own timing vs its sequences: n / (n + WORD_K), at most WORD_MAX */
const WORD_K = 4;
const WORD_MAX = 0.5;
/** a break longer than this starts a new session (same as the fatigue curve) */
export const SESSION_GAP_MS = 15 * 60_000;
/** per-round decay of the correction model's data (half-life ~46 rounds) */
const DECAY = 0.985;
/** typical log-residual, used to turn prior standard deviations into ridge penalties */
const NOISE = 0.08;
/** residuals beyond this (interrupted rounds etc.) are clipped before they are learned */
const CLIP = 0.35;
/** z for a central 80% range */
const Z80 = 1.2816;
const S2_PRIOR = 0.12 * 0.12;
const S2_PSEUDO = 5;
const MAX_EVALS = 3000;
/** rounds before the correction model and ranges are trusted */
export const CALIBRATION_ROUNDS = 20;

/** Inputs of the correction model, in order. */
export const FEATURES = [
  "intercept",
  "prose round",
  "code round",
  "benchmark",
  "warm-up (1 / rounds into session)",
  "minutes into session / 30",
  "rest before the round (log hours)",
  "time of day (sin)",
  "time of day (cos)",
  "share of unfamiliar words",
  "form earlier in this session",
  "AI-written passage",
  "share of focus/review words",
  "passage length (log)",
  "passage harder/easier than usual for its kind (log)",
  "recent form across sessions",
  "last round: miss vs its projection",
  "last round: errors vs expected (log)",
  "last round: duration (min)",
  "last round: break before it (log)",
] as const;
const D = FEATURES.length;
/** prior standard deviation of each coefficient (log scale; 0.05 ~ 5%) */
const PRIOR_SD = [0.15, 0.08, 0.1, 0.06, 0.05, 0.05, 0.05, 0.02, 0.02, 0.08, 0.3, 0.05, 0.05, 0.05, 0.3, 0.5, 0.3, 0.03, 0.02, 0.03];
/** clean words before the word model is used */
const WORD_MIN = 300;
/** weight of the latest round in the cross-session form */
const TREND_ALPHA = 0.1;

export interface Difficulty {
  /** characters to type (words + separators between them) */
  chars: number;
  /** expected clean typing time (ms), first keystroke excluded like the WPM clock */
  cleanMs: number;
  /** expected first-try errors */
  errors: number;
  /** expected ms lost per first-try error */
  lostPerError: number;
  /** share of plain words (3+ letters) never typed before */
  novelShare: number;
}

/** Frequency lookup for word-level adjustments (zipf of a vocabulary word, undefined if unknown). */
export type ZipfOf = (w: string) => number | undefined;

/** Inputs of the word model (per word), in order. */
export const WORD_FEATURES = ["intercept", "frequency (zipf - 4) / 2", "length (len - 6) / 4", "times typed: ln(1 + n) / 3", "never typed", "not a vocabulary word"] as const;
const WD = WORD_FEATURES.length;
const WORD_PRIOR_SD = [0.1, 0.1, 0.1, 0.1, 0.1, 0.1];
/** per-word-sample decay of the word model (half-life ~1400 words, ~50 rounds) */
const WORD_DECAY = 0.9995;
/** pseudo-attempts behind the letter-sequence error estimate when blending in a word's own error rate */
const WORD_ERR_K = 5;

function wordFeatures(w: string, L: Learner, zipf: ZipfOf): number[] {
  const ws = L.words.get(w);
  const z = zipf(w);
  const n = ws?.n ?? 0;
  return [1, z === undefined ? 0 : (z - 4) / 2, (Math.min(w.length, 14) - 6) / 4, Math.log1p(n) / 3, ws ? 0 : 1, z === undefined ? 1 : 0];
}

/** How the passage-difficulty estimate uses word-level information. */
export interface WordOptions {
  zipf: ZipfOf;
  /** word-model coefficients (WORD_FEATURES order), or null to skip the word model */
  coef: number[] | null;
  /** blend each word's own error rate into its expected errors */
  errors: boolean;
}

/** Expected ln(ms per key) of word `i` from letter sequences alone, over the intervals its own timing spans. */
function gramLogPerKey(words: string[], seps: string[] | undefined, i: number, L: Learner): number {
  const n = words.length;
  const sep = (k: number) => seps?.[k] ?? " ";
  const prev = words[i - 1] ?? "";
  let p = i > 0 ? sep(i - 1) : " ";
  let p2 = prev ? prev[prev.length - 1] : " ";
  const keys = words[i] + (i < n - 1 ? sep(i) : "");
  let ms = 0;
  for (const c of keys) {
    ms += Math.exp(expectedLogIki(L, p2, p, c) + HALF_VAR);
    p2 = p;
    p = c;
  }
  return Math.log(ms / keys.length);
}

/** Expected typing time of a passage from the sequence and word statistics alone. */
export function passageDifficulty(spec: Pick<RoundSpec, "words" | "seps">, L: Learner, wo: WordOptions | null = null): Difficulty {
  const g = L.global.m;
  const ge = L.global.e;
  const shrinkE = (s: Stat | undefined, prior: number) => (!s || s.a === 0 ? prior : (s.a * s.e + SHRINK_E * prior) / (s.a + SHRINK_E));
  const n = spec.words.length;
  let p2 = " ";
  let p = " ";
  let first = true;
  let chars = 0;
  let cleanMs = 0;
  let errors = 0;
  let plain = 0;
  let novel = 0;
  for (let i = 0; i < n; i++) {
    const w = spec.words[i];
    const keys = w + (i < n - 1 ? (spec.seps?.[i] ?? " ") : "");
    let ms = 0;
    let intervals = 0;
    let wErr = 0;
    let pClean = 1;
    for (let k = 0; k < keys.length; k++) {
      const c = keys[k];
      const lt = expectedLogIki(L, p2, p, c, g);
      const ec = shrinkE(L.chars.get(c), ge);
      const eb = shrinkE(L.bigrams.get(p + c), ec);
      const e = shrinkE(L.trigrams.get(p2 + p + c), eb);
      wErr += e;
      if (k < w.length) pClean *= 1 - e;
      if (!first) {
        ms += Math.exp(lt + HALF_VAR);
        intervals++;
      }
      first = false;
      p2 = p;
      p = c;
      chars++;
    }
    const ws = L.words.get(w);
    // Word model: how words of this frequency, length and practice count deviate from their letter sequences.
    if (wo?.coef && ms > 0) ms *= Math.exp(clamp(dot(wo.coef, wordFeatures(w, L, wo.zipf)), -0.5, 0.5));
    // A word's own timing spans the same intervals (separator before it -> separator after it).
    if (ws && ws.n > 0 && intervals > 0 && ms > 0) {
      const wt = Math.min(WORD_MAX, ws.n / (ws.n + WORD_K));
      ms = Math.exp((1 - wt) * Math.log(ms) + wt * (ws.m + Math.log(intervals)));
    }
    // A word's own error rate (slip or correction anywhere in it), blended with what its sequences predict.
    if (wo?.errors && ws && ws.a > 0 && pClean < 1) {
      const pAny = 1 - pClean;
      const pw = (ws.a * ws.e + WORD_ERR_K * pAny) / (ws.a + WORD_ERR_K);
      wErr *= clamp(pw / pAny, 0.33, 3);
    }
    errors += wErr;
    cleanMs += ms;
    if (/^[a-z]{3,}$/.test(w)) {
      plain++;
      if (!L.words.has(w)) novel++;
    }
  }
  const errN = Object.values(L.habits.errKinds).reduce((a, x) => a + (x ?? 0), 0);
  const prior = 5 * L.typicalIki;
  const lostPerError = (L.habits.lostMs + 20 * prior) / (errN + 20);
  return { chars, cleanMs, errors, lostPerError, novelShare: plain ? novel / plain : 0 };
}

/** Expected ln(interval) for typing `c` after `p2 p` (trigram -> bigram -> char -> global, shrunk). */
export function expectedLogIki(L: Learner, p2: string, p: string, c: string, g = L.global.m): number {
  const shrink = (s: Stat | undefined, prior: number) => (!s || s.n === 0 ? prior : (s.n * s.m + SHRINK_K * prior) / (s.n + SHRINK_K));
  // A rarely typed pair starts from its letter, adjusted for the finger movement it takes.
  const letter = shrink(L.chars.get(c), g);
  return shrink(L.trigrams.get(p2 + p + c), shrink(L.bigrams.get(p + c), letter + L.movementDelta(p, c)));
}

/** Net and raw WPM implied by a passage estimate, with the calibrated error count and cost. */
function baseSpeed(d: Difficulty, c: Calibrated): { wpm: number; raw: number } {
  const errors = d.errors * c.errScale;
  const ms = Math.max(1, d.cleanMs + errors * c.lostPerError);
  const min = ms / 60000;
  return { wpm: d.chars / 5 / min, raw: (d.chars + errors * c.keysPerError) / 5 / min };
}

interface Calibrated {
  errScale: number;
  lostPerError: number;
  keysPerError: number;
}

/**
 * Per kind of round: decayed sums of actual vs expected first-try errors, and of
 * the time and extra keystrokes they cost. The sequence model's error rates are
 * per position and recency-weighted, so their sum is biased for a whole round;
 * this rescales it to what this typist actually does on this kind of text.
 */
interface Cal {
  act: number;
  exp: number;
  lost: number;
  keys: number;
}
const CAL_DECAY = 0.97;
/** pseudo-errors behind the uncalibrated model values */
const CAL_PRIOR = 20;

interface Head {
  /** decayed sum of x x^T (row-major) */
  A: number[];
  /** decayed sum of y x */
  b: number[];
  /** EWMA of squared out-of-sample log residuals */
  s2: number;
  n: number;
}

interface Ctx {
  /** end of the previous round (ms epoch, 0 = none) */
  lastEnd: number;
  sessRounds: number;
  sessMs: number;
  /** out-of-sample net log residuals earlier in this session */
  formSum: number;
  formN: number;
  /** the previous completed round of this session (null = none) */
  last: LastRound | null;
}

/** What the previous round of the session looked like, as correction-model inputs. */
interface LastRound {
  /** its clipped net log miss */
  miss: number;
  /** ln((errors + 1) / (expected errors + 1)) */
  err: number;
  /** its duration (minutes, capped at 3) */
  min: number;
  /** the break before it (log minutes, scaled 0..1 over 0..15 min) */
  gap: number;
}

function blankCtx(lastEnd = 0): Ctx {
  return { lastEnd, sessRounds: 0, sessMs: 0, formSum: 0, formN: 0, last: null };
}

/** One projected-vs-actual pair (completed rounds only). */
export interface Evaluation {
  ts: number;
  kind: RoundKind;
  purpose: Purpose;
  /** projected and actual net WPM */
  p: number;
  a: number;
  /** projected and actual raw WPM */
  pr: number;
  ar: number;
  lo: number;
  hi: number;
  /** naive baseline: recent average of this kind of round (0 = none yet) */
  bl: number;
  /** completed rounds the correction model had learned from */
  n: number;
}

interface State {
  v: number;
  lastRoundId: number;
  net: Head;
  raw: Head;
  /** word model: ln(word ms per key / its letter sequences) from frequency, length and practice */
  word: Head;
  cal: Partial<Record<RoundKind, Cal>>;
  /** recency-weighted log passage estimate per kind (what a typical passage of that kind looks like) */
  typ: Partial<Record<RoundKind, { m: number; n: number }>>;
  /** EWMA of recent out-of-sample net log residuals, across sessions */
  trend: number;
  ctx: Ctx;
  /** recency-weighted log net WPM per kind (the naive baseline) */
  recent: Partial<Record<RoundKind, { m: number; n: number }>>;
  evals: Evaluation[];
}

function blankHead(d: number = D): Head {
  return { A: new Array(d * d).fill(0), b: new Array(d).fill(0), s2: S2_PRIOR, n: 0 };
}

/** Solve M x = v for a small symmetric positive-definite M (Gaussian elimination, partial pivoting). */
function solve(M: number[][], v: number[]): number[] {
  const n = v.length;
  const a = M.map((row, i) => [...row, v[i]]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(a[r][c]) > Math.abs(a[piv][c])) piv = r;
    [a[c], a[piv]] = [a[piv], a[c]];
    const d = a[c][c];
    if (Math.abs(d) < 1e-12) continue;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = a[r][c] / d;
      if (f !== 0) for (let k = c; k <= n; k++) a[r][k] -= f * a[c][k];
    }
  }
  return a.map((row, i) => (Math.abs(row[i]) < 1e-12 ? 0 : row[n] / row[i]));
}

function coefficients(h: Head, priorSd: readonly number[] = PRIOR_SD): number[] {
  const d = h.b.length;
  const M: number[][] = [];
  for (let i = 0; i < d; i++) {
    M.push(h.A.slice(i * d, i * d + d));
    M[i][i] += (NOISE * NOISE) / (priorSd[i] * priorSd[i]);
  }
  return solve(M, h.b);
}

const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * (b[i] ?? 0), 0);
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

function learn(h: Head, x: number[], y: number, residual: number, decay = DECAY): void {
  const d = h.b.length;
  for (let i = 0; i < d; i++) {
    h.b[i] = decay * h.b[i] + y * x[i];
    for (let j = 0; j < d; j++) h.A[i * d + j] = decay * h.A[i * d + j] + x[i] * x[j];
  }
  const alpha = Math.max(1 / (h.n + S2_PSEUDO), 0.04);
  h.s2 += alpha * (Math.min(residual * residual, 0.25) - h.s2);
  h.n++;
}

export type ObservedRound = Pick<RoundRecord, "ts" | "kind" | "purpose" | "aborted" | "summary">;

/**
 * The outcome the projector learns from, taken from a round's analysis. With a
 * learner (as it was before the round was folded in) and a frequency lookup, it
 * also yields per-word samples for the word model.
 */
export function outcomeOf(
  an: Pick<Analysis, "attempts" | "lostMs"> & Partial<Pick<Analysis, "words">>,
  ctx?: { spec: Pick<RoundSpec, "words" | "seps" | "kind">; learner: Learner; zipf: ZipfOf },
): Outcome {
  const words: [number[], number][] = [];
  // Code tokens are timed in another context (and get no word stats), so they don't train the word model.
  if (ctx && an.words && ctx.spec.kind !== "code") {
    const { spec, learner, zipf } = ctx;
    an.words.forEach((r, i) => {
      if (i === 0 || r.msPerKey === null || !r.clean || r.word.length < 2) return;
      const y = Math.log(r.msPerKey) - gramLogPerKey(spec.words, spec.seps, i, learner);
      words.push([wordFeatures(r.word, learner, zipf), clamp(y, -1, 1)]);
    });
  }
  return { errors: an.attempts.reduce((n, a) => n + (a.ok ? 0 : 1), 0), lostMs: an.lostMs, words };
}

/** What happened in the round, from its analysis. */
export interface Outcome {
  /** first-try errors */
  errors: number;
  /** active ms spent on mistakes */
  lostMs: number;
  /** clean words: [word-model inputs, ln(actual / letter-sequence ms per key)] */
  words?: [number[], number][];
}

/** Which optional parts of the model are used (all by default; switched off for ablation backtests). */
export interface ProjectorOptions {
  /** last-round inputs (its miss, errors, length, the gap before it) */
  lag: boolean;
  /** word model (frequency, length, practice count) on top of letter sequences */
  wordModel: boolean;
  /** each word's own error rate in the expected errors */
  wordErrors: boolean;
}

export class Projector {
  private s: State = Projector.blank();
  readonly opts: ProjectorOptions;

  constructor(opts: Partial<ProjectorOptions> = {}) {
    this.opts = { lag: true, wordModel: true, wordErrors: true, ...opts };
  }

  private static blank(): State {
    return {
      v: PROJECTION_VERSION,
      lastRoundId: 0,
      net: blankHead(),
      raw: blankHead(),
      word: blankHead(WD),
      cal: {},
      typ: {},
      trend: 0,
      ctx: blankCtx(),
      recent: {},
      evals: [],
    };
  }

  /** Word-model coefficients once it has enough clean words, else null. */
  private wordCoef(): number[] | null {
    return this.opts.wordModel && this.s.word.n >= WORD_MIN ? coefficients(this.s.word, WORD_PRIOR_SD) : null;
  }

  private calibrated(kind: RoundKind, d: Difficulty): Calibrated {
    const c = this.s.cal[kind] ?? { act: 0, exp: 0, lost: 0, keys: 0 };
    const P = CAL_PRIOR;
    return {
      errScale: (c.act + P) / (c.exp + P),
      lostPerError: (c.lost + P * d.lostPerError) / (c.act + P),
      keysPerError: (c.keys + P * 1.5) / (c.act + P),
    };
  }

  get lastRoundId(): number {
    return this.s.lastRoundId;
  }
  set lastRoundId(id: number) {
    this.s.lastRoundId = id;
  }

  /** completed rounds learned from */
  get rounds(): number {
    return this.s.net.n;
  }

  get evaluations(): readonly Evaluation[] {
    return this.s.evals;
  }

  /** Session state as it would be for a round starting at `startTs` (no mutation). */
  private session(startTs: number): { rounds: number; ms: number; form: number; gapMs: number; last: LastRound | null } {
    const c = this.s.ctx;
    const gapMs = c.lastEnd ? Math.max(0, startTs - c.lastEnd) : Infinity;
    if (gapMs > SESSION_GAP_MS) return { rounds: 0, ms: 0, form: 0, gapMs, last: null };
    return { rounds: c.sessRounds, ms: c.sessMs, form: c.formSum / (c.formN + 2), gapMs, last: c.last };
  }

  features(spec: Pick<RoundSpec, "kind" | "purpose" | "sources">, d: Difficulty, baseWpm: number, startTs: number): number[] {
    const ss = this.session(startTs);
    const rest = Number.isFinite(ss.gapMs) ? Math.min(1, Math.log1p(ss.gapMs / 3_600_000) / Math.log(25)) : 1;
    const t = new Date(startTs);
    const ang = (2 * Math.PI * (t.getHours() + t.getMinutes() / 60)) / 24;
    const src = spec.sources ?? [];
    const focus = src.length ? src.filter((s) => s === "targeted" || s === "review").length / src.length : 0;
    const typ = this.s.typ[spec.kind];
    const last = this.opts.lag ? ss.last : null;
    return [
      1,
      spec.kind === "prose" ? 1 : 0,
      spec.kind === "code" ? 1 : 0,
      spec.purpose === "practice" ? 0 : 1,
      1 / (1 + ss.rounds),
      Math.min(ss.ms / 60000, 60) / 30,
      rest,
      Math.sin(ang),
      Math.cos(ang),
      d.novelShare,
      clamp(ss.form, -0.3, 0.3),
      src.includes("ai") ? 1 : 0,
      focus,
      Math.log(Math.max(20, d.chars) / 250),
      typ && baseWpm > 0 ? clamp(Math.log(baseWpm) - typ.m, -0.5, 0.5) : 0,
      clamp(this.s.trend, -0.3, 0.3),
      last ? last.miss : 0,
      last ? last.err : 0,
      last ? last.min : 0,
      last ? last.gap : 0,
    ];
  }

  /**
   * Projection for a round about to be typed (or just typed, before it is folded):
   * uses only the passage, the learner as it is now, and the start time.
   */
  project(spec: Pick<RoundSpec, "words" | "seps" | "kind" | "purpose" | "sources">, L: Learner, startTs: number, zipf: ZipfOf = () => undefined): Projection {
    const d = passageDifficulty(spec, L, { zipf, coef: this.wordCoef(), errors: this.opts.wordErrors });
    const base = baseSpeed(d, this.calibrated(spec.kind, d));
    const x = this.features(spec, d, base.wpm, startTs);
    const net = Math.exp(dot(coefficients(this.s.net), x)) * base.wpm;
    const raw = Math.exp(dot(coefficients(this.s.raw), x)) * base.raw;
    const sn = Math.sqrt(this.s.net.s2) * Z80;
    const sr = Math.sqrt(this.s.raw.s2) * Z80;
    const r1 = (v: number) => Math.round(v * 10) / 10;
    return {
      v: PROJECTION_VERSION,
      wpm: r1(net),
      lo: r1(net * Math.exp(-sn)),
      hi: r1(net * Math.exp(sn)),
      raw: r1(raw),
      rawLo: r1(raw * Math.exp(-sr)),
      rawHi: r1(raw * Math.exp(sr)),
      base: r1(base.wpm),
      baseRaw: r1(base.raw),
      chars: d.chars,
      err: Math.round(d.errors * 100) / 100,
      x: x.map((v) => Math.round(v * 1e4) / 1e4),
      n: this.s.net.n,
    };
  }

  /**
   * Learn from a recorded round (every round, in log order). Aborted rounds only
   * advance the session clock. Returns the evaluation for completed rounds.
   */
  observe(r: ObservedRound, proj: Projection, out: Outcome): Evaluation | null {
    const c = this.s.ctx;
    const dur = r.summary.durationMs;
    const newSession = !c.lastEnd || r.ts - c.lastEnd > SESSION_GAP_MS;
    const gapBefore = c.lastEnd && !newSession ? Math.max(0, r.ts - c.lastEnd) : null;
    if (newSession) Object.assign(c, blankCtx(c.lastEnd));
    let ev: Evaluation | null = null;
    const a = r.summary.wpm;
    const ar = r.summary.raw;
    // Drills repeat words back to back: their speed would teach the model the wrong thing.
    const learnable = !r.aborted && r.kind !== "drill";
    // Word model: learnt from every completed round's clean words, practice or not.
    if (learnable && out.words) for (const [x, y] of out.words) learn(this.s.word, x, y, y, WORD_DECAY);
    if (learnable && a > 0 && ar > 0 && dur >= 3000 && proj.base > 0 && proj.wpm > 0) {
      const rec = this.s.recent[r.kind];
      ev = {
        ts: r.ts,
        kind: r.kind,
        purpose: r.purpose,
        p: proj.wpm,
        a: Math.round(a * 10) / 10,
        pr: proj.raw,
        ar: Math.round(ar * 10) / 10,
        lo: proj.lo,
        hi: proj.hi,
        bl: rec ? Math.round(Math.exp(rec.m) * 10) / 10 : 0,
        n: this.s.net.n,
      };
      const rn = Math.log(a / proj.wpm);
      const rr = Math.log(ar / proj.raw);
      // Learn the clipped target: prediction + clipped residual.
      learn(this.s.net, proj.x, Math.log(proj.wpm / proj.base) + clamp(rn, -CLIP, CLIP), rn);
      learn(this.s.raw, proj.x, Math.log(proj.raw / proj.baseRaw) + clamp(rr, -CLIP, CLIP), rr);
      const cal = this.s.cal[r.kind] ?? { act: 0, exp: 0, lost: 0, keys: 0 };
      // Errors vs what was expected for this round (with the calibration it was projected with).
      const expErr = proj.err * ((cal.act + CAL_PRIOR) / (cal.exp + CAL_PRIOR));
      c.last = {
        miss: clamp(rn, -CLIP, CLIP),
        err: clamp(Math.log((out.errors + 1) / (expErr + 1)), -1.5, 1.5),
        min: Math.min(dur / 60000, 3),
        gap: gapBefore === null ? 0 : clamp(Math.log1p(gapBefore / 60000) / Math.log(16), 0, 1),
      };
      cal.act = CAL_DECAY * cal.act + out.errors;
      cal.exp = CAL_DECAY * cal.exp + proj.err;
      cal.lost = CAL_DECAY * cal.lost + out.lostMs;
      cal.keys = CAL_DECAY * cal.keys + Math.max(0, r.summary.keystrokes - proj.chars);
      this.s.cal[r.kind] = cal;
      const typ = this.s.typ[r.kind] ?? { m: Math.log(proj.base), n: 0 };
      typ.n++;
      typ.m += Math.max(1 / typ.n, 0.1) * (Math.log(proj.base) - typ.m);
      this.s.typ[r.kind] = typ;
      this.s.trend += TREND_ALPHA * (clamp(rn, -CLIP, CLIP) - this.s.trend);
      const m = this.s.recent[r.kind] ?? { m: Math.log(a), n: 0 };
      m.n++;
      m.m += Math.max(1 / m.n, 0.2) * (Math.log(a) - m.m);
      this.s.recent[r.kind] = m;
      c.formSum += clamp(rn, -CLIP, CLIP);
      c.formN++;
      this.s.evals.push(ev);
      if (this.s.evals.length > MAX_EVALS) this.s.evals.splice(0, this.s.evals.length - MAX_EVALS);
    }
    if (dur > 0) {
      c.sessRounds++;
      c.sessMs += dur;
      c.lastEnd = r.ts + dur;
    }
    return ev;
  }

  /** Current correction-model coefficients (net and raw heads), by input name. */
  weights(): { name: string; net: number; raw: number }[] {
    const n = coefficients(this.s.net);
    const r = coefficients(this.s.raw);
    return FEATURES.map((name, i) => ({ name, net: n[i], raw: r[i] }));
  }

  /**
   * What the correction model has learned, as speed differences for typical
   * contrasts (net WPM, relative). Descriptive: these are associations.
   */
  effects(minRounds = 40): { label: string; pct: number }[] {
    if (this.s.net.n < minRounds) return [];
    const th = coefficients(this.s.net);
    const out: { label: string; pct: number }[] = [];
    const add = (label: string, logDiff: number) => out.push({ label, pct: Math.exp(logDiff) - 1 });
    add("first round of a session vs the 4th and later", th[4] * (1 - 0.2));
    add("30 minutes into a session vs its start", th[5]);
    add("after a day or more off vs a short pause", th[6] * (1 - Math.log1p(0.25) / Math.log(25)));
    add("half the words unfamiliar vs none", th[9] * 0.5);
    add("AI-written passages vs other text", th[11]);
    add("rounds full of focus/review words vs none", th[12]);
    const amp = Math.hypot(th[7], th[8]);
    if (amp > 0) {
      // Only compare hours this typist actually practises at (no extrapolation to 3 a.m.).
      const counts = new Array(24).fill(0);
      for (const e of this.s.evals.slice(-500)) counts[new Date(e.ts).getHours()]++;
      const hours = counts.map((c, hr) => [hr, c] as const).filter(([, c]) => c >= 5).map(([hr]) => hr);
      const at = (hr: number) => {
        const ang = (2 * Math.PI * (hr + 0.5)) / 24;
        return th[7] * Math.sin(ang) + th[8] * Math.cos(ang);
      };
      if (hours.length >= 2) {
        const best = hours.reduce((b, hr) => (at(hr) > at(b) ? hr : b));
        const worst = hours.reduce((w, hr) => (at(hr) < at(w) ? hr : w));
        const hh = (x: number) => `${String(x).padStart(2, "0")}:00`;
        if (best !== worst) add(`typing around ${hh(best)} vs around ${hh(worst)}`, at(best) - at(worst));
      }
    }
    return out.filter((e) => Math.abs(e.pct) >= 0.02).sort((a, b) => Math.abs(b.pct) - Math.abs(a.pct));
  }

  toJSON(): unknown {
    return structuredClone(this.s);
  }

  static fromJSON(j: unknown, opts: Partial<ProjectorOptions> = {}): Projector | null {
    const d = j as State | null;
    if (!d || d.v !== PROJECTION_VERSION || d.net?.b?.length !== D || d.raw?.b?.length !== D || d.word?.b?.length !== WD) return null;
    const p = new Projector(opts);
    p.s = structuredClone(d);
    return p;
  }

  /** Word-model coefficients by input name (ln speed ratio vs letter sequences), and clean words learned from. */
  wordWeights(): { n: number; coef: { name: string; v: number }[] } {
    const c = coefficients(this.s.word, WORD_PRIOR_SD);
    return { n: this.s.word.n, coef: WORD_FEATURES.map((name, i) => ({ name, v: c[i] })) };
  }
}

export interface Accuracy {
  n: number;
  /** mean |actual / projected - 1| */
  mape: number;
  median: number;
  /** same for raw WPM */
  mapeRaw: number;
  /** mean actual / projected - 1 (positive = faster than projected) */
  bias: number;
  /** share of rounds inside the 80% range */
  within: number;
  /** the naive baseline (recent average of the same kind of round) on the rounds that had one */
  baseline: number | null;
  /** the model on those same rounds */
  modelOnBaseline: number | null;
}

export function accuracy(evals: readonly Evaluation[]): Accuracy | null {
  if (!evals.length) return null;
  const errs = evals.map((e) => Math.abs(e.a / e.p - 1));
  const sorted = [...errs].sort((a, b) => a - b);
  const mean = (xs: number[]) => xs.reduce((a, x) => a + x, 0) / xs.length;
  const withBl = evals.filter((e) => e.bl > 0);
  return {
    n: evals.length,
    mape: mean(errs),
    median: sorted[Math.floor(sorted.length / 2)],
    mapeRaw: mean(evals.map((e) => Math.abs(e.ar / e.pr - 1))),
    bias: mean(evals.map((e) => e.a / e.p - 1)),
    within: evals.filter((e) => e.a >= e.lo && e.a <= e.hi).length / evals.length,
    baseline: withBl.length ? mean(withBl.map((e) => Math.abs(e.a / e.bl - 1))) : null,
    modelOnBaseline: withBl.length ? mean(withBl.map((e) => Math.abs(e.a / e.p - 1))) : null,
  };
}
