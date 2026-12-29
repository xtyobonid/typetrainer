import type { Analysis } from "../core/analysis";
import { QWERTY, type ErrorKind, type KeyGeometry } from "../core/keys";
import { expectedLog, fitGeometry, type GeometryModel } from "./geometry";
import type { DrillItem } from "../core/types";

/** Bump when the derivation changes; the model is then rebuilt from the raw log. */
export const MODEL_VERSION = 8;

/** Most words kept in the review queue; the least valuable are dropped beyond this. */
export const MAX_REVIEW_QUEUE = 300;

/** Typing habits that are diagnostics, not targets (cumulative since the start). */
export interface Habits {
  /** first-attempt errors by kind */
  errKinds: Partial<Record<ErrorKind, number>>;
  /** active ms spent on mistakes (wrong keys, backspaces, re-entry) */
  lostMs: number;
  /** active ms of rounds that contributed to lostMs */
  activeMs: number;
  /** shifted keys typed with Shift held, known hand */
  shiftN: number;
  /** ... of which with the Shift on the same hand as the key */
  shiftSame: number;
  /** sum of ms Shift was held before the key */
  shiftLead: number;
  shiftLeadN: number;
  /** capitals/shifted keys with left vs right Shift */
  shiftL: number;
  shiftR: number;
}

export function blankHabits(): Habits {
  return { errKinds: {}, lostMs: 0, activeMs: 0, shiftN: 0, shiftSame: 0, shiftLead: 0, shiftLeadN: 0, shiftL: 0, shiftR: 0 };
}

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
  /** slips since the last fluent attempt while not queued (a word is queued on the second, v6) */
  s?: number;
  /** first-try errors by position in the word (v7) */
  ep?: Record<number, number>;
}

export interface Movement {
  model: GeometryModel;
  /** per letter: mean expected ln ms over the pairs it is typed in (all costs / unavoidable only) */
  charAll: Map<string, number>;
  charExcused: Map<string, number>;
}

export interface DrillCandidate {
  word: string;
  /** where most errors happen, null if the word is slow rather than error-prone */
  pos: number | null;
  errRate: number;
  /** ms per key relative to typical */
  slow: number;
  need: number;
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
/** fluent spaced reviews (in total, at least 10 min, 30 min, 1.5 h apart) before a word can leave the queue */
export const GRADUATE_REPS = 3;
/** a review is fluent if it is at most this much slower than the word's sequences predict */
const FLUENT_SLACK = 1.2;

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
  habits: Habits = blankHabits();
  /** stuck words considered for drills (drilled or deliberately left out), oldest first */
  drills: DrillItem[] = [];

  logDrill(items: DrillItem[]): void {
    for (const it of items) {
      // a word keeps the arm and starting point of the first time it was chosen
      if (this.drills.some((d) => d.word === it.word)) continue;
      this.drills.push(it);
    }
  }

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
  update(an: Analysis, ts: number, trackWord: (w: string) => boolean = () => true, opts: { timing?: boolean } = {}): UpdateEvents {
    const events: UpdateEvents = { graduated: [], queued: [], recovered: [] };
    this.totals.rounds++;
    this.totals.words += an.summary.wordsTyped;
    this.totals.keys += an.summary.keystrokes;
    this.totals.ms += an.summary.durationMs;
    if (opts.timing === false) {
      // Drill rounds: back-to-back repetition makes sequences briefly faster than they
      // really are, so they never feed speed, error or review statistics. Their effect
      // is measured where it matters, in later ordinary rounds.
      this.habits.lostMs += an.lostMs;
      this.habits.activeMs += an.summary.durationMs;
      return events;
    }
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
      if (at.kind) this.habits.errKinds[at.kind] = (this.habits.errKinds[at.kind] ?? 0) + 1;
      // Typing the *next* character too early (dropping the s in "st", or the last
      // letter before a space) is a problem of the sequence ch->next, not of ch or
      // of what came before it, so the error is charged to that forward bigram.
      const keys: [Map<string, Stat>, string][] =
        !at.ok && at.next && at.typed === at.next
          ? [[this.bigrams, at.ch + at.next]]
          : [
              [this.chars, at.ch],
              [this.bigrams, at.prev + at.ch],
              [this.trigrams, at.prev2 + at.prev + at.ch],
            ];
      for (const [map, key] of keys) {
        const s = this.stat(map, key);
        s.a++;
        s.e = ewma(s.e, err, s.a, 0.05);
        s.last = ts;
      }
    }
    const h = this.habits;
    h.lostMs += an.lostMs;
    h.activeMs += an.summary.durationMs;
    for (const s of an.shifts) {
      if (s.side === "L") h.shiftL++;
      else if (s.side === "R") h.shiftR++;
      if (s.lead > 0 && s.lead < 1500) {
        h.shiftLead += s.lead;
        h.shiftLeadN++;
      }
      if (s.hand && s.side !== "B") {
        h.shiftN++;
        if (s.side === s.hand) h.shiftSame++;
      }
    }
    const typical = this.typicalIki;
    const errAt = new Map<number, number[]>();
    for (const at of an.attempts) if (!at.ok) (errAt.get(at.word) ?? errAt.set(at.word, []).get(at.word)!).push(at.pos);
    for (const [wi, r] of an.words.entries()) {
      // Skip the half-typed word an aborted round stopped on: it says nothing reliable.
      if (r.typed === "" || !r.finished || !trackWord(r.word)) continue;
      let w = this.words.get(r.word);
      if (!w) {
        w = { n: 0, m: 0, a: 0, e: 0, i: 0, ni: 0, first: ts, last: ts, due: 0, ivl: 0, f: 0, r: 0, s: 0 };
        this.words.set(r.word, w);
      }
      w.a++;
      w.e = ewma(w.e, r.errors > 0 || r.corrections > 0 ? 1 : 0, w.a, 0.3);
      // Where in the word first-try errors happen (word-specific habits like "carrer").
      for (const p of errAt.get(wi) ?? []) {
        const ep = (w.ep ??= {});
        ep[p] = (ep[p] ?? 0) + 1;
        if (Object.values(ep).reduce((a, b) => a + b, 0) > 30) for (const k of Object.keys(ep)) ep[+k] = Math.floor(ep[+k] / 2);
      }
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
      // Fluent = clean and about as fast as the word's own letter sequences predict.
      // (Measuring against the average keystroke meant long or awkward words could never
      // count as fluent: on real data only 25% of reviews passed and none ever graduated.)
      const expected = this.expectedWordMs(r.word);
      const fluent = r.clean && r.msPerKey !== null && r.msPerKey < Math.max(typical, expected) * FLUENT_SLACK && r.maxIki < typical * 4;
      // One slip on a word is mostly noise (at ~6% errors per key, a third of all
      // words would qualify). A word is queued when it is clearly slow, or when it
      // goes wrong a second time without a fluent attempt in between.
      const clearlySlow = r.msPerKey !== null && (r.msPerKey > typical * 1.8 || r.maxIki > typical * 5);
      if (!fluent) {
        if (w.due === 0) {
          w.s = (w.s ?? 0) + 1;
          if (!clearlySlow && w.s < 2) continue;
          events.queued.push(r.word);
        }
        w.s = 0;
        // A lapse steps the schedule back instead of restarting it.
        w.ivl = w.due === 0 ? MIN_REVIEW_IVL : Math.max(MIN_REVIEW_IVL, w.ivl / 3);
        w.due = ts + w.ivl;
        // (w.r counts spaced fluent reviews in total; a lapse does not erase them)
      } else if (w.due === 0) {
        w.s = 0;
      } else if (ts >= w.due) {
        // Only a fluent repetition at/after the due time counts: typing the
        // word again early (it is common, or appeared twice) is not spacing.
        if (w.r === 0) events.recovered.push(r.word);
        w.r++;
        w.ivl *= 3;
        // Leaves the queue once it has gone well a few times, spaced out, and is no longer behind:
        // its recent error rate is low and its speed is close to what its sequences predict.
        const caughtUp = w.e < 0.3 && w.n > 0 && Math.exp(w.m) < expected * 1.15;
        w.due = (w.r >= GRADUATE_REPS && caughtUp) || w.ivl > MAX_REVIEW_IVL ? 0 : ts + w.ivl;
        if (w.due === 0) events.graduated.push(r.word);
      }
    }
    if (events.queued.length) this.capQueue();
    return events;
  }

  /**
   * Expected ms per key for a word from its letter sequences (space before it to space after),
   * each shrunk toward the coarser level: trigram -> pair -> letter -> overall.
   */
  expectedWordMs(word: string, k = 6): number {
    const g = this.global.m;
    const sh = (s: Stat | undefined, prior: number) => (!s || s.n === 0 ? prior : (s.n * s.m + k * prior) / (s.n + k));
    const keys = word + " ";
    let p2 = " ";
    let p = " ";
    let sum = 0;
    for (const c of keys) {
      sum += Math.exp(sh(this.trigrams.get(p2 + p + c), sh(this.bigrams.get(p + c), sh(this.chars.get(c), g))));
      p2 = p;
      p = c;
    }
    return sum / keys.length;
  }

  /** Words currently scheduled for review. */
  get queueSize(): number {
    let n = 0;
    for (const w of this.words.values()) if (w.due > 0) n++;
    return n;
  }

  /**
   * Words that spaced review is not fixing: typed at least 4 times, still in the
   * queue, and still error-prone or clearly slow. `pos` is the spot where most of
   * the word's first-try errors happen (null when the problem is speed only).
   */
  drillCandidates(weight: (word: string) => number = () => 1): DrillCandidate[] {
    const typical = this.typicalIki;
    const out: DrillCandidate[] = [];
    for (const [word, s] of this.words) {
      if (s.due <= 0 || s.a < 4 || word.length < 4) continue;
      const slow = s.n > 0 ? Math.exp(s.m) / typical : 1;
      if (s.e < 0.35 && slow < 1.4) continue;
      let pos: number | null = null;
      let best = 1; // a spot needs at least 2 errors
      for (const [p, c] of Object.entries(s.ep ?? {})) if (c > best && +p < word.length) [pos, best] = [+p, c];
      out.push({ word, pos, errRate: s.e, slow, need: (s.e + Math.max(0, slow - 1)) * weight(word) });
    }
    return out.sort((a, b) => b.need - a.need);
  }

  /**
   * Keep the queue small enough to actually work through: beyond the cap, drop
   * the words that are least behind (mildest slowness and error rate).
   */
  private capQueue(): void {
    const queued = [...this.words].filter(([, w]) => w.due > 0);
    if (queued.length <= MAX_REVIEW_QUEUE) return;
    const g = this.global.m;
    const need = ([, w]: [string, WordStat]) => (w.n ? w.m - g : 0) + w.e;
    queued.sort((a, b) => need(a) - need(b));
    for (const [, w] of queued.slice(0, queued.length - MAX_REVIEW_QUEUE)) {
      w.due = 0;
      w.r = 0;
      w.s = 0;
    }
  }

  /**
   * Words whose review time has come, most valuable first: how far behind the
   * word is (slowness, error rate), how common it is (`weight`), and how overdue.
   */
  dueWords(now: number, limit: number, weight: (word: string) => number = () => 1): string[] {
    const due: [string, number][] = [];
    const g = this.global.m;
    for (const [word, s] of this.words) {
      if (s.due <= 0 || s.due > now) continue;
      const behind = (s.n ? Math.exp(Math.max(0, s.m - g)) : 1) + s.e;
      const overdue = 1 + Math.min(2, (now - s.due) / s.ivl);
      due.push([word, behind * overdue * weight(word)]);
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
   *
   * A pair's baseline is what this typist's fingers take for that *kind* of
   * movement (same finger, one-hand row jump, start of a word, ...), fitted from
   * their own data, so naturally slow movements aren't targeted for ever.
   */
  targets(freq: Map<string, number>, p: TargetParams): Target[] {
    const out: Target[] = [];
    const g = this.global.m;
    const ge = this.global.e;
    const geo = this.geometryModel();
    const mv = this.movement();
    // Judge pairs only against the movement costs nobody can practise away (same
    // finger, same hand, word start...): slow reaches or capitals still get flagged.
    const pairPrior = (gram: string) => (geo ? (expectedLog(geo, gram, true) ?? g) : g);
    // A letter is only weak if it is slow for the movements it is typed in: 'd' typed
    // mostly after 'e' (same finger) is expected to be slower than average.
    const charPrior = mv?.charExcused ?? new Map<string, number>();
    for (const [gram, f] of freq) {
      if (gram.length === 1 && gram === " ") continue;
      let kind: TargetKind;
      let s: Stat | undefined;
      let priorLog = g;
      if (gram.length === 1) {
        kind = "char";
        s = this.chars.get(gram);
        priorLog = charPrior.get(gram) ?? g;
      } else if (gram.length === 2) {
        kind = "bigram";
        s = this.bigrams.get(gram);
        priorLog = pairPrior(gram);
      } else if (gram.length === 3) {
        if (gram[1] === " ") continue;
        kind = "trigram";
        s = this.trigrams.get(gram);
        // A trigram is only interesting if it is slower than its final bigram
        // predicts (a context-specific problem), so use that as its prior.
        priorLog = this.estimate(this.bigrams.get(gram.slice(1)), pairPrior(gram.slice(1)), p.shrinkK);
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

  /** Keyboard layout used for movement costs (set by the app from the layout setting). */
  static keyboard: KeyGeometry = QWERTY;
  private geoCache: { n: number; kb: KeyGeometry; m: GeometryModel | null; mv: Movement | null } | null = null;
  /** use movement costs in the speed estimate for rarely typed pairs (off only for comparisons) */
  static movementInEstimate = true;

  /** This typist's fitted movement costs (refitted as data comes in), or null with little data. */
  geometryModel(): GeometryModel | null {
    const kb = Learner.keyboard;
    const n = this.global.n;
    // Refit after every ~500 new keystrokes: the coefficients move slowly.
    if (!this.geoCache || this.geoCache.kb !== kb || n - this.geoCache.n >= 500 || n < this.geoCache.n) {
      const m = fitGeometry(this.bigrams, kb);
      this.geoCache = { n, kb, m, mv: m ? this.buildMovement(m) : null };
    }
    return this.geoCache.m;
  }

  /** Per-letter averages of the expected movement cost, over the pairs each letter is typed in. */
  movement(): Movement | null {
    this.geometryModel();
    return this.geoCache?.mv ?? null;
  }

  private buildMovement(m: GeometryModel): Movement {
    const acc = new Map<string, [number, number, number]>();
    for (const [gram, s] of this.bigrams) {
      if (gram.length !== 2 || s.n === 0) continue;
      const all = expectedLog(m, gram);
      const exc = expectedLog(m, gram, true);
      if (all === null || exc === null) continue;
      const a = acc.get(gram[1]) ?? [0, 0, 0];
      acc.set(gram[1], [a[0] + s.n * all, a[1] + s.n * exc, a[2] + s.n]);
    }
    // (A letter's stats are made of exactly these transitions, so the scales match.)
    const charAll = new Map<string, number>();
    const charExcused = new Map<string, number>();
    for (const [c, [sa, se, n]] of acc) {
      if (n < 30) continue;
      charAll.set(c, sa / n);
      charExcused.set(c, se / n);
    }
    return { model: m, charAll, charExcused };
  }

  /**
   * How much slower (ln) typing `p` then `c` is expected to be than `c` usually is,
   * from the finger movement alone. 0 when unknown. Used as the prior of pairs that
   * have few samples of their own, e.g. a same-finger pair first met in a new word.
   */
  movementDelta(p: string, c: string): number {
    if (!Learner.movementInEstimate) return 0;
    const mv = this.movement();
    if (!mv) return 0;
    const base = mv.charAll.get(c);
    const e = base === undefined ? null : expectedLog(mv.model, p + c);
    return e === null || base === undefined ? 0 : e - base;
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
      habits: this.habits,
      drills: this.drills,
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
    l.habits = { ...blankHabits(), ...((d.habits as Habits) ?? {}) };
    l.drills = (d.drills as DrillItem[]) ?? [];
    return l;
  }
}
