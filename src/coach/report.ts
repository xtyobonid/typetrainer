import type { App } from "../app";
import { ERROR_LABEL } from "../core/keys";
import { matchedPenalty, type WordSample } from "../core/metrics";
import type { RoundRecord } from "../core/types";
import { MODEL_VERSION, type Learner, type Target } from "../model/learner";
import { BOUNDS, DEFAULT_PARAMS, isControlGram } from "../policy/policy";
import { habitSummary } from "./insights";

const DAY = 86_400_000;
const r1 = (x: number) => Math.round(x * 10) / 10;
const r3 = (x: number) => Math.round(x * 1000) / 1000;

function mean(xs: number[]): number | null {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

export function dailySummary(rounds: RoundRecord[]) {
  const by = new Map<string, RoundRecord[]>();
  for (const r of rounds) by.set(r.date, [...(by.get(r.date) ?? []), r]);
  return [...by.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, rs]) => {
      const practice = rs.filter((r) => r.purpose === "practice" && !r.aborted);
      return {
        date,
        rounds: rs.length,
        minutes: r1(rs.reduce((a, r) => a + r.summary.durationMs, 0) / 60000),
        practiceWpm: r1(mean(practice.map((r) => r.summary.wpm)) ?? 0),
        practiceAcc: r3(mean(practice.map((r) => r.summary.acc)) ?? 0),
        kinds: Object.fromEntries(
          (["words", "prose", "code"] as const).map((k) => [k, practice.filter((r) => r.kind === k).length]),
        ),
      };
    });
}

/** A break longer than this starts a new session. */
export const SESSION_GAP_MS = 15 * 60_000;
export const FATIGUE_BUCKETS = [0, 10, 20, 40, 60] as const;

/**
 * Speed in word rounds by minutes of typing into a session, relative to the
 * first 10 minutes of the same session (so day-to-day form cancels out).
 * Descriptive: later rounds also differ in which words came up.
 */
export function fatigueCurve(rounds: RoundRecord[]) {
  const sorted = [...rounds].sort((a, b) => a.ts - b.ts);
  const sessions: { min: number; wpm: number; words: boolean }[][] = [];
  let cur: { min: number; wpm: number; words: boolean }[] = [];
  let lastEnd = -Infinity;
  let active = 0;
  for (const r of sorted) {
    if (r.ts - lastEnd > SESSION_GAP_MS) {
      if (cur.length) sessions.push(cur);
      cur = [];
      active = 0;
    }
    lastEnd = r.ts + r.summary.durationMs;
    if (r.purpose === "practice" && !r.aborted && r.summary.wordsTyped >= 10) cur.push({ min: active / 60000, wpm: r.summary.wpm, words: r.kind === "words" });
    active += r.summary.durationMs;
  }
  if (cur.length) sessions.push(cur);
  const buckets = FATIGUE_BUCKETS.map((lo, i) => ({ lo, hi: FATIGUE_BUCKETS[i + 1] ?? Infinity, ratios: [] as number[], rounds: 0 }));
  let used = 0;
  for (const s of sessions) {
    const w = s.filter((x) => x.words);
    const first = w.filter((x) => x.min < 10);
    if (first.length < 3) continue;
    const base = mean(first.map((x) => x.wpm))!;
    used++;
    for (const b of buckets) {
      const xs = w.filter((x) => x.min >= b.lo && x.min < b.hi);
      if (xs.length < 2) continue;
      b.ratios.push(mean(xs.map((x) => x.wpm))! / base);
      b.rounds += xs.length;
    }
  }
  return {
    sessions: used,
    buckets: buckets
      .filter((b) => b.ratios.length)
      .map((b) => ({ lo: b.lo, label: b.hi === Infinity ? `${b.lo}+ min` : `${b.lo}–${b.hi} min`, sessions: b.ratios.length, rounds: b.rounds, rel: mean(b.ratios)! - 1 })),
  };
}

export function benchmarks(rounds: RoundRecord[]) {
  return rounds
    .filter((r) => r.purpose !== "practice")
    .map((r) => ({
      date: r.date,
      ts: r.ts,
      test: r.purpose,
      aborted: r.aborted,
      wpm: r1(r.summary.wpm),
      acc: r3(r.summary.acc),
      pauses500per100w: r1((100 * (r.metrics?.pauses500 ?? 0)) / Math.max(1, r.summary.wordsTyped)),
      medianIkiMs: r1(r.metrics?.medianIki ?? 0),
      p90IkiMs: r1(r.metrics?.p90Iki ?? 0),
      policyActive: r.policyId,
    }));
}

/**
 * Weekly unfamiliar-word penalty on practice word rounds. Uses the estimate
 * matched on word frequency and length when per-word samples exist (v0.7.2+);
 * otherwise the raw novel/familiar ratio, which overstates the penalty because
 * novel words are also rarer and longer.
 */
export function transferWeekly(rounds: RoundRecord[]) {
  const by = new Map<number, { n: number[]; f: number[]; samples: WordSample[] }>();
  for (const r of rounds) {
    if (r.purpose !== "practice" || r.kind !== "words") continue;
    const wk = Math.floor(r.ts / (7 * DAY));
    const b = by.get(wk) ?? { n: [], f: [], samples: [] };
    if (r.metrics?.novelMsPerKey) b.n.push(r.metrics.novelMsPerKey);
    if (r.metrics?.familiarMsPerKey) b.f.push(r.metrics.familiarMsPerKey);
    if (r.wordSamples) b.samples.push(...r.wordSamples);
    by.set(wk, b);
  }
  return [...by.entries()]
    .sort(([a], [b]) => a - b)
    .map(([wk, b]) => {
      const m = matchedPenalty(b.samples);
      const weekStart = new Date(wk * 7 * DAY).toISOString().slice(0, 10);
      if (m && m.matched >= 20) return { weekStart, penaltyPct: r1(m.penalty * 100), matched: true, words: m.matched };
      if (!b.n.length || !b.f.length) return null;
      return { weekStart, penaltyPct: r1((mean(b.n)! / mean(b.f)! - 1) * 100), matched: false, words: 0 };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);
}

function describeTargets(ts: Target[]) {
  return ts.map((t) => ({
    gram: JSON.stringify(t.gram),
    kind: t.kind,
    expMs: r1(t.expMs),
    baselineMs: r1(t.baselineMs),
    errRate: r3(t.errRate),
    samples: t.n,
    costPerWord: r3(t.cost),
  }));
}

/**
 * Slowest words typed cleanly at least 3 times. Words under 3 letters are left
 * out: their time per key is dominated by starting the word, not by the word.
 */
export function slowWords(l: Learner, limit = 15) {
  return [...l.words.entries()]
    .filter(([w, s]) => s.n >= 3 && w.length >= 3)
    .map(([w, s]) => ({ word: w, msPerKey: r1(Math.exp(s.m)), errRate: r3(s.e), typed: s.a }))
    .sort((a, b) => b.msPerKey - a.msPerKey)
    .slice(0, limit);
}

export async function buildReport(app: App): Promise<string> {
  await app.flush();
  const rounds = await app.db.all<RoundRecord>("rounds");
  const now = Date.now();
  const freq = app.generator.freqTable(app.policy);
  const p = app.policy.params;
  const targetsNow = app.learner.targets(freq, p).slice(0, 20);
  const past = await app.rebuildModel(undefined, now - 7 * DAY);
  const pastTargets = past.targets(freq, p);
  const pastMap = new Map(pastTargets.map((t) => [t.gram, t]));
  const pastTop = pastTargets.slice(0, 15).map((t) => t.gram);
  const currentMap = new Map(app.learner.targets(freq, p).map((t) => [t.gram, t]));
  const interventionCheck = [...new Set([...pastTop, ...targetsNow.slice(0, 10).map((t) => t.gram)])].map((g) => ({
    gram: JSON.stringify(g),
    expMs7dAgo: pastMap.get(g) ? r1(pastMap.get(g)!.expMs) : null,
    expMsNow: currentMap.get(g) ? r1(currentMap.get(g)!.expMs) : null,
    errRate7dAgo: pastMap.get(g) ? r3(pastMap.get(g)!.errRate) : null,
    errRateNow: currentMap.get(g) ? r3(currentMap.get(g)!.errRate) : null,
    wasTop15WeekAgo: pastTop.includes(g),
  }));
  const usage = new Map<string, number>();
  for (const r of rounds) usage.set(r.policyId, (usage.get(r.policyId) ?? 0) + 1);

  // Item-level randomised experiment: weak grams a week ago, split by arm.
  // Both arms regress to the mean equally, so the arm difference is the
  // estimate of what targeting itself achieved.
  const arms = { targeted: [] as number[], control: [] as number[] };
  for (const t of pastTargets.slice(0, 60)) {
    const nowT = currentMap.get(t.gram);
    if (!nowT || t.n < 5 || nowT.n <= t.n) continue;
    const arm = isControlGram(t.gram, p.controlFraction) ? "control" : "targeted";
    arms[arm].push(Math.log(nowT.expMs / t.expMs));
  }
  const armSummary = (xs: number[]) => ({
    grams: xs.length,
    meanChangePct: xs.length ? r1((Math.exp(mean(xs)!) - 1) * 100) : null,
  });
  const itemExperiment = {
    description:
      "Grams among last week's top-60 weaknesses. 'control' grams are never targeted (only occur naturally). " +
      "Change = expected IKI now vs 7 days ago (negative = faster).",
    controlFraction: p.controlFraction,
    targeted: armSummary(arms.targeted),
    control: armSummary(arms.control),
  };

  const data = {
    generatedAt: new Date(now).toISOString(),
    appVersion: rounds.at(-1)?.appVersion,
    modelVersion: MODEL_VERSION,
    typicalIkiMs: r1(app.learner.typicalIki),
    impliedWpm: r1(12000 / app.learner.typicalIki),
    globalErrorRate: r3(app.learner.global.e),
    activePolicy: app.policy,
    policyHistory: app.policies.map((x) => ({
      id: x.id,
      parentId: x.parentId,
      author: x.author,
      note: x.note,
      createdAt: new Date(x.createdAt).toISOString(),
      rounds: usage.get(x.id) ?? 0,
    })),
    paramBounds: BOUNDS,
    defaultParams: DEFAULT_PARAMS,
    daily: dailySummary(rounds).slice(-30),
    benchmarks: benchmarks(rounds).slice(-60),
    transferWeekly: transferWeekly(rounds).slice(-12),
    currentTargets: describeTargets(targetsNow),
    interventionCheck,
    itemExperiment,
    slowestFamiliarWords: slowWords(app.learner),
    mistakeHabits: (() => {
      const hs = habitSummary(app.learner.habits);
      if (!hs) return null;
      return {
        firstTryErrors: hs.errors,
        shareOfActiveTimeOnMistakesPct: r1(hs.lostShare * 100),
        kinds: hs.kinds.map((k) => ({ kind: ERROR_LABEL[k.kind], pct: r1(k.share * 100) })),
        sameHandShiftPct: hs.sameHandShift === null ? null : r1(hs.sameHandShift * 100),
      };
    })(),
    fatigue: fatigueCurve(rounds),
  };

  return `You are reviewing the training log of an adaptive typing trainer for one user.
Goal: improve real-world typing (unfamiliar words, natural prose, code), NOT practice scores.
The only unbiased outcome measures are "benchmarks" (held-out words and held-out prose, never trained).
Practice WPM and n-gram timings are biased by content selection; treat them as diagnostics only.
Day-to-day benchmark noise is large (often +/-3-5 WPM); do not over-interpret short trends or
attribute changes to a policy without enough benchmark days. Note regression to the mean in
"interventionCheck": the slowest n-grams a week ago will look improved even without any effect.

Respond with:
1. A short diagnosis (what limits this typist most, with evidence from the data).
2. Whether the current policy appears to help, hurt, or is unknown (be explicit about uncertainty).
3. A JSON object, in a \`\`\`json block, of the form
   {"note": "<one-line rationale>", "params": { ...full PolicyParams... }, "evaluateAfterDays": <int>}
   Every numeric parameter must lie within paramBounds. Change few parameters at a time so the
   effect is attributable. The user pastes this into the trainer, which validates and versions it.

DATA:
${JSON.stringify(data, null, 1)}
`;
}
