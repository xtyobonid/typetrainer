import { buildDigest, callLlm, DEFAULT_AI, MAX_CALLS_PER_DAY, writeCoachNote, type AiSettings, type CoachNote } from "./coach/ai";
import { aiArm } from "./coach/experiment";
import { benchPoints, CardScheduler, initialCardState, type BenchPoint, type Card, type CardState } from "./coach/insights";
import { analyze, type Analysis } from "./core/analysis";
import { DB } from "./core/db";
import { computeMetrics, type WordSample } from "./core/metrics";
import { APP_VERSION, localDate, type KeyEvent, type Purpose, type RoundRecord, type RoundSpec } from "./core/types";
import { buildPassagePrompt, parsePassages, pickPassage, type Passage } from "./gen/ai-text";
import { ASSESSMENT, Generator, type Corpus } from "./gen/generator";
import { autoBackup } from "./io/backup";
import type { ExternalResult } from "./io/monkeytype";
import { Learner, type DailySnapshot, type UpdateEvents } from "./model/learner";
import { Vocab } from "./model/vocab";
import { DEFAULT_POLICY, makePolicy, validateParams, type Policy } from "./policy/policy";

/** Benchmarks are taken after this many practice rounds each day (warm-up). */
export const WARMUP_ROUNDS = 2;

interface AssessState {
  date: string;
  done: Purpose[];
}

export interface UiSettings {
  /** one-line description of each round */
  captions: boolean;
  /** subtle marks under target sequences in untyped text */
  highlight: boolean;
  /** occasional between-round cards */
  cards: boolean;
  /** practice rounds between cards */
  cardEvery: number;
  /** what space/Enter do before a word is complete */
  spaceMode: "strict" | "skip";
  /** how often code rounds appear */
  codeRounds: "normal" | "less" | "off";
}

export const DEFAULT_UI: UiSettings = { captions: true, highlight: true, cards: true, cardEvery: 6, spaceMode: "strict", codeRounds: "normal" };

const CODE_SHARE = { normal: 1, less: 0.4, off: 0 } as const;

export interface RoundResult {
  record: RoundRecord;
  card: Card | null;
}

export class App {
  learner = new Learner();
  policy: Policy = DEFAULT_POLICY;
  policies: Policy[] = [DEFAULT_POLICY];
  generator!: Generator;
  vocab!: Vocab;
  corpus!: Corpus;
  snapshots: DailySnapshot[] = [];
  benches: BenchPoint[] = [];
  /** how often each held-out word already appeared in a words benchmark */
  benchSeen = new Map<string, number>();
  private countBenchWords(r: { purpose: string; words: string[] }): void {
    if (r.purpose === "assess-words") for (const w of r.words) this.benchSeen.set(w, (this.benchSeen.get(w) ?? 0) + 1);
  }
  ui: UiSettings = { ...DEFAULT_UI };
  ai: AiSettings = { ...DEFAULT_AI };
  coachNote: CoachNote | null = null;
  coachError = "";
  private coachBusy = false;
  aiPool: Passage[] = [];
  aiUsage = { date: "", calls: 0 };
  aiTextError = "";
  private aiTextBusy = false;
  private lastBatchAt = 0;
  private backupBusy = false;
  private backupDate = "";
  private cards = new CardScheduler(initialCardState());
  private assess: AssessState = { date: "", done: [] };
  practiceToday = 0;
  roundsToday = 0;
  msToday = 0;
  private saveChain: Promise<void> = Promise.resolve();

  private constructor(public db: DB) {}

  static async init(onProgress: (msg: string) => void): Promise<App> {
    const db = await DB.open();
    const app = new App(db);
    onProgress("loading vocabulary");
    const [words, corpus] = await Promise.all([
      fetch(import.meta.env.BASE_URL + "data/words.json").then((r) => r.json() as Promise<[string, number][]>),
      fetch(import.meta.env.BASE_URL + "data/sentences.json")
        .then((r) => (r.ok ? (r.json() as Promise<Corpus>) : { train: [], heldout: [] }))
        .catch(() => ({ train: [], heldout: [] })),
    ]);
    app.vocab = new Vocab(words);
    app.corpus = corpus;
    app.generator = new Generator(app.vocab, corpus, () => app.learner);

    const stored = (await db.all<Policy>("policies")).map((p) => ({ ...p, params: validateParams(p.params).params }));
    app.policies = [DEFAULT_POLICY, ...stored.sort((a, b) => a.createdAt - b.createdAt)];
    const activeId = await db.get<string>("activePolicy");
    app.policy = app.policies.find((p) => p.id === activeId) ?? DEFAULT_POLICY;
    app.ui = { ...DEFAULT_UI, ...((await db.get<UiSettings>("ui")) ?? {}) };
    app.ai = { ...DEFAULT_AI, ...((await db.get<AiSettings>("aiSettings")) ?? {}) };
    app.coachNote = (await db.get<CoachNote>("coachNote")) ?? null;
    app.aiUsage = (await db.get<App["aiUsage"]>("aiUsage")) ?? { date: "", calls: 0 };
    // Passages are written for the weak spots of the moment; stale ones are dropped.
    app.aiPool = ((await db.get<Passage[]>("aiPool")) ?? []).filter((p) => Date.now() - p.createdAt < 3 * 86_400_000);
    app.generator.aiSource = (kind, focus) => app.takePassage(kind, focus);
    app.cards = new CardScheduler({ ...initialCardState(), ...((await db.get<CardState>("cardState")) ?? {}) }, app.ui.cardEvery);

    // Learner: snapshot + replay of anything recorded after it (crash-safe).
    onProgress("loading model");
    app.snapshots = (await db.all<DailySnapshot>("snapshots")).sort((a, b) => a.date.localeCompare(b.date));
    const snap = Learner.fromJSON(await db.get("learner"), app.vocab.signature);
    if (snap) {
      app.learner = snap;
      const rest = await db.roundsAfter(snap.lastRoundId);
      if (rest.length) await app.replay(rest, true);
    } else {
      await app.rebuildModel(onProgress);
    }

    const today = localDate();
    const assess = await db.get<AssessState>("assess");
    // A stale record from a previous day must not reset today's counters later.
    app.assess = assess && assess.date === today ? assess : { date: today, done: [] };
    const todays = await db.roundsByDate(today);
    app.roundsToday = todays.length;
    app.practiceToday = todays.filter((r) => r.purpose === "practice" && !r.aborted).length;
    app.msToday = todays.reduce((a, r) => a + r.summary.durationMs, 0);
    const benchRounds = [...(await db.roundsByPurpose("assess-words")), ...(await db.roundsByPurpose("assess-prose"))];
    app.benches = benchPoints(benchRounds.sort((a, b) => a.ts - b.ts));
    for (const r of benchRounds) app.countBenchWords(r);
    app.backupIfDue();
    app.maybeRefillPool();
    return app;
  }

  /** Take the start-of-day snapshot the first time a day is seen. */
  private snapshotIfNewDay(date: string, sink: DailySnapshot[]): void {
    const last = this.snapshots.at(-1);
    if (last && last.date >= date) return;
    const s = this.learner.snapshot(date);
    this.snapshots.push(s);
    sink.push(s);
  }

  private analyzeRound(r: RoundSpec & { events: KeyEvent[]; ups?: number[] }): Analysis {
    return analyze(r.words, r.events, this.learner.hesitationMs(this.policy.params.hesitationFactor), {
      seps: r.seps,
      mode: r.spaceMode ?? "skip",
      ups: r.ups,
    });
  }

  /** Fold one analysed round into the model. Shared by live recording and replay so both agree. */
  private fold(an: Analysis, purpose: Purpose, ts: number): UpdateEvents {
    const events = this.learner.update(an, ts, (w) => this.trackWord(w));
    if (purpose === "practice") {
      this.learner.expose(an.words.filter((x) => x.typed !== "" && this.vocab.isHeldOut(x.word)).map((x) => x.word));
    }
    return events;
  }

  private async replay(rounds: RoundRecord[], snapshots: boolean): Promise<void> {
    const fresh: DailySnapshot[] = [];
    for (const r of [...rounds].sort((a, b) => (a.id ?? 0) - (b.id ?? 0))) {
      if (snapshots) this.snapshotIfNewDay(r.date, fresh);
      this.fold(this.analyzeRound(r), r.purpose, r.ts + r.summary.durationMs);
      this.learner.lastRoundId = Math.max(this.learner.lastRoundId, r.id ?? 0);
    }
    if (fresh.length) await this.db.putMany("snapshots", fresh);
  }

  /**
   * Recompute the whole model (and daily snapshots) from the immutable raw
   * keystroke log. With `until`, builds a past model without touching state.
   */
  async rebuildModel(onProgress: (msg: string) => void = () => undefined, until = Infinity): Promise<Learner> {
    const all = (await this.db.all<RoundRecord>("rounds")).filter((r) => r.ts < until);
    const keep = this.learner;
    const keepSnaps = this.snapshots;
    this.learner = new Learner();
    this.learner.vocabSig = this.vocab.signature;
    const prior = await this.externalPrior();
    if (prior) this.learner.applySpeedPrior(prior);
    onProgress(`rebuilding model from ${all.length} rounds`);
    const full = until === Infinity;
    if (full) {
      this.snapshots = [];
      await this.db.clear("snapshots");
    }
    await this.replay(all, full);
    const built = this.learner;
    if (!full) {
      this.learner = keep;
      this.snapshots = keepSnaps;
      return built;
    }
    await this.db.set("learner", built.toJSON());
    return built;
  }

  /**
   * Word-level stats and spaced review only for plain vocabulary words. Tokens
   * like "lakes," or "fetch(`/api`)" are still measured at the sequence level,
   * but must not end up in the review queue of lowercase word rounds.
   */
  trackWord(w: string): boolean {
    const r = this.vocab.rank.get(w);
    return r !== undefined && !this.vocab.heldout[r];
  }

  private rollDay(): void {
    const today = localDate();
    if (this.assess.date !== today) {
      this.assess = { date: today, done: [] };
      this.practiceToday = 0;
      this.roundsToday = 0;
      this.msToday = 0;
      this.backupIfDue();
    }
  }

  /** Daily backup to <project>/backups via the local server, off the typing path. */
  backupIfDue(delayMs = 1500): void {
    if (this.backupBusy || this.backupDate === localDate()) return;
    this.backupBusy = true;
    setTimeout(() => {
      this.flush()
        .then(() => autoBackup(this.db))
        .then(async (info) => {
          const last = info ?? (await this.db.get<{ date: string }>("lastBackup"));
          if (last) this.backupDate = last.date;
        })
        .catch((e) => {
          console.warn("automatic backup unavailable:", (e as Error).message);
          this.backupDate = localDate(); // don't retry every round; try again tomorrow
        })
        .finally(() => (this.backupBusy = false));
    }, delayMs);
  }

  /** Arm of the AI experiment this week, or undefined when the experiment isn't running. */
  get aiArmToday(): "on" | "off" | undefined {
    return this.aiReady && this.ai.practiceText && this.ai.experiment ? aiArm(localDate()) : undefined;
  }

  /** The active policy with the user's content preferences applied (e.g. fewer or no code rounds). */
  private effectivePolicy(): Policy {
    const share = CODE_SHARE[this.ui.codeRounds] ?? 1;
    const aiOff = this.aiArmToday === "off";
    if (share === 1 && !aiOff) return this.policy;
    const p = this.policy.params;
    return {
      ...this.policy,
      params: { ...p, kindWeights: { ...p.kindWeights, code: p.kindWeights.code * share }, aiShare: aiOff ? 0 : p.aiShare },
    };
  }

  nextSpec(): RoundSpec {
    this.rollDay();
    const arm = this.aiArmToday;
    const extra = { spaceMode: this.ui.spaceMode, ...(arm ? { aiArm: arm } : {}) };
    // Benchmarks always use the same engine rules, so changing the setting never breaks the trend.
    const bench = { ...extra, spaceMode: ASSESSMENT.spaceMode };
    if (this.practiceToday >= WARMUP_ROUNDS) {
      if (!this.assess.done.includes("assess-words")) return { ...this.generator.assessWords(this.assess.date, (w) => (this.benchSeen.get(w) ?? 0) + (this.learner.exposed.get(w) ?? 0)), ...bench };
      if (!this.assess.done.includes("assess-prose")) {
        if (this.corpus.heldout.length) return { ...this.generator.assessProse(this.assess.date), ...bench };
        this.assess.done.push("assess-prose"); // no held-out prose available: skip rather than leak training text
      }
    }
    let spec = this.generator.practice(this.effectivePolicy());
    if (!spec.words.length) spec = this.generator.wordsRound(this.effectivePolicy(), []);
    return { ...spec, ...extra };
  }

  /** Clean vocabulary words of a round, tagged with frequency, length and novelty (before folding). */
  private wordSamples(an: Analysis): WordSample[] {
    const out: WordSample[] = [];
    for (const w of an.words) {
      const r = this.vocab.rank.get(w.word);
      if (w.msPerKey === null || r === undefined || w.word.length < 3) continue;
      out.push([Math.round(this.vocab.zipf[r] * 2) / 2, w.word.length, Math.round(w.msPerKey * 10) / 10, this.learner.words.has(w.word) ? 0 : 1]);
    }
    return out;
  }

  /** Persist a finished (or skipped) round, fold it into the model, maybe pick a card. */
  record(spec: RoundSpec, events: KeyEvent[], aborted: boolean, ups?: number[]): RoundResult | null {
    this.rollDay();
    // Only counts for the day it was generated for (a benchmark started before midnight
    // must not use up the next day's benchmark).
    if (spec.purpose !== "practice" && spec.forDate === this.assess.date && !this.assess.done.includes(spec.purpose)) {
      // A skipped benchmark is not retried today: it would otherwise block practice.
      this.assess.done.push(spec.purpose);
      const a = { ...this.assess, done: [...this.assess.done] };
      this.enqueue(() => this.db.set("assess", a));
    }
    if (events.length < 2) return null;
    const ts = Date.now();
    const date = localDate();
    const newSnaps: DailySnapshot[] = [];
    this.snapshotIfNewDay(date, newSnaps);
    const an = this.analyzeRound({ ...spec, events, ups });
    // Benchmarks: "novel" = held-out words never met in practice text, "familiar" = met in prose.
    const seen = spec.purpose === "assess-words" ? (w: string) => this.learner.exposed.has(w) : (w: string) => this.learner.words.has(w);
    const metrics = computeMetrics(an, seen);
    const wordSamples =
      spec.purpose === "practice" && spec.kind === "words" ? this.wordSamples(an) : undefined;
    const record: RoundRecord = {
      ...spec,
      ts: ts - Math.round(an.summary.durationMs),
      date,
      events,
      ...(ups ? { ups: [...ups] } : {}),
      aborted,
      summary: an.summary,
      metrics,
      ...(wordSamples?.length ? { wordSamples } : {}),
      appVersion: APP_VERSION,
    };
    const before = { ...this.learner.totals };
    const upd = this.fold(an, spec.purpose, ts);
    // Detached copy now: later rounds must not leak into this round's persisted model.
    const model = this.learner.toJSON() as { lastRoundId: number };
    this.roundsToday++;
    if (spec.purpose === "practice" && !aborted) this.practiceToday++;
    this.msToday += an.summary.durationMs;
    if (spec.purpose !== "practice" && !aborted) this.benches.push(...benchPoints([record]));
    this.countBenchWords(record);

    let card: Card | null = null;
    if (this.ui.cards) {
      try {
        this.cards.every = this.ui.cardEvery;
        card = this.cards.next({
          learner: this.learner,
          before,
          record,
          events: upd,
          snapshots: this.snapshots,
          benches: this.benches,
          freq: this.generator.freqTable(this.policy),
          params: this.policy.params,
          targets: this.generator.targets(this.policy),
          coachNote: this.coachNote && this.coachNote.date === date ? { headline: this.coachNote.headline, body: `${this.coachNote.body} ${this.coachNote.plan}` } : null,
        });
      } catch (e) {
        console.error("card failed", e); // feedback must never break training
      }
    }
    const cardState = { ...this.cards.state };

    this.enqueue(async () => {
      if (newSnaps.length) await this.db.putMany("snapshots", newSnaps);
      const id = await this.db.addRound(record);
      record.id = id;
      this.learner.lastRoundId = Math.max(this.learner.lastRoundId, id);
      model.lastRoundId = id;
      await this.db.set("learner", model);
      await this.db.set("cardState", cardState);
    });
    this.maybeWriteCoachNote();
    this.maybeRefillPool();
    this.backupIfDue();
    return { record, card };
  }

  // ------------------------------------------------------------------ AI coach

  get aiReady(): boolean {
    return !!(this.ai.apiKey && this.ai.model);
  }

  /** Daily budget shared by every AI feature. */
  private takeCall(): boolean {
    const today = localDate();
    if (this.aiUsage.date !== today) this.aiUsage = { date: today, calls: 0 };
    if (this.aiUsage.calls >= MAX_CALLS_PER_DAY) return false;
    this.aiUsage.calls++;
    const u = { ...this.aiUsage };
    void this.db.set("aiUsage", u);
    return true;
  }

  takePassage(kind: "prose" | "code", focus: string[]): Passage | undefined {
    const p = pickPassage(this.aiPool, kind, focus);
    if (p) {
      this.aiPool = this.aiPool.filter((x) => x.id !== p.id);
      const pool = [...this.aiPool];
      this.enqueue(() => this.db.set("aiPool", pool));
    }
    return p;
  }

  /**
   * Keep a small cache of AI passages written for the current weak spots.
   * One batch call at a time, at most every 15 minutes, within the daily cap.
   */
  maybeRefillPool(): void {
    const a = this.ai;
    // Don't ask for code passages when code rounds are switched off.
    const registers = this.ui.codeRounds === "off" ? a.registers.filter((r) => r !== "code") : a.registers;
    if (!this.aiReady || !a.practiceText || !registers.length || this.aiTextBusy) return;
    if (this.aiArmToday === "off") return; // non-AI week of the experiment: no passages needed
    const usable = this.aiPool.filter((p) => this.ui.codeRounds !== "off" || p.kind !== "code");
    if (usable.length >= 4 || Date.now() - this.lastBatchAt < 15 * 60_000) return;
    if (!this.takeCall()) return;
    this.aiTextBusy = true;
    this.lastBatchAt = Date.now();
    // Single letters are trivially present in any text; ask for real sequences.
    const targets = this.generator
      .targets(this.policy)
      .map((t) => t.gram)
      .filter((g) => g.trim().length >= 2 || /[^a-z ]/.test(g))
      .slice(0, 10);
    const { system, user } = buildPassagePrompt(registers, a.languages, targets, 8);
    callLlm(a, system, user, fetch, 2500)
      .then(async (raw) => {
        const fresh = parsePassages(raw, registers, targets, a.model);
        if (!fresh.length) throw new Error("no usable passages in response");
        this.aiPool = [...this.aiPool, ...fresh].slice(-24);
        this.aiTextError = "";
        const pool = [...this.aiPool];
        await this.enqueue(() => this.db.set("aiPool", pool));
      })
      .catch((e) => {
        this.aiTextError = `${new Date().toLocaleTimeString()}: ${(e as Error).message}`;
      })
      .finally(() => (this.aiTextBusy = false));
  }

  coachDigest() {
    return buildDigest({
      learner: this.learner,
      snapshots: this.snapshots,
      benches: this.benches,
      freq: this.generator.freqTable(this.policy),
      targets: this.generator.targets(this.policy),
      policy: this.policy,
      today: localDate(),
    });
  }

  /** Once per day, after both benchmarks, in the background. Never blocks typing. */
  private maybeWriteCoachNote(): void {
    const today = localDate();
    if (!this.aiReady || !this.ai.daily || this.coachBusy) return;
    if (this.coachNote?.date === today || this.coachError.startsWith(today)) return;
    if (!this.assess.done.includes("assess-words") || !this.assess.done.includes("assess-prose")) return;
    void this.writeCoachNote().catch(() => undefined);
  }

  async writeCoachNote(): Promise<CoachNote> {
    if (!this.takeCall()) throw new Error(`daily AI call limit (${MAX_CALLS_PER_DAY}) reached`);
    this.coachBusy = true;
    const today = localDate();
    try {
      const note = await writeCoachNote(this.ai, this.coachDigest(), today);
      this.coachNote = note;
      this.coachError = "";
      await this.db.set("coachNote", note);
      const history = (await this.db.get<CoachNote[]>("coachNotes")) ?? [];
      await this.db.set("coachNotes", [...history, note].slice(-90));
      return note;
    } catch (e) {
      this.coachError = `${today}: ${(e as Error).message}`;
      throw e;
    } finally {
      this.coachBusy = false;
    }
  }

  async saveAi(s: AiSettings): Promise<void> {
    this.ai = s;
    this.coachError = "";
    this.aiTextError = "";
    this.lastBatchAt = 0;
    await this.db.set("aiSettings", s);
    this.maybeRefillPool();
  }

  async saveUi(s: UiSettings): Promise<void> {
    this.ui = s;
    await this.db.set("ui", s);
  }

  // ------------------------------------------------------------------ misc

  /** Serialise writes so a slow write can never reorder or interleave with another. */
  enqueue(fn: () => Promise<void>): Promise<void> {
    this.saveChain = this.saveChain.then(fn).catch((e) => {
      console.error("persist failed", e);
      this.onPersistError?.(String((e as Error)?.message ?? e));
    });
    return this.saveChain;
  }

  /** Set by the UI to surface storage failures instead of losing data silently. */
  onPersistError?: (message: string) => void;

  flush(): Promise<void> {
    return this.saveChain;
  }

  async activatePolicy(p: Policy): Promise<void> {
    if (!this.policies.some((x) => x.id === p.id)) {
      this.policies.push(p);
      await this.db.put("policies", p);
    }
    this.policy = p;
    await this.db.set("activePolicy", p.id);
  }

  async createPolicy(params: unknown, author: Policy["author"], note: string): Promise<Policy> {
    const p = makePolicy(params, author, note, this.policy.id);
    await this.activatePolicy(p);
    return p;
  }

  async importExternal(results: ExternalResult[]): Promise<number> {
    const existing = new Set((await this.db.all<ExternalResult>("external")).map((r) => r.extId));
    const fresh = results.filter((r) => !existing.has(r.extId));
    await this.db.addMany("external", fresh);
    // Without keystroke data, the most a summary can do is set a starting speed estimate.
    // It is stored with the import, so rebuilding the model re-applies it.
    const prior = await this.externalPrior();
    if (prior) this.learner.applySpeedPrior(prior); // persisted with the next round
    return fresh.length;
  }

  /** Median English WPM of imported Monkeytype results (null if fewer than 5). */
  private async externalPrior(): Promise<number | null> {
    const eng = (await this.db.all<ExternalResult>("external")).filter((r) => r.language?.startsWith("english") && r.wpm > 0);
    if (eng.length < 5) return null;
    const wpms = eng.map((r) => r.wpm).sort((a, b) => a - b);
    return wpms[Math.floor(wpms.length / 2)];
  }
}
