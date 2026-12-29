import type { App } from "../app";
import { describeExperiment, EXPLAINERS, graduatedSince, habitSummary, show, sinceSnapshot, sinceStart, snapshotBefore, weekSummary, whyTarget } from "../coach/insights";
import { buildReport, benchmarks, dailySummary, fatigueCurve, slowWords, transferWeekly } from "../coach/report";
import { aiExperimentReadout } from "../coach/experiment";
import { ERROR_LABEL } from "../core/keys";
import { localDate, type RoundRecord } from "../core/types";
import { autoBackup, buildDump, readBackupFile, type BackupInfo } from "../io/backup";
import { CLOUD } from "../io/cloud";
import { parseMonkeytypeCsv, type ExternalResult } from "../io/monkeytype";
import { MAX_REVIEW_QUEUE } from "../model/learner";
import { accuracy, CALIBRATION_ROUNDS, type Accuracy, type Evaluation } from "../model/projection";
import { validateParams } from "../policy/policy";
import { lineChart } from "./chart";
import { EXCUSED, GEOMETRY_FEATURES } from "../model/geometry";
import type { Learner } from "../model/learner";
import { button, download, h, pct, section } from "./dom";
import { showKey } from "./keybinds";
import { settingsTab } from "./settings-view";
import { themeColor } from "./theme";

export const TABS = ["today", "progress", "stats", "settings", "data"] as const;
export type Tab = (typeof TABS)[number];

let current: Tab = "today";
let keysInstalled = false;

function pickFile(accept: string): Promise<string | null> {
  return new Promise((resolve) => {
    const inp = h("input", { type: "file", accept });
    inp.onchange = async () => resolve(inp.files?.[0] ? await readBackupFile(inp.files[0]) : null);
    inp.click();
  });
}

interface Ctx {
  app: App;
  rounds: RoundRecord[];
  external: ExternalResult[];
  lastBackup: BackupInfo | undefined;
  say: (t: string) => void;
  rerender: () => void;
  C: { main: string; text: string; sub: string; err: string; blue: string };
}

const day = (d: string) => new Date(d + "T12:00:00").getTime();

export async function renderStats(root: HTMLElement, app: App, tab: Tab = current): Promise<void> {
  current = tab;
  await app.flush();
  const rounds = await app.db.all<RoundRecord>("rounds");
  const external = await app.db.all<ExternalResult>("external");
  const lastBackup = await app.db.get<BackupInfo>("lastBackup");
  const msg = h("div", { class: "msg" });
  const C = { main: themeColor("main"), text: themeColor("text"), sub: themeColor("sub"), err: themeColor("error"), blue: themeColor("accent") };
  const ctx: Ctx = { app, rounds, external, lastBackup, say: (t) => (msg.textContent = t), rerender: () => void renderStats(root, app, current), C };

  const bar = h(
    "nav",
    { class: "tabs" },
    ...TABS.map((t, i) => {
      const b = h("button", { class: t === current ? "tab active" : "tab", title: `${i + 1}` }, t);
      b.onclick = () => void renderStats(root, app, t);
      return b;
    }),
  );
  const body: (Node | string)[] =
    current === "today" ? todayTab(ctx) : current === "progress" ? progressTab(ctx) : current === "stats" ? statsTab(ctx) : current === "settings" ? settingsTab(app, ctx.say, ctx.rerender) : dataTab(ctx);

  root.replaceChildren(h("div", { class: "stats-head" }, h("h1", {}, "progress"), bar, h("span", { class: "sub" }, `${showKey(app.ui.keys.stats)} to return · 1–5 switch tabs`)), msg, ...body);
  root.scrollTop = 0;

  if (!keysInstalled) {
    keysInstalled = true;
    window.addEventListener("keydown", (e) => {
      if (!document.body.classList.contains("stats-open") || e.ctrlKey || e.altKey || e.metaKey) return;
      const t = e.target as HTMLElement | null;
      if (t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
      const i = "12345".indexOf(e.key);
      if (i >= 0) void renderStats(root, app, TABS[i]);
    });
  }
}

// ---------------------------------------------------------------- today

function todayTab({ app, rounds }: Ctx): HTMLElement[] {
  const L = app.learner;
  const totalMin = rounds.reduce((a, r) => a + r.summary.durationMs, 0) / 60000;
  const overview = h(
    "div",
    { class: "kpis" },
    ...[
      ["today", `${app.roundsToday} rounds · ${(app.msToday / 60000).toFixed(1)} min`],
      ["all time", `${rounds.length} rounds · ${totalMin.toFixed(0)} min`],
      ["typical speed", `${(12000 / L.typicalIki).toFixed(0)} wpm`],
      ["first-try accuracy", `${((1 - L.global.e) * 100).toFixed(1)}%`],
      ["review queue", `${L.queueSize} words`],
    ].map(([k, v]) => h("div", { class: "kpi" }, h("div", { class: "k" }, k), h("div", { class: "v" }, v))),
  );

  const freq = app.generator.freqTable(app.policy);
  const targets = app.generator.targets(app.policy).slice(0, 12);
  const today = localDate();
  const week = snapshotBefore(app.snapshots, today, 7) ?? snapshotBefore(app.snapshots, today, 2);
  const list = (items: string[], empty: string) => (items.length ? h("ul", { class: "plain" }, ...items.map((t) => h("li", {}, t))) : h("p", { class: "sub" }, empty));
  const imp = (x: { gram: string; thenMs: number; nowMs: number }) => `${show(x.gram)}  ${Math.round(x.thenMs)} → ${Math.round(x.nowMs)} ms  (${Math.round((x.nowMs / x.thenMs - 1) * 100)}%)`;
  const cnote = app.coachNote;
  const noteBox = cnote
    ? h(
        "div",
        { class: "note" },
        h("div", { class: "card-title" }, cnote.headline),
        h("p", {}, cnote.body),
        h("p", {}, cnote.plan),
        h("p", { class: "sub" }, `tip: ${cnote.tip}`),
        h("p", { class: "sub" }, `${cnote.date} · ${cnote.model}`),
      )
    : h(
        "p",
        { class: "sub" },
        app.aiReady
          ? "No AI note yet today. One is written automatically after today's benchmarks."
          : app.aiMissing
            ? `AI coach almost set up: settings → AI still needs ${app.aiMissing}.`
            : "Optional: add an API key and model under settings to get a short daily note from an AI coach.",
      );
  const noteBtn = h("button", {}, "write a note now");
  noteBtn.onclick = async () => {
    noteBtn.textContent = "writing…";
    try {
      await app.writeCoachNote();
      noteBtn.textContent = "done";
    } catch (e) {
      noteBtn.textContent = `failed: ${(e as Error).message}`.slice(0, 80);
    }
  };
  return [
    overview,
    section(
      "coach",
      noteBox,
      ...(app.aiReady ? [h("div", { class: "buttons" }, noteBtn)] : []),
      app.coachError ? h("p", { class: "sub" }, `last AI error: ${app.coachError}`) : "",
      h("h3", {}, "working on"),
      list(targets.slice(0, 4).map((t) => whyTarget(t, freq, L.typicalIki)), "Collecting data: weak spots appear after a few rounds."),
      h("h3", {}, "up next"),
      h("p", { class: "sub mono" }, targets.slice(4, 10).map((t) => show(t.gram)).join("  ") || "—"),
      h("h3", {}, "faster since you started"),
      list(sinceStart(L, freq, 8).map(imp), "Each sequence needs ~60 clean samples before a 'then vs now' comparison is trustworthy."),
      h("h3", {}, week ? `since ${week.date}` : "this week"),
      list(week ? sinceSnapshot(L, week, freq, 8).map(imp) : [], "Needs a few days of history."),
      h("h3", {}, "no longer weak spots"),
      list(week ? graduatedSince(L, week, freq, app.policy.params).map(imp) : [], "None yet: sequences graduate when they drop well down the weakness list."),
      h("p", { class: "sub" }, `Review queue: ${L.queueSize} words (at most ${MAX_REVIEW_QUEUE}; a word joins after a second slip or when clearly slow). Changes under 15% are treated as noise and not reported.`),
    ),
  ];
}

// ---------------------------------------------------------------- progress

function progressTab({ app, rounds, external, C }: Ctx): HTMLElement[] {
  const L = app.learner;
  const today = localDate();
  const freq = app.generator.freqTable(app.policy);

  // weekly table + per-sequence trends
  const weeks: HTMLElement[] = [];
  for (let k = 0; k < 8; k++) {
    const end = k === 0 ? null : snapshotBefore(app.snapshots, today, 7 * k);
    const start = snapshotBefore(app.snapshots, today, 7 * (k + 1));
    if (k > 0 && !end) break;
    const endMs = end ? end.totals.ms : L.totals.ms;
    const startMs = start ? start.totals.ms : 0;
    const lo = start?.date ?? "";
    const hi = end?.date ?? "9999";
    const days = app.snapshots.filter((s) => s.date > lo && s.date <= hi).length;
    const avgB = (test: string) => {
      const xs = app.benches.filter((b) => b.test === test && b.date > lo && b.date <= hi).map((b) => b.wpm);
      return xs.length ? (xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(0) : "—";
    };
    weeks.push(h("tr", {}, h("td", {}, k === 0 ? "this week" : `${k} week${k > 1 ? "s" : ""} ago`), h("td", {}, `${((endMs - startMs) / 60000).toFixed(0)} min`), h("td", {}, String(days)), h("td", {}, avgB("assess-words")), h("td", {}, avgB("assess-prose"))));
    if (!start) break;
  }
  const weekTable = h("table", {}, h("tr", {}, ...["", "practice", "days", "unfamiliar words", "fresh prose"].map((x) => h("th", {}, x))), ...weeks);
  const weekNow = weekSummary(L, app.snapshots, app.benches, freq, app.policy.params, today);

  const targets = app.generator.targets(app.policy).slice(0, 12);
  const multi = (g: string) => (g.trim().length >= 2 || /[^a-z ]/.test(g)) && (L.gram(g)?.n ?? 0) >= 20;
  const candidates = [...targets.map((t) => t.gram), ...sinceStart(L, freq, 8).map((x) => x.gram)];
  const trendGrams = [...new Set([...candidates.filter(multi), ...candidates.filter((g) => (L.gram(g)?.n ?? 0) >= 20)])].slice(0, 6);
  const wanted = new Set(trendGrams);
  const pointsBy = new Map<string, { x: number; y: number }[]>(trendGrams.map((g) => [g, []]));
  for (const s of app.snapshots) for (const [g, m, , n] of s.grams) if (wanted.has(g) && n >= 5) pointsBy.get(g)!.push({ x: day(s.date), y: Math.exp(m) });
  for (const g of trendGrams) {
    const s = L.gram(g);
    if (s && s.n >= 5) pointsBy.get(g)!.push({ x: Date.now(), y: Math.exp(s.m) });
  }
  const minis = trendGrams
    .filter((g) => pointsBy.get(g)!.length >= 2)
    .map((g) => h("div", { class: "mini" }, h("div", { class: "mini-title mono" }, `${show(g)}  ${Math.round(pointsBy.get(g)!.at(-1)!.y)} ms`), lineChart([{ name: show(g), color: C.main, points: pointsBy.get(g)! }], { height: 110, width: 400 })));

  // benchmarks
  const bm = benchmarks(rounds).filter((b) => !b.aborted);
  const ofTest = (test: string, f: (r: RoundRecord) => number | undefined) =>
    rounds.filter((r) => r.purpose === test && !r.aborted && f(r) !== undefined).map((r) => ({ x: day(r.date), y: f(r)! }));
  const bmChart = lineChart([
    { name: "held-out words", color: C.main, points: bm.filter((b) => b.test === "assess-words").map((b) => ({ x: day(b.date), y: b.wpm })) },
    { name: "held-out prose", color: C.blue, points: bm.filter((b) => b.test === "assess-prose").map((b) => ({ x: day(b.date), y: b.wpm })) },
    {
      // Strictest transfer measure: speed on benchmark words never met anywhere in practice (not even inside prose).
      name: "pace on never-seen words",
      color: C.text,
      dots: true,
      points: ofTest("assess-words", (r) => ((r.metrics?.novelN ?? 0) >= 8 && r.metrics?.novelMsPerKey ? 12000 / r.metrics.novelMsPerKey : undefined)),
    },
  ]);
  const pauseChart = lineChart([{ name: "pauses >500ms / 100 words (held-out words)", color: C.err, points: bm.filter((b) => b.test === "assess-words").map((b) => ({ x: day(b.date), y: b.pauses500per100w })) }], { height: 120 });
  const small = (name: string, f: (r: RoundRecord) => number | undefined, empty: string, color = C.main) => {
    const a = ofTest("assess-words", f);
    const b = ofTest("assess-prose", f);
    return a.length + b.length
      ? lineChart(
          [
            { name: `${name} (held-out words)`, color, points: a },
            { name: `${name} (held-out prose)`, color: C.blue, points: b },
          ],
          { height: 120 },
        )
      : h("p", { class: "sub" }, empty);
  };
  const rollChart = small("rollover %", (r) => (r.metrics?.rolloverRate !== undefined ? r.metrics.rolloverRate * 100 : undefined), "Rollover (keys overlapped) on benchmarks: recorded from now on.");
  const rhythmChart = small("rhythm spread %", (r) => (r.metrics?.ikiSpread !== undefined ? r.metrics.ikiSpread * 100 : undefined), "Rhythm spread (how uneven your keystroke timing is; lower = more even): recorded from v0.8 on.", C.text);
  const lostChart = small("time on mistakes %", (r) => (r.metrics?.lostShare !== undefined ? r.metrics.lostShare * 100 : undefined), "Time spent on mistakes in benchmarks: recorded from v0.8 on.", C.err);

  const tw = transferWeekly(rounds);
  const transfer = tw.length
    ? h("p", { class: "sub" }, `Unfamiliar-word penalty (first-time words vs words you've typed before, same frequency and length; lower is better): ` + tw.slice(-6).map((w) => `${w.weekStart}: ${w.penaltyPct > 0 ? "+" : ""}${w.penaltyPct}%${w.matched ? "" : "*"}`).join(" · ") + (tw.some((w) => !w.matched) ? "  (* older, unmatched estimate)" : ""))
    : h("p", { class: "sub" }, "Unfamiliar-word penalty: needs a few days of data.");

  const daily = dailySummary(rounds);
  const practiceChart = lineChart(
    [
      { name: "practice wpm", color: C.text, points: daily.filter((d) => d.practiceWpm > 0).map((d) => ({ x: day(d.date), y: d.practiceWpm })) },
      ...(external.length ? [{ name: "monkeytype (imported)", color: C.sub, dots: true, points: external.map((e) => ({ x: e.ts, y: e.wpm })) }] : []),
    ],
    { height: 150 },
  );

  const aiExp = aiExperimentReadout(app.benches);
  const arm = app.aiArmToday;

  return [
    section(
      "benchmarks · held-out, never trained",
      bmChart,
      pauseChart,
      transfer,
      h("h3", {}, "how you type on benchmarks"),
      rhythmChart,
      lostChart,
      rollChart,
    ),
    section(
      "trends",
      weekTable,
      h("p", { class: "sub" }, weekNow ? `Targeting experiment since ${weekNow.since}: ${describeExperiment(weekNow.experiment)}` : "Targeting experiment: needs a week of history."),
      h("h3", {}, "your focus and most-improved sequences (time per keystroke)"),
      minis.length ? h("div", { class: "minis" }, ...minis) : h("p", { class: "sub" }, "Charts appear after a couple of days of practice (one point per day)."),
    ),
    section("practice speed", practiceChart, h("p", { class: "sub" }, `${rounds.filter((r) => r.purpose === "practice").length} practice rounds. Practice speed depends on what was served, so it is not a progress measure.`)),
    section(
      "experiment · AI weeks vs non-AI weeks",
      h("p", { class: "sub" }, arm ? `This week is ${arm === "on" ? "an AI week (AI passages in some prose/code rounds)" : "a non-AI week (corpus text only)"}. Weeks are assigned by a fixed coin flip; the outcome is how much your benchmarks rise within each week.` : "Not running (needs an AI key, practice passages enabled, and the experiment setting on)."),
      h("p", { class: "sub" }, aiExp.verdict),
    ),
    section(
      "experiment · drills",
      h("p", { class: "sub" }, `About 1 in 4 words that review isn't fixing are deliberately never drilled, so the two groups can be compared in ordinary rounds afterwards. How often drills come up follows this result: currently ${Math.round(app.generator.drillShare * 100)}% of practice rounds.`),
      h("p", { class: "sub" }, app.drillStatus().verdict),
    ),
    section(
      "how it works",
      h("p", { class: "sub" }, "[E] established · [T] typing research · [X] extrapolated from other skills · [H] hypothesis this app measures"),
      ...EXPLAINERS.map((e) => h("details", {}, h("summary", {}, `${e.title} `, h("span", { class: "card-tag" }, e.tag)), h("p", { class: "sub" }, e.body))),
    ),
  ];
}

// ---------------------------------------------------------------- stats

function statsTab({ app, rounds, C }: Ctx): HTMLElement[] {
  const L = app.learner;
  const targets = app.generator.targets(app.policy).slice(0, 12);
  const tTable = h(
    "table",
    {},
    h("tr", {}, ...["sequence", "your ms", "expected", "first-try err", "rollover", "samples"].map((x) => h("th", {}, x))),
    ...targets.map((t) => {
      const s = L.gram(t.gram);
      return h("tr", {}, h("td", { class: "mono" }, show(t.gram)), h("td", {}, t.expMs.toFixed(0)), h("td", {}, t.baselineMs.toFixed(0)), h("td", {}, pct(t.errRate, 1)), h("td", {}, s && s.on >= 10 ? pct(s.o) : "—"), h("td", {}, String(t.n)));
    }),
  );
  const sw = slowWords(L, 12);

  // mistakes
  const hs = habitSummary(L.habits);
  const mistakes = hs && hs.errors >= 30
    ? [
        h("p", { class: "sub" }, `${pct(hs.lostShare)} of your active typing time goes to mistakes: the wrong keys, the backspaces, and getting going again. ${hs.errors.toLocaleString()} first-try errors so far.`),
        h("table", {}, h("tr", {}, h("th", {}, "kind of slip"), h("th", {}, "share")), ...hs.kinds.map((k) => h("tr", {}, h("td", {}, ERROR_LABEL[k.kind]), h("td", {}, pct(k.share))))),
        h("p", { class: "sub" }, "Letters typed too early are charged to the pair involved (e.g. ‘st’ when the s was dropped), so that pair can become a focus and get practised in many words."),
      ]
    : [h("p", { class: "sub" }, "Needs a few rounds of data.")];

  // capitals and Shift
  const capIki = (() => {
    const caps = [...L.chars].filter(([c, s]) => /[A-Z]/.test(c) && s.n >= 3);
    const n = caps.reduce((a, [, s]) => a + s.n, 0);
    return n >= 20 ? Math.exp(caps.reduce((a, [, s]) => a + s.n * s.m, 0) / n) : null;
  })();
  const shiftLines: string[] = [];
  if (capIki) shiftLines.push(`Capital letters take ${Math.round(capIki)} ms vs ${Math.round(L.typicalIki)} ms for a typical keystroke (${(capIki / L.typicalIki).toFixed(1)}×).`);
  if (hs?.sameHandShift !== null && hs?.sameHandShift !== undefined) {
    shiftLines.push(`${pct(hs.sameHandShift)} of capitals and symbols use the Shift on the same hand as the key (${hs.shiftN} measured). Touch-typing courses teach the opposite hand's Shift, so one hand holds Shift while the other strikes.`);
  } else shiftLines.push("Which Shift you use is recorded from v0.8 on; results appear after ~20 capitals.");
  if (hs?.leftShift !== null && hs?.leftShift !== undefined) shiftLines.push(`Left Shift ${pct(hs.leftShift)} · right Shift ${pct(1 - hs.leftShift)}${hs.shiftLeadMs ? ` · Shift goes down ${Math.round(hs.shiftLeadMs)} ms before the key` : ""}.`);

  // fatigue
  const fat = fatigueCurve(rounds);
  const fatigue = fat.buckets.length > 1
    ? [
        h("table", {}, h("tr", {}, ...["minutes into session", "speed vs first 10 min", "sessions", "rounds"].map((x) => h("th", {}, x))), ...fat.buckets.map((b) => h("tr", {}, h("td", {}, b.label), h("td", {}, `${b.rel > 0 ? "+" : ""}${(b.rel * 100).toFixed(1)}%`), h("td", {}, String(b.sessions)), h("td", {}, String(b.rounds))))),
        h("p", { class: "sub" }, `Word rounds only, ${fat.sessions} sessions (a break over 15 minutes starts a new one). Descriptive: if speed keeps dropping late in long sessions, a short break or stopping for the day costs nothing.`),
      ]
    : [h("p", { class: "sub" }, "Needs a few sessions with at least 10 minutes of word rounds.")];

  // AI-written vs corpus rounds (descriptive only)
  const practice = rounds.filter((r) => r.purpose === "practice");
  const group = (pred: (r: RoundRecord) => boolean) => {
    const rs = practice.filter((r) => !r.aborted && (r.kind === "prose" || r.kind === "code") && pred(r));
    const avg = (f: (r: RoundRecord) => number) => (rs.length ? rs.reduce((a, r) => a + f(r), 0) / rs.length : NaN);
    return { n: rs.length, wpm: avg((r) => r.summary.wpm), acc: avg((r) => r.summary.acc), pauses: avg((r) => (100 * (r.metrics?.pauses500 ?? 0)) / Math.max(1, r.summary.wordsTyped)) };
  };
  const fmtG = (g: ReturnType<typeof group>) => (g.n ? `${g.n} rounds · ${g.wpm.toFixed(0)} wpm · ${(g.acc * 100).toFixed(1)}% · ${g.pauses.toFixed(1)} pauses/100w` : "none yet");
  const sourceTable = h(
    "table",
    {},
    h("tr", {}, h("th", {}, "AI-written prose/code"), h("td", {}, fmtG(group((r) => r.sources[0] === "ai")))),
    h("tr", {}, h("th", {}, "your own texts"), h("td", {}, fmtG(group((r) => r.sources[0] === "custom")))),
    h("tr", {}, h("th", {}, "corpus prose/code"), h("td", {}, fmtG(group((r) => r.sources[0] !== "ai" && r.sources[0] !== "custom")))),
  );

  return [
    section("current focus", tTable, h("h3", {}, "slowest familiar words"), h("p", { class: "sub mono" }, sw.length ? sw.map((w) => w.word).join("  ") : "—")),
    projectionSection(app, C),
    section("finger movement", ...movement(L)),
    section("mistakes", ...mistakes),
    section("capitals and Shift", h("ul", { class: "plain" }, ...shiftLines.map((t) => h("li", {}, t)))),
    section("long sessions", ...fatigue),
    section(
      "rounds by text source",
      sourceTable,
      h("p", { class: "sub" }, "Descriptive only: the texts differ in difficulty, so in-round speed cannot show which kind trains you better. That question is answered by benchmarks over weeks."),
      h("p", { class: "sub" }, `Rollover: ${L.global.on >= 200 ? `${pct(L.global.o)} of keys` : "measuring…"}${L.global.dn >= 200 ? ` · median key hold ${Math.round(L.global.dwell)} ms` : ""}.`),
    ),
  ];
}

// ---------------------------------------------------------------- projection

const KIND_LABEL: Record<string, string> = { words: "word rounds", prose: "prose", code: "code" };

/** How well the projected speed matched, how it compares with a naive guess, and what it has learned. */
function projectionSection(app: App, C: Ctx["C"]): HTMLElement {
  const all = app.projector.evaluations.filter((e) => e.n >= CALIBRATION_ROUNDS);
  if (all.length < 10) {
    return section("projected vs actual speed", h("p", { class: "sub" }, `Each round gets a projected speed before it counts. Accuracy appears after ${CALIBRATION_ROUNDS + 10} completed rounds (${app.projector.rounds} so far).`));
  }
  const recent = all.slice(-150);
  const a = accuracy(recent)!;
  const signed = (x: number) => `${x > 0 ? "+" : ""}${(x * 100).toFixed(1)}%`;
  const kinds = (["words", "prose", "code"] as const)
    .map((k) => [k, accuracy(recent.filter((e) => e.kind === k))] as const)
    .filter((x): x is readonly [(typeof x)[0], Accuracy] => x[1] !== null && x[1].n >= 5);
  const table = h(
    "table",
    {},
    h("tr", {}, ...["", "rounds", "off by (avg)", "naive guess", "raw wpm off by", "inside range"].map((x) => h("th", {}, x))),
    ...[["all", a] as const, ...kinds].map(([k, x]) =>
      h("tr", {}, h("td", {}, KIND_LABEL[k] ?? k), h("td", {}, String(x.n)), h("td", {}, pct(x.mape, 1)), h("td", {}, x.baseline !== null ? pct(x.baseline, 1) : "—"), h("td", {}, pct(x.mapeRaw, 1)), h("td", {}, pct(x.within))),
    ),
  );
  // Rolling error over time: does the projection get better as it learns?
  const roll = (f: (e: Evaluation) => number | null) => {
    const pts: { x: number; y: number }[] = [];
    const win: number[] = [];
    for (const e of all) {
      const v = f(e);
      if (v === null) continue;
      win.push(v);
      if (win.length > 25) win.shift();
      if (win.length >= 10) pts.push({ x: e.ts, y: (100 * win.reduce((s, x) => s + x, 0)) / win.length });
    }
    return pts;
  };
  const chart = lineChart(
    [
      { name: "projection off by (%, last 25 rounds)", color: C.main, points: roll((e) => Math.abs(e.a / e.p - 1)) },
      { name: "naive guess off by (%, last 25 rounds)", color: C.sub, points: roll((e) => (e.bl > 0 ? Math.abs(e.a / e.bl - 1) : null)) },
      { name: "raw wpm projection off by (%, last 25 rounds)", color: C.blue, points: roll((e) => Math.abs(e.ar / e.pr - 1)) },
    ],
    { height: 140 },
  );
  const fx = app.projector.effects();
  return section(
    "projected vs actual speed",
    h(
      "p",
      { class: "sub" },
      `Over your last ${a.n} rounds the projection was off by ${pct(a.mape, 1)} on average (median ${pct(a.median, 1)}); ${pct(a.within)} of rounds landed inside the 80% range. ` +
        (a.baseline !== null ? `Guessing "your recent average for this kind of round" would have been off by ${pct(a.baseline, 1)}. ` : "") +
        `On average you typed ${signed(a.bias)} vs projected.`,
    ),
    table,
    chart,
    h("h3", {}, "what moves your speed (beyond the text itself)"),
    fx.length
      ? h("ul", { class: "plain" }, ...fx.slice(0, 6).map((e) => h("li", {}, `${signed(e.pct)}  ${e.label}`)))
      : h("p", { class: "sub" }, `Nothing clear yet (needs ~40 rounds, and differences of at least 2%; ${app.projector.rounds} rounds so far).`),
    h(
      "p",
      { class: "sub" },
      "How it works: the text's expected time comes from your own timing for every letter sequence in it (and for familiar words), plus your usual number and cost of mistakes. " +
        "A small model learns what that misses (warm-up, time in the session, rest, time of day, unfamiliar words, form), weighting recent rounds most so it follows your progress. " +
        "Net speed is harder to project than raw speed because a few random typos cost whole words and correction time. These are associations, not causes.",
    ),
  );
}

// ---------------------------------------------------------------- data

function dataTab({ app, lastBackup, say, rerender }: Ctx): HTMLElement[] {
  const run = (label: string, fn: () => Promise<void>) => button(label, () => fn().catch((e) => say(String(e))));
  const dataBtns = h(
    "div",
    { class: "buttons" },
    run("copy coach report", async () => {
      say("building report…");
      const text = await buildReport(app);
      await navigator.clipboard.writeText(text).catch(() => download("coach-report.txt", text, "text/plain"));
      say(`coach report copied (${(text.length / 1000).toFixed(0)}k chars). Paste into any LLM; paste its JSON back into the training policy below.`);
    }),
    run("export all data", async () => download(`typing-trainer-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(await buildDump(app.db)))),
    ...(CLOUD
      ? []
      : [
          run("back up now", async () => {
            const info = await autoBackup(app.db, true).catch((e) => {
              throw new Error(`automatic backup unavailable (${(e as Error).message}); use export instead`);
            });
            if (info) say(`backed up ${(info.bytes / 1024).toFixed(0)} KB → ${info.file}`);
          }),
        ]),
    run("restore backup", async () => {
      const text = await pickFile(".json,.gz");
      if (!text) return;
      const dump = JSON.parse(text);
      if (dump.format !== "typing-trainer-backup") throw new Error("not a typing-trainer backup");
      if (!confirm(`Replace ALL current data with this backup (${dump.rounds.length} rounds)?`)) return;
      await app.flush(); // no pending write may land after the restore
      await app.db.restore(dump);
      // Online, the restored history gets a fresh sync code so all of it is uploaded.
      if (CLOUD) await app.db.set("cloud", { enabled: app.cloud.state.enabled, noticed: true });
      location.reload();
    }),
    run("import monkeytype csv", async () => {
      const text = await pickFile(".csv");
      if (!text) return;
      const results = parseMonkeytypeCsv(text);
      const n = await app.importExternal(results);
      say(`imported ${n} new Monkeytype results (${results.length - n} already present)`);
    }),
    run("rebuild model from raw log", async () => {
      await app.rebuildModel(say);
      say("model rebuilt");
    }),
  );

  const pol = app.policy;
  const editor = h("textarea", { spellcheck: "false", rows: "14" }) as HTMLTextAreaElement;
  editor.value = JSON.stringify(pol.params, null, 2);
  const note = h("input", { placeholder: "note (why this change?)" }) as HTMLInputElement;
  const saveBtn = button("save as new version & activate", async () => {
    try {
      const raw = editor.value.replace(/```(json)?/g, "").trim();
      const parsed = JSON.parse(raw);
      const params = parsed.params ?? parsed;
      const author = parsed.params ? "ai" : "user";
      const { notes } = validateParams(params);
      const p = await app.createPolicy(params, author, note.value || parsed.note || "edited");
      rerender();
      say(`activated ${p.id}${notes.length ? " (adjusted: " + notes.join("; ") + ")" : ""}`);
    } catch (e) {
      say(`invalid JSON: ${(e as Error).message}`);
    }
  });
  const history = h(
    "ul",
    { class: "policies" },
    ...[...app.policies].reverse().map((p) => {
      const li = h("li", {}, h("span", { class: "mono" }, p.id), ` ${p.author} · ${p.note} `);
      if (p.id === pol.id) li.append(h("span", { class: "tag" }, "active"));
      else li.append(button("activate", async () => (await app.activatePolicy(p), rerender()), "small"));
      return li;
    }),
  );

  return [
    ...(CLOUD ? [cloudSection(app, say, rerender)] : []),
    section(
      "backups and data",
      CLOUD ? h("p", { class: "sub" }, "Export gives you a file with everything, e.g. to keep your own copy or to move to the desktop version.") : h("p", { class: "sub" }, lastBackup ? `Automatic daily backup: last ${lastBackup.date} (${(lastBackup.bytes / 1024).toFixed(0)} KB) → ${lastBackup.file}. Keeps 7 daily + 12 monthly.` : "Automatic daily backup: none yet (runs when the app starts; needs the local server from npm start / npm run dev)."),
      dataBtns,
    ),
    section(
      "training policy",
      h("p", { class: "sub" }, `active: ${pol.id} (${pol.author}): ${pol.note}. Content settings (round mix, vocabulary, your texts) are applied on top of it.`),
      history,
      editor,
      h("div", { class: "row" }, note, saveBtn),
    ),
  ];
}

/** What different finger movements cost this typist, as fitted from their data. */
function movement(L: Learner): HTMLElement[] {
  const m = L.geometryModel();
  if (!m) return [h("p", { class: "sub" }, "Needs a few more rounds: the fit uses letter pairs typed at least 30 times.")];
  const rows = GEOMETRY_FEATURES.map((name, i) => [name, Math.exp(m.beta[i + 1]), EXCUSED[i]] as const)
    .filter(([, x]) => Math.abs(x - 1) >= 0.05)
    .sort((a, b) => b[1] - a[1]);
  return [
    h("p", { class: "sub" }, `Some movements are slower for every typist, like the same finger twice; those are allowed for, so such pairs are only flagged if they are slow even for that. Reaches, row jumps, the pinky and capitals are skills: pairs that are slow because of them are flagged. Fitted from ${m.pairs} of your letter pairs; the movement explains ${Math.round(m.r2 * 100)}% of the differences between them.`),
    h("table", {}, h("tr", {}, h("th", {}, "movement"), h("th", {}, "costs you"), h("th", {}, "")), ...rows.map(([name, x, excused]) => h("tr", {}, h("td", {}, name), h("td", {}, `${x >= 1 ? "+" : ""}${Math.round((x - 1) * 100)}%`), h("td", { class: "sub" }, excused ? "slower for everyone: allowed for" : "a skill: pairs slow because of it are flagged")))),
    h("p", { class: "sub" }, `Base: ${Math.round(Math.exp(m.beta[0]))} ms for an easy alternating-hand pair. Updates as you practise.`),
  ];
}
/** Online saving (hosted version): status, sync code, restore on another device, delete. */
function cloudSection(app: App, say: (t: string) => void, rerender: () => void): HTMLElement {
  const c = app.cloud;
  const st = c.state;
  const run = (label: string, fn: () => Promise<void>, cls = "") => button(label, () => fn().catch((e) => say(String((e as Error).message ?? e))), cls);
  const when = st.lastSyncAt ? new Date(st.lastSyncAt).toLocaleString() : "not yet";
  const status = !st.enabled
    ? "Online saving is off. Your progress is only in this browser, which can lose it (clearing site data, private windows)."
    : `Saved online: ${st.stored} rounds · last saved ${when}${st.error ? ` · last attempt failed: ${st.error}` : ""}.`;
  const codeBox = h("input", { readonly: "", value: st.id ? c.code : "", class: "mono", placeholder: "created with the first save" }) as HTMLInputElement;
  codeBox.type = "password";
  const restoreBox = h("input", { placeholder: "paste a sync code", spellcheck: "false", autocomplete: "off", class: "mono" }) as HTMLInputElement;
  return section(
    "saved online",
    h("p", { class: "sub" }, status),
    h(
      "p",
      { class: "sub" },
      "There is no account. This browser has a sync code; anyone with it can load your progress, so keep it private. What is stored: your practice and benchmark rounds (the words and your keystroke timings) and your settings. " +
        "Not stored: your AI key and rounds typed from your own pasted texts. The stored data may be used, without any identity attached, to improve the trainer.",
    ),
    h(
      "div",
      { class: "row" },
      run(st.enabled ? "turn online saving off" : "turn online saving on", async () => {
        await c.setEnabled(!st.enabled);
        rerender();
      }),
      run("save now", async () => {
        say("saving…");
        await c.sync();
        say(c.state.error ? `failed: ${c.state.error}` : `saved (${c.state.stored} rounds online)`);
        rerender();
      }),
    ),
    h("h3", {}, "use on another device"),
    h(
      "div",
      { class: "row" },
      codeBox,
      run("show", async () => {
        codeBox.type = codeBox.type === "password" ? "text" : "password";
      }),
      run("copy sync code", async () => {
        if (!c.code) throw new Error("no sync code yet: type a round first");
        await navigator.clipboard.writeText(c.code);
        say("sync code copied. On the other device: progress → data → paste it under 'load progress'.");
      }),
    ),
    h(
      "div",
      { class: "row" },
      restoreBox,
      run("load progress", async () => {
        if (!confirm("Replace everything in this browser with the progress saved under that code?")) return;
        await app.flush();
        const n = await c.restore(restoreBox.value, say);
        say(`loaded ${n} rounds, restarting…`);
        location.reload();
      }),
    ),
    h("p", { class: "sub" }, "Use one device at a time: load your progress on the new device before typing there."),
    h(
      "div",
      { class: "row" },
      run(
        "delete my online data",
        async () => {
          if (!confirm("Delete everything stored online for this browser? Your progress stays in this browser, and online saving is switched off.")) return;
          await c.deleteOnline();
          say("online data deleted");
          rerender();
        },
        "small",
      ),
    ),
  );
}