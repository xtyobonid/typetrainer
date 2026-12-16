import type { DailySnapshot, Learner, Target } from "../model/learner";
import type { Policy } from "../policy/policy";
import { ERROR_LABEL } from "../core/keys";
import { aiExperimentReadout } from "./experiment";
import {
  graduatedSince,
  habitSummary,
  itemExperiment,
  show,
  sinceSnapshot,
  sinceStart,
  snapshotBefore,
  whyTarget,
  type BenchPoint,
} from "./insights";

export interface AiSettings {
  provider: "openai" | "anthropic";
  /** OpenAI-compatible base URL, e.g. https://openrouter.ai/api/v1 or https://api.openai.com/v1 */
  baseUrl: string;
  model: string;
  apiKey: string;
  /** write one coach note per day automatically (after the benchmarks) */
  daily: boolean;
  /** generate practice passages in the user's own registers */
  practiceText: boolean;
  registers: string[];
  /** programming languages for code passages */
  languages: string;
  /** alternate AI-on / AI-off weeks to measure whether AI passages help */
  experiment: boolean;
}

export const DEFAULT_AI: AiSettings = {
  provider: "openai",
  baseUrl: "https://openrouter.ai/api/v1",
  model: "",
  apiKey: "",
  daily: true,
  practiceText: true,
  registers: ["chat", "email", "code"],
  languages: "TypeScript, Python",
  experiment: true,
};

/** Hard cap on API calls per day (notes + passages), whatever else happens. */
export const MAX_CALLS_PER_DAY = 8;

export interface CoachNote {
  date: string;
  createdAt: number;
  model: string;
  headline: string;
  body: string;
  plan: string;
  tip: string;
}

const r1 = (x: number) => Math.round(x * 10) / 10;

export interface DigestInput {
  learner: Learner;
  snapshots: DailySnapshot[];
  benches: BenchPoint[];
  freq: Map<string, number>;
  targets: Target[];
  policy: Policy;
  today: string;
}

/** Compact, factual summary for the LLM (a few KB → well under a cent per call). */
export function buildDigest(d: DigestInput) {
  const l = d.learner;
  const p = d.policy.params;
  const week = snapshotBefore(d.snapshots, d.today, 7) ?? snapshotBefore(d.snapshots, d.today, 2);
  let experiment: unknown = "not enough history yet";
  if (week) {
    const e = itemExperiment(l, week, d.freq, p);
    const fmt = (x: number | null) => (x === null ? null : r1(x * 100));
    experiment = {
      since: week.date,
      targetedChangePct: fmt(e.targeted.change),
      targetedN: e.targeted.n,
      controlChangePct: fmt(e.control.change),
      controlN: e.control.n,
      note: "negative = faster; control sequences are never targeted. Small N is inconclusive.",
    };
  }
  const queue = l.queueSize;
  const hs = habitSummary(l.habits);
  const habits = hs && hs.errors >= 100
    ? {
        mistakesShareOfTypingTimePct: r1(hs.lostShare * 100),
        errorKindsPct: Object.fromEntries(hs.kinds.slice(0, 4).map((k) => [ERROR_LABEL[k.kind], r1(k.share * 100)])),
        capitalsWithSameHandShiftPct: hs.sameHandShift === null ? "not measured yet" : r1(hs.sameHandShift * 100),
      }
    : "not enough data yet";
  return {
    today: d.today,
    totals: { rounds: l.totals.rounds, words: l.totals.words, hours: r1(l.totals.ms / 3_600_000), daysWithData: d.snapshots.length },
    typicalKeystrokeMs: { firstSessions: l.global.n > 2000 ? r1(Math.exp(l.global.b)) : null, now: r1(l.typicalIki) },
    firstTryErrorRatePct: r1(l.global.e * 100),
    rolloverPct: l.global.on >= 200 ? { firstSessions: r1(l.global.ob * 100), now: r1(l.global.o * 100) } : "not measured yet",
    benchmarks: d.benches.slice(-20).map((b) => ({ date: b.date, test: b.test === "assess-words" ? "unfamiliar-words" : "fresh-prose", wpm: r1(b.wpm), accPct: r1(b.acc * 100), pausesPer100Words: r1(b.pausesPer100) })),
    currentFocus: d.targets.slice(0, 5).map((t) => ({ seq: show(t.gram), ms: r1(t.expMs), why: whyTarget(t, d.freq, l.typicalIki) })),
    improvedSinceStart: sinceStart(l, d.freq, 5).map((x) => ({ seq: show(x.gram), thenMs: r1(x.thenMs), nowMs: r1(x.nowMs) })),
    improvedThisWeek: week ? sinceSnapshot(l, week, d.freq, 5).map((x) => ({ seq: show(x.gram), changePct: r1(x.pct * 100) })) : [],
    noLongerWeak: week ? graduatedSince(l, week, d.freq, p).map((x) => show(x.gram)) : [],
    reviewQueueWords: queue,
    mistakeHabits: habits,
    targetingExperiment: experiment,
    aiPassageExperiment: aiExperimentReadout(d.benches).verdict,
    policy: { id: d.policy.id, note: d.policy.note },
  };
}

const SYSTEM = `You are a concise, honest typing coach inside an adaptive typing trainer.
The trainer already chooses all practice automatically; your job is to help the user understand what they are working on, why, and how they are progressing.
Rules:
- Use only facts and numbers present in the data. Never invent numbers.
- Benchmarks (held-out material) are the only unbiased progress measure; day-to-day noise is several WPM, so do not over-interpret single days.
- If data is thin, say so briefly and focus on what is being worked on.
- Plain, warm, second-person language. No hype, no emojis, no exclamation marks.
- Do not ask the user to change technique or settings; the trainer handles training.
- Weak spots are practised mixed into ordinary words and sentences, never drilled in isolation: don't say "drill".
- Don't promise that something will improve; say what is being practised and what the data shows so far.
Respond with JSON only: {"headline": string (<=70 chars), "body": string (<=260 chars: what they're working on and recent progress), "plan": string (<=180 chars: what comes next), "tip": string (<=150 chars: one useful observation or piece of knowledge)}`;

export function parseNote(text: string): Omit<CoachNote, "date" | "createdAt" | "model"> {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("no JSON in response");
  const j = JSON.parse(m[0]) as Record<string, unknown>;
  const field = (k: string, max: number) => {
    const v = j[k];
    if (typeof v !== "string" || !v.trim()) throw new Error(`missing "${k}"`);
    const s = v.trim().replace(/\s+/g, " ");
    return s.length > max ? s.slice(0, max - 1).trimEnd() + "…" : s;
  };
  return { headline: field("headline", 90), body: field("body", 320), plan: field("plan", 240), tip: field("tip", 200) };
}

export async function callLlm(s: AiSettings, system: string, user: string, fetchFn: typeof fetch = fetch, maxTokens = 700): Promise<string> {
  if (!s.apiKey || !s.model) throw new Error("AI coach not configured");
  if (s.provider === "anthropic") {
    const r = await fetchFn("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": s.apiKey,
        "anthropic-version": "2023-06-01",
        "anthropic-dangerous-direct-browser-access": "true",
      },
      body: JSON.stringify({ model: s.model, max_tokens: maxTokens, system, messages: [{ role: "user", content: user }] }),
    });
    if (!r.ok) throw new Error(`Anthropic ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const j = await r.json();
    return (j.content ?? []).map((c: { text?: string }) => c.text ?? "").join("");
  }
  const r = await fetchFn(s.baseUrl.replace(/\/+$/, "") + "/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${s.apiKey}` },
    body: JSON.stringify({
      model: s.model,
      temperature: 0.4,
      max_tokens: maxTokens,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    }),
  });
  if (!r.ok) throw new Error(`${s.baseUrl} ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j = await r.json();
  return j.choices?.[0]?.message?.content ?? "";
}

/** Model ids offered by the endpoint (OpenAI-compatible `/models`, or Anthropic's). */
export async function listModels(s: AiSettings, fetchFn: typeof fetch = fetch): Promise<string[]> {
  const r =
    s.provider === "anthropic"
      ? await fetchFn("https://api.anthropic.com/v1/models?limit=100", {
          headers: { "x-api-key": s.apiKey, "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true" },
        })
      : await fetchFn(s.baseUrl.replace(/\/+$/, "") + "/models", { headers: s.apiKey ? { authorization: `Bearer ${s.apiKey}` } : {} });
  if (!r.ok) throw new Error(`model list ${r.status}: ${(await r.text()).slice(0, 160)}`);
  const j = (await r.json()) as { data?: { id?: string }[] };
  return (j.data ?? []).map((m) => m.id ?? "").filter(Boolean).sort();
}

/** One tiny request to check key, model and endpoint. Does not count toward the daily cap. */
export async function testConnection(s: AiSettings, fetchFn: typeof fetch = fetch): Promise<string> {
  const text = await callLlm(s, "Reply with the single word: ok", "ping", fetchFn, 16);
  return text.trim().slice(0, 40) || "(empty reply)";
}

export async function writeCoachNote(s: AiSettings, digest: unknown, today: string, fetchFn: typeof fetch = fetch): Promise<CoachNote> {
  const text = await callLlm(s, SYSTEM, "DATA:\n" + JSON.stringify(digest), fetchFn);
  return { ...parseNote(text), date: today, createdAt: Date.now(), model: s.model };
}
