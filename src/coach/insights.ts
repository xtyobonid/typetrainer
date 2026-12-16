import type { RoundRecord, RoundSpec } from "../core/types";
import { ERROR_LABEL, type ErrorKind } from "../core/keys";
import { BASELINE_N, Learner, type DailySnapshot, type Habits, type Target, type TargetParams, type UpdateEvents } from "../model/learner";
import { isControlGram, type PolicyParams } from "../policy/policy";

export interface HabitSummary {
  errors: number;
  /** error kinds by frequency */
  kinds: { kind: ErrorKind; n: number; share: number }[];
  /** share of active time spent on mistakes */
  lostShare: number;
  /** Shift: share of capitals typed with the Shift on the same hand (null = not measured yet) */
  sameHandShift: number | null;
  shiftN: number;
  shiftLeadMs: number | null;
  /** share of Shift presses with the left Shift */
  leftShift: number | null;
}

export function habitSummary(h: Habits): HabitSummary | null {
  const kinds = (Object.entries(h.errKinds) as [ErrorKind, number][]).filter(([, n]) => n > 0);
  const errors = kinds.reduce((a, [, n]) => a + n, 0);
  if (!errors && !h.shiftN) return null;
  const sides = h.shiftL + h.shiftR;
  return {
    errors,
    kinds: kinds.map(([kind, n]) => ({ kind, n, share: n / Math.max(1, errors) })).sort((a, b) => b.n - a.n),
    lostShare: h.activeMs > 0 ? h.lostMs / h.activeMs : 0,
    sameHandShift: h.shiftN >= 20 ? h.shiftSame / h.shiftN : null,
    shiftN: h.shiftN,
    shiftLeadMs: h.shiftLeadN >= 20 ? h.shiftLead / h.shiftLeadN : null,
    leftShift: sides >= 20 ? h.shiftL / sides : null,
  };
}

/** Between-round feedback. Kept short: one title, one or two sentences. */
export interface Card {
  kind: CardKind;
  title: string;
  body: string;
  /** evidence grade for explainers ([E], [T], [X], [H]) */
  tag?: string;
}

export type CardKind = "benchmark" | "progress" | "week" | "weekly" | "rollover" | "habits" | "graduated" | "plan" | "review" | "milestone" | "explainer" | "coach";

export const show = (g: string) => `‘${g.replace(/ /g, "␣").replace(/\n/g, "↵")}’`;
const ms = (x: number) => `${Math.round(x)} ms`;

// ---------------------------------------------------------------------------
// Explainers: how the trainer works and why, with the strength of evidence.
// ---------------------------------------------------------------------------

export interface Explainer {
  id: string;
  title: string;
  body: string;
  tag: "[E]" | "[T]" | "[X]" | "[H]";
  /** shown preferentially when the round context matches */
  when?: "review" | "explore" | "targeted" | "prose" | "code" | "benchmark";
}

export const EXPLAINERS: Explainer[] = [
  {
    id: "interleave",
    title: "why your weak spots are mixed in, not drilled",
    body: "Interleaving targets with ordinary words feels harder than repeating one drill, but in motor-learning studies it tends to improve retention and transfer (contextual interference).",
    tag: "[X]",
    when: "targeted",
  },
  {
    id: "variety",
    title: "why a weak sequence shows up in many different words",
    body: "Practising a pattern across varied contexts generalises better than repeating one drill word, which mostly trains that single word. The trainer prefers words containing the target that you have typed least.",
    tag: "[X]",
    when: "targeted",
  },
  {
    id: "spacing",
    title: "why stumbled words come back later",
    body: "A word that trips you up twice, or is clearly slow, returns after ~10 minutes, then at ×3 longer intervals each time it goes smoothly. Spaced repetition is one of the most robust findings in learning research.",
    tag: "[E]",
    when: "review",
  },
  {
    id: "rare",
    title: "why some unusual words appear",
    body: "Hesitation on unfamiliar words happens when there is no stored 'chunk' for the word and you fall back to letter-by-letter control. Steady exposure to new mid-frequency words is aimed at exactly that.",
    tag: "[H]",
    when: "explore",
  },
  {
    id: "chunks",
    title: "words, not letters",
    body: "Skilled typists mostly hand whole words to their fingers; keystroke timing depends on how familiar the word and its letter sequences are. That is why everything is trained inside real words.",
    tag: "[T]",
  },
  {
    id: "cost",
    title: "how weak spots are chosen",
    body: "Each sequence is scored by how often it occurs in real text × how much slower or more error-prone it is than your own average. Very common sequences are down-weighted because they already get lots of natural practice.",
    tag: "[H]",
    when: "targeted",
  },
  {
    id: "benchmark",
    title: "why benchmarks use words you never practise",
    body: "Practice speed rises when the text gets easier, so it can't show real improvement. Benchmarks use held-out words and passages the trainer never selects for practice, so they measure transfer.",
    tag: "[E]",
    when: "benchmark",
  },
  {
    id: "control",
    title: "a small experiment runs in the background",
    body: "20% of letter sequences are never targeted on purpose. Comparing how they improve with targeted ones shows whether targeting actually works for you, instead of assuming it does.",
    tag: "[E]",
  },
  {
    id: "context",
    title: "why punctuation and capitals live in sentences",
    body: "Skills whose parts are tightly linked are generally learned better as a whole. Shift, commas and quotes are practised where they really occur: in prose and code.",
    tag: "[X]",
    when: "prose",
  },
  {
    id: "code",
    title: "why code rounds look like that",
    body: "Identifiers are made from real words so letter patterns stay natural, while templates cover the bracket, operator and quote sequences that dominate everyday programming. Weak symbols are favoured.",
    tag: "[H]",
    when: "code",
  },
  {
    id: "plateau",
    title: "plateaus are mostly noise",
    body: "Gains follow a power law: they get smaller with practice, and day-to-day scores vary by several WPM. Look at the multi-week trend, and at hesitation, not single days.",
    tag: "[E]",
  },
  {
    id: "focus",
    title: "where to put your attention",
    body: "Attending to the text and the flow of words tends to work better than thinking about your fingers. Let the trainer worry about which keys need work.",
    tag: "[X]",
  },
  {
    id: "errors",
    title: "errors cost more than they look",
    body: "A typo plus its correction costs several keystrokes of time. The weakness score charges each first-try error ~400 ms, so error-prone sequences rise in priority even when they are fast.",
    tag: "[T]",
  },
  {
    id: "rollover",
    title: "what rollover is",
    body: "Pressing the next key while the previous one is still down. In very large keystroke datasets, faster typists overlap keys more often. The trainer measures it; whether practising it directly helps is not established.",
    tag: "[T]",
  },
  {
    id: "short",
    title: "short and often is fine",
    body: "Practice spread across days usually beats the same amount crammed together. There is no session length to hit: stop whenever, and come back tomorrow.",
    tag: "[E]",
  },
  {
    id: "slips",
    title: "not all typos are the same",
    body: "Typing a letter too early (the next one overtakes it) is a timing slip between keys; hitting a neighbour is an aiming slip. The trainer charges early letters to the pair involved, so the pair gets practised.",
    tag: "[T]",
  },
];

// ---------------------------------------------------------------------------
// Pure analysis helpers
// ---------------------------------------------------------------------------

/** Rebuild a sequence-level learner from a daily snapshot (no word data). */
export function learnerFromSnapshot(s: DailySnapshot): Learner {
  const l = new Learner();
  l.global = { ...l.global, m: s.global.m, e: s.global.e, n: s.global.n };
  for (const [g, m, e, n] of s.grams) {
    const stat = { n, m, a: n, e, last: 0, b: 0, bt: 0, o: 0, on: 0 };
    (g.length === 1 ? l.chars : g.length === 2 ? l.bigrams : l.trigrams).set(g, stat);
  }
  return l;
}

/** Latest snapshot dated at least `days` before `today` (falls back to the oldest if allowMin). */
export function snapshotBefore(snaps: DailySnapshot[], today: string, days: number): DailySnapshot | undefined {
  const cutoff = new Date(today + "T12:00:00").getTime() - days * 86_400_000;
  let best: DailySnapshot | undefined;
  for (const s of snaps) if (new Date(s.date + "T12:00:00").getTime() <= cutoff) best = s;
  return best;
}

export interface Improvement {
  gram: string;
  thenMs: number;
  nowMs: number;
  /** negative = faster */
  pct: number;
}

/** Minimum relative change we are willing to call real (EWMA noise is ~±6-9%). */
const REAL_CHANGE = 0.15;

/** Sequences that clearly got faster since the user's first samples of them. */
export function sinceStart(l: Learner, freq: Map<string, number>, limit = 3): Improvement[] {
  const out: (Improvement & { value: number })[] = [];
  for (const map of [l.chars, l.bigrams, l.trigrams]) {
    for (const [g, s] of map) {
      if (!s.bt || s.n < BASELINE_N * 3 || g.trim() === "") continue;
      const then = Math.exp(s.b);
      const now = Math.exp(s.m);
      if (now > then * (1 - REAL_CHANGE)) continue;
      const f = freq.get(g) ?? 0;
      out.push({ gram: g, thenMs: then, nowMs: now, pct: now / then - 1, value: Math.pow(f, 0.6) * (then - now) });
    }
  }
  return out.sort((a, b) => b.value - a.value).slice(0, limit);
}

/** Sequences that clearly changed since a snapshot (needs ≥20 new samples). */
export function sinceSnapshot(l: Learner, snap: DailySnapshot, freq: Map<string, number>, limit = 3): Improvement[] {
  const out: (Improvement & { value: number })[] = [];
  for (const [g, m, , n] of snap.grams) {
    const s = l.gram(g);
    if (!s || n < 20 || s.n - n < 20 || g.trim() === "") continue;
    const then = Math.exp(m);
    const now = Math.exp(s.m);
    if (now > then * (1 - REAL_CHANGE)) continue;
    const f = freq.get(g) ?? 0;
    out.push({ gram: g, thenMs: then, nowMs: now, pct: now / then - 1, value: Math.pow(f, 0.6) * (then - now) });
  }
  return out.sort((a, b) => b.value - a.value).slice(0, limit);
}

/** Sequences that were top weaknesses in a snapshot and have since dropped well down the list. */
export function graduatedSince(
  l: Learner,
  snap: DailySnapshot,
  freq: Map<string, number>,
  p: TargetParams & Pick<PolicyParams, "controlFraction">,
): Improvement[] {
  const trainable = (t: Target) => !isControlGram(t.gram, p.controlFraction);
  const past = learnerFromSnapshot(snap).targets(freq, p).filter(trainable).slice(0, 15);
  const nowRank = new Map(l.targets(freq, p).filter(trainable).map((t, i) => [t.gram, i] as const));
  const out: Improvement[] = [];
  for (const t of past) {
    const s = l.gram(t.gram);
    if (!s || t.n < 10 || s.n - t.n < 20) continue;
    if ((nowRank.get(t.gram) ?? 999) < 40) continue;
    const now = Math.exp(s.m);
    out.push({ gram: t.gram, thenMs: t.expMs, nowMs: now, pct: now / t.expMs - 1 });
  }
  return out;
}

export interface BenchPoint {
  date: string;
  test: "assess-words" | "assess-prose";
  wpm: number;
  acc: number;
  pausesPer100: number;
  /** share of keystrokes pressed before the previous key was released (v0.6+) */
  rollover?: number;
  /** AI experiment arm of the week (v0.7+) */
  aiArm?: "on" | "off";
}

export function benchPoints(rounds: RoundRecord[]): BenchPoint[] {
  return rounds
    .filter((r) => (r.purpose === "assess-words" || r.purpose === "assess-prose") && !r.aborted)
    .map((r) => ({
      date: r.date,
      test: r.purpose as BenchPoint["test"],
      wpm: r.summary.wpm,
      acc: r.summary.acc,
      pausesPer100: (100 * (r.metrics?.pauses500 ?? 0)) / Math.max(1, r.summary.wordsTyped),
      ...(r.metrics?.rolloverRate !== undefined ? { rollover: r.metrics.rolloverRate } : {}),
      ...(r.aiArm ? { aiArm: r.aiArm } : {}),
    }));
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
const sd = (xs: number[]) => {
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / Math.max(1, xs.length - 1));
};

export interface ArmResult {
  n: number;
  /** mean change in time per keystroke, e.g. -0.12 = 12% faster */
  change: number | null;
}

/**
 * The built-in randomised experiment: of the sequences that were weak at the
 * snapshot, compare how the targeted ones changed against the never-targeted
 * control ones. Both regress to the mean equally, so the gap estimates the
 * effect of targeting itself.
 */
export function itemExperiment(
  l: Learner,
  snap: DailySnapshot,
  freq: Map<string, number>,
  p: TargetParams & Pick<PolicyParams, "controlFraction">,
): { targeted: ArmResult; control: ArmResult } {
  const past = learnerFromSnapshot(snap).targets(freq, p).slice(0, 60);
  const arms = { targeted: [] as number[], control: [] as number[] };
  for (const t of past) {
    const s = l.gram(t.gram);
    if (!s || t.n < 5 || s.n - t.n < 10) continue;
    arms[isControlGram(t.gram, p.controlFraction) ? "control" : "targeted"].push(Math.log(Math.exp(s.m) / t.expMs));
  }
  const arm = (xs: number[]): ArmResult => ({ n: xs.length, change: xs.length ? Math.exp(mean(xs)) - 1 : null });
  return { targeted: arm(arms.targeted), control: arm(arms.control) };
}

export interface WeekSummary {
  since: string;
  days: number;
  minutes: number;
  minutesPrev: number | null;
  bench: { test: BenchPoint["test"]; now: number; prev: number | null }[];
  experiment: { targeted: ArmResult; control: ArmResult };
  best: Improvement | null;
}

/** This week vs the week before, from daily snapshots and benchmarks (no DB reads). */
export function weekSummary(
  l: Learner,
  snaps: DailySnapshot[],
  benches: BenchPoint[],
  freq: Map<string, number>,
  p: TargetParams & Pick<PolicyParams, "controlFraction">,
  today: string,
): WeekSummary | null {
  const wk = snapshotBefore(snaps, today, 7);
  if (!wk) return null;
  const prev = snapshotBefore(snaps, today, 14);
  const inWeek = (d: string) => d > wk.date;
  const inPrev = (d: string) => !!prev && d > prev.date && d <= wk.date;
  const bench = (["assess-words", "assess-prose"] as const)
    .map((test) => {
      const now = benches.filter((b) => b.test === test && inWeek(b.date)).map((b) => b.wpm);
      const before = benches.filter((b) => b.test === test && inPrev(b.date)).map((b) => b.wpm);
      return { test, now: now.length ? mean(now) : NaN, prev: before.length ? mean(before) : null };
    })
    .filter((b) => Number.isFinite(b.now));
  return {
    since: wk.date,
    days: snaps.filter((s) => inWeek(s.date)).length,
    minutes: (l.totals.ms - wk.totals.ms) / 60000,
    minutesPrev: prev ? (wk.totals.ms - prev.totals.ms) / 60000 : null,
    bench,
    experiment: itemExperiment(l, wk, freq, p),
    best: sinceSnapshot(l, wk, freq, 1)[0] ?? null,
  };
}

const pct = (x: number) => `${x > 0 ? "+" : ""}${Math.round(x * 100)}%`;

export function describeExperiment(e: { targeted: ArmResult; control: ArmResult }): string {
  if (e.targeted.n < 5 || e.control.n < 3 || e.targeted.change === null || e.control.change === null) {
    return "Too few sequences yet to compare targeted with untargeted ones.";
  }
  const gap = e.targeted.change - e.control.change;
  const verdict = Math.abs(gap) < 0.04 ? "no clear difference yet" : gap < 0 ? "targeting looks like it helps" : "targeting isn't showing an advantage yet";
  return `Targeted sequences ${pct(e.targeted.change)} vs untargeted ${pct(e.control.change)} (time per key, n=${e.targeted.n}/${e.control.n}): ${verdict}.`;
}

export function weeklyCard(w: WeekSummary): Card {
  const parts: string[] = [];
  parts.push(`${Math.round(w.minutes)} min over ${w.days} day${w.days === 1 ? "" : "s"}${w.minutesPrev !== null ? ` (week before: ${Math.round(w.minutesPrev)})` : ""}.`);
  for (const b of w.bench) {
    const name = b.test === "assess-words" ? "Unfamiliar words" : "Fresh prose";
    parts.push(b.prev !== null ? `${name} ${Math.round(b.prev)} → ${Math.round(b.now)} wpm.` : `${name} ${Math.round(b.now)} wpm.`);
  }
  if (w.best) parts.push(`Biggest gain: ${show(w.best.gram)} ${pct(w.best.pct)}.`);
  parts.push(describeExperiment(w.experiment));
  return { kind: "weekly", title: `your week since ${w.since}`, body: parts.join(" ") };
}

/** Honest read-out of a benchmark result against the user's own history. */
export function benchmarkCard(latest: BenchPoint, history: BenchPoint[]): Card {
  const label = latest.test === "assess-words" ? "unfamiliar words" : "fresh prose";
  const prev = history.filter((b) => b.test === latest.test && b.date < latest.date);
  const title = `benchmark · ${label}: ${Math.round(latest.wpm)} wpm, ${Math.round(latest.acc * 100)}%`;
  if (prev.length < 3) {
    return {
      kind: "benchmark",
      title,
      body: `Baseline ${prev.length + 1}/4. Material you never practise, so over the coming weeks this is the honest measure of progress.`,
    };
  }
  const recent = prev.slice(-7);
  const avg = mean(recent.map((b) => b.wpm));
  const spread = Math.max(2, sd(prev.slice(-14).map((b) => b.wpm)));
  const first = prev.slice(0, Math.min(5, prev.length));
  const firstAvg = mean(first.map((b) => b.wpm));
  const best = Math.max(...prev.map((b) => b.wpm));
  const diff = latest.wpm - avg;
  let verdict: string;
  if (latest.wpm > best) verdict = "Your best so far.";
  else if (Math.abs(diff) <= spread) verdict = `Within your normal day-to-day range (±${Math.round(spread)}).`;
  else if (diff > 0) verdict = "A good day — above your usual range.";
  else verdict = "Below your usual range; one day means little.";
  const pauses =
    latest.test === "assess-words" && prev.length >= 5
      ? ` Pauses >0.5 s: ${latest.pausesPer100.toFixed(1)}/100 words (first days ${mean(first.map((b) => b.pausesPer100)).toFixed(1)}).`
      : "";
  return {
    kind: "benchmark",
    title,
    body: `Recent average ${Math.round(avg)}, first days ${Math.round(firstAvg)}. ${verdict}${pauses}`,
  };
}

export const WORD_MILESTONES = [1_000, 5_000, 10_000, 25_000, 50_000, 100_000, 250_000, 500_000, 1_000_000];
export const HOUR_MILESTONES = [1, 3, 5, 10, 25, 50, 100, 250];

export function milestoneCard(before: Learner["totals"], after: Learner["totals"]): Card | null {
  for (const w of WORD_MILESTONES) {
    if (before.words < w && after.words >= w) {
      return { kind: "milestone", title: `${w.toLocaleString()} words typed here`, body: `${(after.ms / 3_600_000).toFixed(1)} hours of practice across ${after.rounds.toLocaleString()} rounds.` };
    }
  }
  for (const h of HOUR_MILESTONES) {
    if (before.ms < h * 3_600_000 && after.ms >= h * 3_600_000) {
      return { kind: "milestone", title: `${h} hour${h > 1 ? "s" : ""} of practice`, body: `${after.words.toLocaleString()} words so far. Small daily sessions add up.` };
    }
  }
  return null;
}

/** Plain-language reason a target was chosen. */
export function whyTarget(t: Target, freq: Map<string, number>, typicalIki: number): string {
  const f = freq.get(t.gram) ?? 0;
  const per = f > 0 ? Math.max(1, Math.round(1 / f)) : 0;
  const often = per <= 1 ? "in almost every word" : per > 0 ? `about once every ${per} words` : "regularly";
  const base = t.baselineMs || typicalIki;
  const slow = t.expMs / Math.max(1, base);
  const parts: string[] = [];
  const what = t.kind === "trigram" ? "what its last two letters usually take" : t.kind === "bigram" ? "what that finger movement usually takes you" : "what you'd expect from the letters it follows";
  if (slow > 1.1) parts.push(`takes ${slow.toFixed(1)}× ${what}`);
  if (t.errRate > 0.04) parts.push(`${Math.round(t.errRate * 100)}% first-try errors`);
  if (t.n < 10) parts.push("barely measured yet");
  return `${show(t.gram)} appears ${often} and ${parts.join(", ") || "is slightly behind your average"}.`;
}

/** One-line description of the round about to be typed. */
export function caption(spec: RoundSpec): string {
  if (spec.purpose !== "practice") return "";
  const t = spec.targets.map(show).join("  ");
  if (spec.register) return t ? `${spec.register}  ·  AI-written for ${t}` : spec.register;
  if (spec.kind === "words") {
    const count = (s: string) => spec.sources.filter((x) => x === s).length;
    const bits = [t && `focus ${t}`, count("review") && `${count("review")} review`, count("explore") && `${count("explore")} new`].filter(Boolean);
    return ["words", ...bits].join("  ·  ");
  }
  if (spec.kind === "prose") return t ? `prose  ·  chosen for ${t}` : "prose";
  if (spec.kind === "drill") {
    const ws = (spec.drill ?? []).filter((d) => d.arm === "drill").map((d) => d.word);
    return ["drill", ws.length && `words you keep tripping on: ${ws.join(", ")}`, t && `trouble spots ${t}`].filter(Boolean).join("  ·  ");
  }
  return t ? `code  ·  symbols ${t}` : "code";
}

// ---------------------------------------------------------------------------
// Scheduling: feedback is intermittent on purpose. Constant feedback tends to
// become a crutch in motor learning (guidance hypothesis), and it is noisy.
// ---------------------------------------------------------------------------

export interface CardContext {
  learner: Learner;
  before: Learner["totals"];
  record: RoundRecord;
  events: UpdateEvents;
  snapshots: DailySnapshot[];
  benches: BenchPoint[];
  freq: Map<string, number>;
  params: PolicyParams;
  targets: Target[];
  coachNote?: { headline: string; body: string } | null;
}

export interface CardState {
  roundsSince: number;
  /** active typing ms since the last card */
  msSince?: number;
  rotation: number;
  seenExplainers: string[];
  pendingRecovered: string[];
  pendingGraduated: string[];
  shownCoachDate: string;
  lastWeekly: string;
  /** day the rollover card was last shown (it changes slowly) */
  lastRollover?: string;
  lastHabits?: string;
}

export const ROTATION: CardKind[] = ["progress", "review", "plan", "explainer", "week", "habits", "rollover", "graduated", "explainer"];

/** Never two cards back to back, however long a round is. */
export const MIN_ROUNDS_BETWEEN_CARDS = 2;

export function initialCardState(): CardState {
  return { roundsSince: 0, msSince: 0, rotation: 0, seenExplainers: [], pendingRecovered: [], pendingGraduated: [], shownCoachDate: "", lastWeekly: "" };
}

export function daysBetween(a: string, b: string): number {
  return Math.round((new Date(b + "T12:00:00").getTime() - new Date(a + "T12:00:00").getTime()) / 86_400_000);
}

export class CardScheduler {
  /** `minutes`: active typing time between rotation cards */
  constructor(public state: CardState, public minutes = 3) {}

  next(ctx: CardContext): Card | null {
    const st = this.state;
    st.pendingRecovered = [...new Set([...st.pendingRecovered, ...ctx.events.recovered])].slice(-20);
    st.pendingGraduated = [...new Set([...st.pendingGraduated, ...ctx.events.graduated])].slice(-20);
    st.roundsSince++;
    st.msSince = (st.msSince ?? 0) + (ctx.record.summary?.durationMs ?? 0);

    const r = ctx.record;
    if (r.purpose === "assess-words" || r.purpose === "assess-prose") {
      const latest = ctx.benches.at(-1);
      if (latest && !r.aborted) return this.emit(benchmarkCard(latest, ctx.benches.slice(0, -1)));
    }
    const ms = milestoneCard(ctx.before, ctx.learner.totals);
    if (ms) return this.emit(ms);
    if (r.aborted) return null;
    // Weekly review: once at least 7 days after the previous one (needs a week of history).
    if (!st.lastWeekly || daysBetween(st.lastWeekly, r.date) >= 7) {
      const w = weekSummary(ctx.learner, ctx.snapshots, ctx.benches, ctx.freq, ctx.params, r.date);
      if (w) {
        st.lastWeekly = r.date;
        return this.emit(weeklyCard(w));
      }
    }
    const coach = this.build("coach", ctx);
    if (coach) return this.emit(coach);
    if (st.roundsSince < MIN_ROUNDS_BETWEEN_CARDS || (st.msSince ?? 0) < this.minutes * 60_000) return null;

    for (let i = 0; i < ROTATION.length; i++) {
      const kind = ROTATION[(st.rotation + i) % ROTATION.length];
      const card = this.build(kind, ctx);
      if (card) {
        st.rotation = (st.rotation + i + 1) % ROTATION.length;
        return this.emit(card);
      }
    }
    return null;
  }

  private emit(c: Card): Card {
    this.state.roundsSince = 0;
    this.state.msSince = 0;
    return c;
  }

  build(kind: CardKind, ctx: CardContext): Card | null {
    const l = ctx.learner;
    const st = this.state;
    switch (kind) {
      case "progress": {
        const imp = sinceStart(l, ctx.freq);
        if (imp.length) {
          return {
            kind,
            title: "since you started",
            body: imp.map((x) => `${show(x.gram)} ${ms(x.thenMs)} → ${ms(x.nowMs)}`).join("   ·   "),
          };
        }
        if (l.global.n > 4000) {
          const then = Math.exp(l.global.b);
          const now = l.typicalIki;
          if (now < then * 0.95) {
            return { kind, title: "since you started", body: `Typical keystroke ${ms(then)} → ${ms(now)} (≈${Math.round(12000 / then)} → ${Math.round(12000 / now)} wpm pace).` };
          }
        }
        return null;
      }
      case "week": {
        const snap = snapshotBefore(ctx.snapshots, ctx.record.date, 7) ?? snapshotBefore(ctx.snapshots, ctx.record.date, 2);
        if (!snap) return null;
        const imp = sinceSnapshot(l, snap, ctx.freq);
        if (!imp.length) return null;
        return { kind, title: `since ${snap.date}`, body: imp.map((x) => `${show(x.gram)} ${Math.round(x.pct * 100)}%`).join("   ·   ") + "  (time per keystroke)" };
      }
      case "graduated": {
        const snap = snapshotBefore(ctx.snapshots, ctx.record.date, 7) ?? snapshotBefore(ctx.snapshots, ctx.record.date, 3);
        if (!snap) return null;
        const g = graduatedSince(l, snap, ctx.freq, ctx.params);
        if (!g.length) return null;
        return {
          kind,
          title: "no longer weak spots",
          body: `${g.slice(0, 3).map((x) => `${show(x.gram)} ${ms(x.thenMs)} → ${ms(x.nowMs)}`).join("   ·   ")}. Focus has moved on.`,
        };
      }
      case "plan": {
        const t = ctx.targets;
        if (t.length < 2) return null;
        const top = t[0];
        const queue = t.slice(1, 5).map((x) => show(x.gram)).join(" ");
        return { kind, title: `working on ${show(top.gram)}`, body: `${whyTarget(top, ctx.freq, l.typicalIki)} Next in line: ${queue}. Focus shifts automatically as each catches up.` };
      }
      case "review": {
        if (st.pendingGraduated.length) {
          const w = st.pendingGraduated.splice(0, 3);
          return { kind, title: "graduated from review", body: `${w.join(", ")}: fluent at growing intervals, so they leave the review queue.` };
        }
        if (st.pendingRecovered.length >= 2) {
          const w = st.pendingRecovered.splice(0, 4);
          return { kind, title: "recovered", body: `${w.join(", ")} tripped you up before and went smoothly this time. Each returns later at a longer interval until it sticks.` };
        }
        return null;
      }
      case "explainer": {
        // Each explainer is shown once as a card; afterwards they live under "how it works".
        const ctxTag = contextTag(ctx.record);
        const pool = EXPLAINERS.filter((e) => !st.seenExplainers.includes(e.id));
        if (!pool.length) return null;
        const e = pool.find((x) => x.when && x.when === ctxTag) ?? pool[0];
        st.seenExplainers.push(e.id);
        return { kind, title: e.title, body: e.body, tag: e.tag };
      }
      case "rollover": {
        const g = l.global;
        if (g.on < 1500 || st.lastRollover === ctx.record.date) return null;
        st.lastRollover = ctx.record.date;
        const start = g.ob;
        const now = g.o;
        const change = Math.abs(now - start) >= 0.03 ? ` (when you started: ${Math.round(start * 100)}%)` : "";
        return {
          kind,
          title: `rollover: ${Math.round(now * 100)}% of keystrokes`,
          body: `That is how often you press the next key before releasing the previous one${change}. Faster typists overlap keys more; it tends to grow with fluency, so there is no need to force it.`,
          tag: "[T]",
        };
      }
      case "habits": {
        const hs = habitSummary(l.habits);
        if (!hs || hs.errors < 150 || st.lastHabits === ctx.record.date) return null;
        st.lastHabits = ctx.record.date;
        const [a, b] = hs.kinds;
        return {
          kind,
          title: `mistakes cost ${Math.round(hs.lostShare * 100)}% of your typing time`,
          body: `Most common: ${ERROR_LABEL[a.kind]} (${Math.round(a.share * 100)}%)${b ? `, then ${ERROR_LABEL[b.kind]} (${Math.round(b.share * 100)}%)` : ""}. That counts wrong keys, backspacing and getting going again.`,
          tag: "[T]",
        };
      }
      case "coach": {
        const n = ctx.coachNote;
        if (!n || st.shownCoachDate === ctx.record.date) return null;
        st.shownCoachDate = ctx.record.date;
        return { kind, title: n.headline, body: shortenNote(n.body) };
      }
      default:
        return null;
    }
  }
}

/**
 * The between-round card has room for about two lines: keep whole sentences
 * up to ~180 characters and point to the full note.
 */
export function shortenNote(body: string, max = 180): string {
  const more = " Full note: progress → today.";
  if (body.length <= max) return body;
  // A sentence ends at . ! ? followed by whitespace (so "3.1×" is not split).
  const sentences = body.split(/(?<=[.!?])\s+/);
  let out = "";
  for (const s of sentences) {
    if ((out + " " + s).trim().length > max) break;
    out = (out + " " + s).trim();
  }
  if (!out) out = body.slice(0, max - 1).replace(/\s+\S*$/, "") + "…";
  return out.trim() + more;
}

function contextTag(r: RoundRecord): Explainer["when"] | undefined {
  if (r.purpose !== "practice") return "benchmark";
  if (r.kind === "prose") return "prose";
  if (r.kind === "code") return "code";
  if (r.sources.includes("review")) return "review";
  if (r.sources.includes("explore")) return "explore";
  return "targeted";
}

/** Map of which letters of `word` belong to an occurrence of any target gram. */
export function focusMask(word: string, targets: string[]): boolean[] {
  const mask = new Array<boolean>(word.length).fill(false);
  const padded = " " + word + " ";
  for (const g of targets) {
    let i = padded.indexOf(g);
    while (i >= 0) {
      for (let j = i; j < i + g.length; j++) if (j >= 1 && j <= word.length) mask[j - 1] = true;
      i = padded.indexOf(g, i + 1);
    }
  }
  return mask;
}
