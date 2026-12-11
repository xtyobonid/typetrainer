import type { Analysis } from "../core/analysis";

/** Bump when the derivation changes; the model is then rebuilt from the raw log. */
export const MODEL_VERSION = 5;

/** Samples averaged into a sequence's frozen "when you started" baseline. */
export const BASELINE_N = 20;

export interface Stat {
  /** clean timing samples */
  n: number;
  /** EWMA of ln(IKI ms) */
  m: number;
  /** first attempts */
  a: number;
  /** EWMA error rate on first attempts */
  e: number;
  /** last seen (ms epoch) */
  last: number;
  /** mean ln(IKI) of the first BASELINE_N samples (frozen afterwards) */
  b: number;
  /** when the baseline was frozen (0 = still accumulating) */
  bt: number;
  /** EWMA rollover rate into this sequence (previous key still held) */
  o: number;
  /** transitions with known key-release data */
  on: number;
}

export interface WordStat {
  n: number;
  /** EWMA ln(ms per keystroke) */
  m: number;
  a: number;
  e: number;
  /** EWMA ln(word-initiation latency) */
  i: number;
  ni: number;
  first: number;
  last: number;
  /** spaced-review: due time (0 = not scheduled) and current interval */
  due: number;
  ivl: number;
  /** ln(ms per key) the first time it was typed cleanly */
  f: number;
  /** fluent review repetitions completed */
  r: number;
}

/** Notable things that happened while folding in a round (for feedback). */
export interface UpdateEvents {
  /** words that left the review queue after fluent repetitions */
  graduated: string[];
  /** words newly queued for review */
  queued: string[];
  /** queued words typed fluently for the first time since queueing */
  recovered: string[];
}

export type TargetKind = "char" | "bigram" | "trigram";

export interface Target {
  gram: string;
  kind: TargetKind;
  /** Expected ms lost per word of natural text (time + error cost). */
  cost: number;
  /** cost plus exploration bonus for under-sampled grams */
  score: number;
  expMs: number;
  baselineMs: number;
  errRate: number;
  n: number;
}

export interface TargetParams {
  errorPenaltyMs: number;
  exploreBonus: number;
  shrinkK: number;
  /** priority ∝ freq^freqExponent (1 = pure expected cost) */
  freqExponent: number;
  /** relative slack around the baseline treated as noise */
  noiseMargin: number;
}

const MIN_REVIEW_IVL = 10 * 60_000;
const MAX_REVIEW_IVL = 30 * 86_400_000;

function ewma(old: number, x: number, count: number, floor: number): number {
  const alpha = Math.max(1 / count, floor);
  return old + alpha * (x - old);
}

/** Sequence-level state at the start of a day: [gram, mean ln IKI, err rate, samples]. */
export interface DailySnapshot {
  date: string;
  global: { m: number; e: number; n: number; o?: number };
  totals: { rounds: number; words: number; keys: number; ms: number };
  grams: [string, number, number, number][];
}

function blankStat(): Stat {
  return { n: 0, m: 0, a: 0, e: 0, last: 0, b: 0, bt: 0, o: 0, on: 0 };
}

export class Learner {
  version = MODEL_VERSION;
  lastRoundId = 0;
  /** b = mean ln(IKI) over the first 2000 transitions ("when you started") */
  /** pn = pseudo-observations behind the starting speed estimate (e.g. from a Monkeytype import) */
  global = { n: 0, m: Math.log(150), a: 0, e: 0.05, b: 0, o: 0, on: 0, ob: 0, dwell: 0, dn: 0, pn: 0 };

  /**
   * Starting speed estimate from outside data (WPM). Counts as `weight` pseudo
   * keystrokes, so the first real keystrokes refine it instead of replacing it.
   */
  applySpeedPrior(wpm: number, weight = 300): void {
    if (!(wpm > 0) || this.global.n > 0) return;
    this.global.m = Math.log(12000 / wpm);
    this.global.pn = weight;
  }
  totals = { rounds: 0, words: 0, keys: 0, ms: 0 };
  chars = new Map<string, Stat>();
  bigrams = new Map<string, Stat>();
  trigrams = new Map<string, Stat>();
  words = new Map<string, WordStat>();
  /** times each held-out word was typed in practice text (e.g. inside a prose sentence) */
  exposed = new Map<string, number>();
  /** identifies the vocabulary the model was built with (rank/held-out split depend on it) */
  vocabSig = "";

  /** Record practice exposure of held-out words, so benchmarks can report truly unseen words. */
  expose(words: Iterable<string>): void {
    for (const w of words) this.exposed.set(w, (this.exposed.get(w) ?? 0) + 1);
  }

  /** User's typical inter-key interval (geometric mean, recency-weighted). */
  get typicalIki(): number {
    return Math.exp(this.global.m);
  }

  hesitationMs(factor: number): number {
    return Math.max(250, factor * this.typicalIki);
  }

  private stat(map: Map<string, Stat>, key: string): Stat {
    let s = map.get(key);
    if (!s) {
      s = blankStat();
      map.set(key, s);
    }
    return s;
  }

  /**
   * Fold one analysed round into the model.
   * `trackWord` returns false for held-out vocabulary so benchmarks never feed
   * the word-level review queue.
   */
  update(an: Analysis, ts: number, trackWord: (w: string) => boolean = () => true): UpdateEvents {
    const events: UpdateEvents = { graduated: [], queued: [], recovered: [] };
    this.totals.rounds++;
    this.totals.words += an.summary.wordsTyped;
    this.totals.keys += an.summary.keystrokes;
    this.totals.ms += an.summary.durationMs;
    for (const t of an.transitions) {
      const x = Math.log(t.iki);
      this.global.n++;
      this.global.m = ewma(this.global.m, x, this.global.n + (this.global.pn ?? 0), 0.002);
      if (this.global.n <= 2000) this.global.b += (x - this.global.b) / this.global.n;
      for (const [map, key] of [
        [this.chars, t.ch],
        [this.bigrams, t.prev + t.ch],
        [this.trigrams, t.prev2 + t.prev + t.ch],
      ] as const) {
        const s = this.stat(map, key);
        s.n++;
        s.m = s.n === 1 ? x : ewma(s.m, x, s.n, 0.08);
        if (s.n <= BASELINE_N) {
          s.b += (x - s.b) / s.n;
          if (s.n === BASELINE_N) s.bt = ts;
        }
        if (t.overlap !== null) {
          s.on++;
          s.o = ewma(s.o, t.overlap > 0 ? 1 : 0, s.on, 0.08);
        }
        s.last = ts;
      }
      if (t.overlap !== null) {
        const g = this.global;
        g.on++;
        g.o = ewma(g.o, t.overlap > 0 ? 1 : 0, g.on, 0.002);
        if (g.on <= 2000) g.ob += ((t.overlap > 0 ? 1 : 0) - g.ob) / g.on;
      }
    }
    for (const d of an.dwells) {
      this.global.dn++;
      this.global.dwell = ewma(this.global.dwell, d, this.global.dn, 0.002);
    }
    for (const at of an.attempts) {
      const err = at.ok ? 0 : 1;
      this.global.a++;
      this.global.e = ewma(this.global.e, err, this.global.a, 0.002);
      for (const [map, key] of [
        [this.chars, at.ch],
        [this.bigrams, at.prev + at.ch],
        [this.trigrams, at.prev2 + at.prev + at.ch],
      ] as const) {
        const s = this.stat(map, key);
        s.a++;
        s.e = ewma(s.e, err, s.a, 0.05);
        s.last = ts;
      }
    }
    const typical = this.typicalIki;
    for (const r of an.words) {
      // Skip the half-typed word an aborted round stopped on: it says nothing reliable.
      if (r.typed === "" || !r.finished || !trackWord(r.word)) continue;
      let w = this.words.get(r.word);
      if (!w) {
        w = { n: 0, m: 0, a: 0, e: 0, i: 0, ni: 0, first: ts, last: ts, due: 0, ivl: 0, f: 0, r: 0 };
        this.words.set(r.word, w);
      }
      w.a++;
      w.e = ewma(w.e, r.errors > 0 || r.corrections > 0 ? 1 : 0, w.a, 0.3);
      if (r.msPerKey !== null) {
        const x = Math.log(r.msPerKey);
        w.n++;
        w.m = w.n === 1 ? x : ewma(w.m, x, w.n, 0.3);
        if (w.n === 1) w.f = x;
      }
      if (r.initIki !== null) {
        const x = Math.log(r.initIki);
        w.ni++;
        w.i = w.ni === 1 ? x : ewma(w.i, x, w.ni, 0.3);
      }
      w.last = ts;
      // Spaced review: a word typed slowly or wrongly is re-queued soon; each
      // fluent repetition multiplies the interval until it graduates.
      const fluent = r.clean && r.msPerKey !== null && r.msPerKey < typical * 1.3 && r.maxIki < typical * 3;
      if (!fluent) {
        if (w.due === 0) events.queued.push(r.word);
        w.ivl = MIN_REVIEW_IVL;
        w.due = ts + w.ivl;
        w.r = 0;
      } else if (w.due > 0 && ts >= w.due) {
        // Only a fluent repetition at/after the due time counts: typing the
        // word again early (it is common, or appeared twice) is not spacing.
        if (w.r === 0) events.recovered.push(r.word);
        w.r++;
        w.ivl *= 3;
        w.due = w.ivl > MAX_REVIEW_IVL ? 0 : ts + w.ivl;
        if (w.due === 0) events.graduated.push(r.word);
      }
    }
    return events;
  }

  /** Words whose review time has come, most overdue relative to interval first. */
  dueWords(now: number, limit: number): string[] {
    const due: [string, number][] = [];
    for (const [word, s] of this.words) {
      if (s.due > 0 && s.due <= now) due.push([word, (now - s.due) / s.ivl]);
    }
    due.sort((a, b) => b[1] - a[1]);
    return due.slice(0, limit).map((d) => d[0]);
  }

  private estimate(s: Stat | undefined, priorLog: number, k: number): number {
    if (!s || s.n === 0) return priorLog;
    return (s.n * s.m + k * priorLog) / (s.n + k);
  }

  private errEstimate(s: Stat | undefined, k: number): number {
    if (!s || s.a === 0) return this.global.e;
    return (s.a * s.e + k * this.global.e) / (s.a + k);
  }

  /**
   * Rank n-grams by expected real-world cost: how often they occur in natural
   * text multiplied by how much slower / more error-prone they are than this
   * typist's own baseline. Under-sampled grams get an exploration bonus.
   */
  targets(freq: Map<string, number>, p: TargetParams): Target[] {
    const out: Target[] = [];
    const g = this.global.m;
    const ge = this.global.e;
    for (const [gram, f] of freq) {
      if (gram.length === 1 && gram === " ") continue;
      let kind: TargetKind;
      let s: Stat | undefined;
      let priorLog = g;
      if (gram.length === 1) {
        kind = "char";
        s = this.chars.get(gram);
      } else if (gram.length === 2) {
        kind = "bigram";
        s = this.bigrams.get(gram);
      } else if (gram.length === 3) {
        if (gram[1] === " ") continue;
        kind = "trigram";
        s = this.trigrams.get(gram);
        // A trigram is only interesting if it is slower than its final bigram
        // predicts (a context-specific problem), so use that as its prior.
        priorLog = this.estimate(this.bigrams.get(gram.slice(1)), g, p.shrinkK);
      } else continue;
      const est = this.estimate(s, priorLog, p.shrinkK);
      const expMs = Math.exp(est);
      const baselineMs = Math.exp(priorLog);
      const errRate = this.errEstimate(s, p.shrinkK);
      // Ignore deficits within a noise margin of the baseline.
      const excess = Math.max(0, expMs - baselineMs * (1 + p.noiseMargin));
      const errExcess = Math.max(0, errRate - ge);
      const deficit = excess + errExcess * p.errorPenaltyMs;
      const cost = f * deficit;
      const n = s?.n ?? 0;
      // Priority uses dampened frequency: very common sequences already get
      // huge natural practice, so extra targeted repetitions buy less there
      // (power law of practice); rarer-but-weak sequences are under-practised.
      const fw = Math.pow(f, p.freqExponent);
      const bonus = (fw * p.exploreBonus * this.typicalIki) / Math.sqrt(1 + n) / (1 + n);
      out.push({ gram, kind, cost, score: fw * deficit + bonus, expMs, baselineMs, errRate, n });
    }
    out.sort((a, b) => b.score - a.score);
    return out;
  }

  /** Stat for a 1-3 character sequence. */
  gram(gram: string): Stat | undefined {
    return gram.length === 1 ? this.chars.get(gram) : gram.length === 2 ? this.bigrams.get(gram) : this.trigrams.get(gram);
  }

  /** Compact copy of sequence-level state for daily snapshots. */
  snapshot(date: string): DailySnapshot {
    const grams: [string, number, number, number][] = [];
    const push = (map: Map<string, Stat>, minN: number) => {
      for (const [k, s] of map) if (s.n >= minN) grams.push([k, Math.round(s.m * 1e4) / 1e4, Math.round(s.e * 1e4) / 1e4, s.n]);
    };
    push(this.chars, 5);
    push(this.bigrams, 5);
    push(this.trigrams, 15);
    return { date, global: { m: this.global.m, e: this.global.e, n: this.global.n, o: this.global.on >= 100 ? this.global.o : undefined }, totals: { ...this.totals }, grams };
  }

  /** Detached, deep copy suitable for persisting while the live model keeps changing. */
  toJSON(): unknown {
    return structuredClone({
      version: this.version,
      vocabSig: this.vocabSig,
      lastRoundId: this.lastRoundId,
      global: this.global,
      totals: this.totals,
      chars: [...this.chars],
      bigrams: [...this.bigrams],
      trigrams: [...this.trigrams],
      words: [...this.words],
      exposed: [...this.exposed],
    });
  }

  /** Returns null when the stored model was built by another model version or vocabulary. */
  static fromJSON(j: unknown, vocabSig = ""): Learner | null {
    const d = j as Record<string, unknown> | null;
    if (!d || d.version !== MODEL_VERSION || (d.vocabSig ?? "") !== vocabSig) return null;
    const l = new Learner();
    l.vocabSig = vocabSig;
    l.lastRoundId = d.lastRoundId as number;
    l.global = d.global as Learner["global"];
    l.totals = d.totals as Learner["totals"];
    l.chars = new Map(d.chars as [string, Stat][]);
    l.bigrams = new Map(d.bigrams as [string, Stat][]);
    l.trigrams = new Map(d.trigrams as [string, Stat][]);
    l.words = new Map(d.words as [string, WordStat][]);
    l.exposed = new Map((d.exposed as [string, number][]) ?? []);
    return l;
  }
}
