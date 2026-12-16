import { describe, expect, it } from "vitest";
import { callLlm, listModels, parseNote, testConnection, writeCoachNote, DEFAULT_AI } from "../src/coach/ai";
import { benchmarkCard, caption, CardScheduler, EXPLAINERS, focusMask, initialCardState, milestoneCard, shortenNote, sinceSnapshot, sinceStart, type BenchPoint } from "../src/coach/insights";
import { analyze } from "../src/core/analysis";
import type { KeyEvent, RoundRecord } from "../src/core/types";
import { BASELINE_N, Learner } from "../src/model/learner";
import { DEFAULT_PARAMS } from "../src/policy/policy";

/** One round of "the" typed with a given h->e interval. */
function theRound(heMs: number): KeyEvent[] {
  return [[0, "t"], [100, "h"], [100 + heMs, "e"]];
}

describe("progress detection", () => {
  it("reports a real improvement since the frozen baseline, not noise", () => {
    const l = new Learner();
    for (let i = 0; i < BASELINE_N; i++) l.update(analyze(["the"], theRound(200)), i);
    for (let i = 0; i < 60; i++) l.update(analyze(["the"], theRound(120)), 100 + i);
    const freq = new Map([["he", 0.1], ["th", 0.1]]);
    const imp = sinceStart(l, freq);
    expect(imp.map((x) => x.gram)).toContain("he");
    const he = imp.find((x) => x.gram === "he")!;
    expect(he.thenMs).toBeCloseTo(200, 0);
    expect(he.nowMs).toBeLessThan(130);
    // "th" stayed at 100ms: must not be reported
    expect(imp.some((x) => x.gram === "th")).toBe(false);
  });

  it("compares against a daily snapshot", () => {
    const l = new Learner();
    for (let i = 0; i < 30; i++) l.update(analyze(["the"], theRound(200)), i);
    const snap = l.snapshot("2026-01-01");
    for (let i = 0; i < 40; i++) l.update(analyze(["the"], theRound(110)), 100 + i);
    const imp = sinceSnapshot(l, snap, new Map([["he", 0.1]]));
    expect(imp[0].gram).toBe("he");
    expect(imp[0].pct).toBeLessThan(-0.3);
  });
});

describe("cards", () => {
  const bench = (date: string, wpm: number): BenchPoint => ({ date, test: "assess-words", wpm, acc: 0.97, pausesPer100: 3 });

  it("frames benchmark results against the user's own spread", () => {
    const hist = ["01", "02", "03", "04", "05", "06"].map((d, i) => bench(`2026-01-${d}`, 95 + (i % 2)));
    expect(benchmarkCard(bench("2026-01-07", 96), hist).body).toMatch(/normal/);
    expect(benchmarkCard(bench("2026-01-07", 110), hist).body).toMatch(/best/);
    expect(benchmarkCard(bench("2026-01-02", 90), [bench("2026-01-01", 91)]).body).toMatch(/Baseline 2\/4/);
  });

  it("detects milestones exactly once", () => {
    const a = { rounds: 10, words: 990, keys: 0, ms: 0 };
    const b = { ...a, words: 1010 };
    expect(milestoneCard(a, b)?.title).toMatch(/1,000 words/);
    expect(milestoneCard(b, { ...b, words: 1100 })).toBeNull();
  });

  it("is intermittent (by typing time) and shows each explainer once", () => {
    const sched = new CardScheduler(initialCardState(), 3);
    const l = new Learner();
    const rec = { purpose: "practice", kind: "words", sources: ["natural"], date: "2026-01-01", aborted: false, summary: { durationMs: 60_000 } } as unknown as RoundRecord;
    const ctx = { learner: l, before: { ...l.totals }, record: rec, events: { graduated: [], queued: [], recovered: [] }, snapshots: [], benches: [], freq: new Map(), params: DEFAULT_PARAMS, targets: [] };
    const shown = Array.from({ length: 9 }, () => sched.next(ctx));
    expect(shown.filter(Boolean)).toHaveLength(3);
    expect(shown[0]).toBeNull();
    const kinds = new Set(shown.filter(Boolean).map((c) => c!.title));
    expect(kinds.size).toBe(3);
    expect(EXPLAINERS.every((e) => e.body.length < 260)).toBe(true);
    // short rounds: three 20-second rounds are not enough for a 3-minute spacing
    const quick = new CardScheduler(initialCardState(), 3);
    const short = { ...ctx, record: { ...rec, summary: { durationMs: 20_000 } } as unknown as RoundRecord };
    expect(Array.from({ length: 8 }, () => quick.next(short)).filter(Boolean)).toHaveLength(0);
    // once every explainer has been seen, explainer cards stop
    const done = new CardScheduler({ ...initialCardState(), seenExplainers: EXPLAINERS.map((e) => e.id) }, 1);
    expect(done.build("explainer", ctx)).toBeNull();
  });

  it("captions and focus masks", () => {
    const long = "You have typed 9,880 words over 3 days. Your current focus is capital S (341ms, 3.1× baseline), the digraph 'ti' (23% errors). Benchmarks show 73-81 WPM on fresh prose across three days.";
    expect(shortenNote(long)).toBe("You have typed 9,880 words over 3 days. Your current focus is capital S (341ms, 3.1× baseline), the digraph 'ti' (23% errors). Full note: progress → today.");
    expect(shortenNote("Short.")).toBe("Short.");
    expect(caption({ kind: "words", purpose: "practice", words: ["a", "b"], sources: ["review", "explore"], targets: ["th", " q"], policyId: "x" })).toBe("words  ·  focus ‘th’  ‘␣q’  ·  1 review  ·  1 new");
    expect(caption({ kind: "words", purpose: "assess-words", words: [], sources: [], targets: [], policyId: "A1" })).toBe("");
    expect(focusMask("quoth", ["th", " q"])).toEqual([true, false, false, true, true]);
    expect(focusMask("bath", ["h "])).toEqual([false, false, false, true]);
  });
});

describe("AI coach", () => {
  it("parses and bounds the note", () => {
    const n = parseNote('Sure!\n```json\n{"headline":"Working on th","body":"' + "x".repeat(500) + '","plan":"p","tip":"t"}\n```');
    expect(n.headline).toBe("Working on th");
    expect(n.body.length).toBeLessThanOrEqual(320);
    expect(() => parseNote('{"headline":""}')).toThrow();
  });

  it("calls an OpenAI-compatible endpoint", async () => {
    let seen: { url: string; body: Record<string, unknown>; auth: string } | null = null;
    const fake = (async (url: string, init: RequestInit) => {
      seen = { url, body: JSON.parse(init.body as string), auth: (init.headers as Record<string, string>).authorization };
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"headline":"h","body":"b","plan":"p","tip":"t"}' } }] }));
    }) as unknown as typeof fetch;
    const s = { ...DEFAULT_AI, apiKey: "k", model: "m" };
    const note = await writeCoachNote(s, { a: 1 }, "2026-01-01", fake);
    expect(note).toMatchObject({ headline: "h", date: "2026-01-01", model: "m" });
    expect(seen!.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(seen!.auth).toBe("Bearer k");
    await expect(callLlm({ ...DEFAULT_AI }, "s", "u", fake)).rejects.toThrow(/not configured/);
  });

  it("lists models and tests the connection", async () => {
    const urls: string[] = [];
    const fake = (async (url: string) => {
      urls.push(url);
      if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [{ id: "b/model" }, { id: "a/model" }] }));
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
    }) as unknown as typeof fetch;
    const s = { ...DEFAULT_AI, apiKey: "k", model: "a/model" };
    expect(await listModels(s, fake)).toEqual(["a/model", "b/model"]);
    expect(await testConnection(s, fake)).toBe("ok");
    expect(urls).toEqual(["https://openrouter.ai/api/v1/models", "https://openrouter.ai/api/v1/chat/completions"]);
  });
});
