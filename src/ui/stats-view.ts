import type { App } from "../app";
import { describeExperiment, EXPLAINERS, graduatedSince, show, sinceSnapshot, sinceStart, snapshotBefore, weekSummary, whyTarget } from "../coach/insights";
import { buildReport, benchmarks, dailySummary, slowWords, transferWeekly } from "../coach/report";
import { localDate, type RoundRecord } from "../core/types";
import { autoBackup, buildDump, readBackupFile, type BackupInfo } from "../io/backup";
import { MAX_CALLS_PER_DAY } from "../coach/ai";
import { aiExperimentReadout } from "../coach/experiment";
import { REGISTERS } from "../gen/ai-text";
import { parseMonkeytypeCsv, type ExternalResult } from "../io/monkeytype";
import { validateParams } from "../policy/policy";
import { lineChart } from "./chart";

const C = { main: "#e2b714", text: "#d1d0c5", sub: "#646669", err: "#ca4754", blue: "#7fb4ca" };

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...kids: (Node | string)[]) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  e.append(...kids);
  return e;
}

function section(title: string, ...kids: (Node | string)[]) {
  return h("section", {}, h("h2", {}, title), ...kids);
}

function download(name: string, text: string, type = "application/json") {
  const a = h("a", { href: URL.createObjectURL(new Blob([text], { type })), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function pickFile(accept: string): Promise<string | null> {
  return new Promise((resolve) => {
    const inp = h("input", { type: "file", accept });
    inp.onchange = async () => resolve(inp.files?.[0] ? await readBackupFile(inp.files[0]) : null);
    inp.click();
  });
}

export async function renderStats(root: HTMLElement, app: App): Promise<void> {
  await app.flush();
  const rounds = await app.db.all<RoundRecord>("rounds");
  const external = await app.db.all<ExternalResult>("external");
  const lastBackup = await app.db.get<BackupInfo>("lastBackup");
  const day = (d: string) => new Date(d + "T12:00:00").getTime();
  const msg = h("div", { class: "msg" });
  const say = (t: string) => (msg.textContent = t);

  // --- overview
  const practice = rounds.filter((r) => r.purpose === "practice");
  const totalMin = rounds.reduce((a, r) => a + r.summary.durationMs, 0) / 60000;
  const overview = h(
    "div",
    { class: "kpis" },
    ...[
      ["today", `${app.roundsToday} rounds · ${(app.msToday / 60000).toFixed(1)} min`],
      ["all time", `${rounds.length} rounds · ${totalMin.toFixed(0)} min`],
      ["typical speed", `${(12000 / app.learner.typicalIki).toFixed(0)} wpm`],
      ["first-try accuracy", `${((1 - app.learner.global.e) * 100).toFixed(1)}%`],
      ["rollover", app.learner.global.on >= 200 ? `${Math.round(app.learner.global.o * 100)}% of keys` : "measuring…"],
    ].map(([k, v]) => h("div", { class: "kpi" }, h("div", { class: "k" }, k), h("div", { class: "v" }, v))),
  );

  // --- benchmarks
  const bm = benchmarks(rounds).filter((b) => !b.aborted);
  const bmChart = lineChart([
    { name: "held-out words", color: C.main, points: bm.filter((b) => b.test === "assess-words").map((b) => ({ x: day(b.date), y: b.wpm })) },
    { name: "held-out prose", color: C.blue, points: bm.filter((b) => b.test === "assess-prose").map((b) => ({ x: day(b.date), y: b.wpm })) },
    {
      // Strictest transfer measure: speed on benchmark words never met anywhere in practice (not even inside prose).
      name: "pace on never-seen words",
      color: C.text,
      dots: true,
      points: rounds
        .filter((r) => r.purpose === "assess-words" && !r.aborted && (r.metrics?.novelN ?? 0) >= 8 && r.metrics?.novelMsPerKey)
        .map((r) => ({ x: day(r.date), y: 12000 / r.metrics.novelMsPerKey })),
    },
  ]);
  const pauseChart = lineChart(
    [
      { name: "pauses >500ms / 100 words (held-out words)", color: C.err, points: bm.filter((b) => b.test === "assess-words").map((b) => ({ x: day(b.date), y: b.pauses500per100w })) },
    ],
    { height: 120 },
  );
  const rollPts = (test: string) =>
    rounds
      .filter((r) => r.purpose === test && !r.aborted && r.metrics?.rolloverRate !== undefined)
      .map((r) => ({ x: day(r.date), y: r.metrics.rolloverRate * 100 }));
  const rollChart =
    rollPts("assess-words").length + rollPts("assess-prose").length > 0
      ? lineChart(
          [
            { name: "rollover % (held-out words)", color: C.main, points: rollPts("assess-words") },
            { name: "rollover % (held-out prose)", color: C.blue, points: rollPts("assess-prose") },
          ],
          { height: 120 },
        )
      : h("p", { class: "sub" }, "Rollover (keys overlapped) on benchmarks: recorded from now on.");

  // --- AI-written vs corpus rounds (descriptive only)
  const group = (pred: (r: RoundRecord) => boolean) => {
    const rs = practice.filter((r) => !r.aborted && (r.kind === "prose" || r.kind === "code") && pred(r));
    const avg = (f: (r: RoundRecord) => number) => (rs.length ? rs.reduce((a, r) => a + f(r), 0) / rs.length : NaN);
    return {
      n: rs.length,
      wpm: avg((r) => r.summary.wpm),
      acc: avg((r) => r.summary.acc),
      pauses: avg((r) => (100 * (r.metrics?.pauses500 ?? 0)) / Math.max(1, r.summary.wordsTyped)),
    };
  };
  const aiG = group((r) => r.sources[0] === "ai");
  const corpusG = group((r) => r.sources[0] !== "ai");
  const fmtG = (g: ReturnType<typeof group>) => (g.n ? `${g.n} rounds · ${g.wpm.toFixed(0)} wpm · ${(g.acc * 100).toFixed(1)}% · ${g.pauses.toFixed(1)} pauses/100w` : "none yet");
  const aiExp = aiExperimentReadout(app.benches);
  const arm = app.aiArmToday;
  const aiReadout = h(
    "div",
    {},
    h("table", {}, h("tr", {}, h("th", {}, "AI-written prose/code"), h("td", {}, fmtG(aiG))), h("tr", {}, h("th", {}, "corpus prose/code"), h("td", {}, fmtG(corpusG)))),
    h("p", { class: "sub" }, "Descriptive only: the texts differ in difficulty, so in-round speed cannot show which kind trains you better. That question is answered by benchmarks over weeks, not by this table."),
    h("h3", {}, "experiment · AI weeks vs non-AI weeks"),
    h(
      "p",
      { class: "sub" },
      arm
        ? `This week is ${arm === "on" ? "an AI week (AI passages in some prose/code rounds)" : "a non-AI week (corpus text only)"}. Weeks are assigned by a fixed coin flip; the outcome is how much your benchmarks rise within each week.`
        : "Not running (needs an AI key, practice passages enabled, and the experiment setting on).",
    ),
    h("p", { class: "sub" }, aiExp.verdict),
  );

  // --- practice volume & speed
  const daily = dailySummary(rounds);
  const practiceChart = lineChart(
    [
      { name: "practice wpm", color: C.text, points: daily.filter((d) => d.practiceWpm > 0).map((d) => ({ x: day(d.date), y: d.practiceWpm })) },
      ...(external.length
        ? [{ name: "monkeytype (imported)", color: C.sub, dots: true, points: external.map((e) => ({ x: e.ts, y: e.wpm })) }]
        : []),
    ],
    { height: 150 },
  );

  // --- transfer
  const tw = transferWeekly(rounds);
  const transfer = tw.length
    ? h("p", { class: "sub" }, `Unfamiliar-word penalty (first-time words vs words you've typed before, same frequency and length; lower is better): ` + tw.slice(-6).map((w) => `${w.weekStart}: ${w.penaltyPct > 0 ? "+" : ""}${w.penaltyPct}%${w.matched ? "" : "*"}`).join(" · ") + (tw.some((w) => !w.matched) ? "  (* older, unmatched estimate)" : ""))
    : h("p", { class: "sub" }, "Unfamiliar-word penalty: needs a few days of data.");

  // --- focus
  const targets = app.generator.targets(app.policy).slice(0, 12);
  const tTable = h(
    "table",
    {},
    h("tr", {}, ...["sequence", "your ms", "baseline", "first-try err", "rollover", "samples"].map((x) => h("th", {}, x))),
    ...targets.map((t) =>
      h(
        "tr",
        {},
        h("td", { class: "mono" }, t.gram.replace(/ /g, "␣")),
        h("td", {}, t.expMs.toFixed(0)),
        h("td", {}, t.baselineMs.toFixed(0)),
        h("td", {}, (t.errRate * 100).toFixed(1) + "%"),
        h("td", {}, (() => {
          const s = app.learner.gram(t.gram);
          return s && s.on >= 10 ? `${Math.round(s.o * 100)}%` : "—";
        })()),
        h("td", {}, String(t.n)),
      ),
    ),
  );
  const sw = slowWords(app.learner, 12);
  const words = h("p", { class: "sub mono" }, sw.length ? sw.map((w) => w.word).join("  ") : "—");

  // --- policy
  const pol = app.policy;
  const editor = h("textarea", { spellcheck: "false", rows: "14" }) as HTMLTextAreaElement;
  editor.value = JSON.stringify(pol.params, null, 2);
  const note = h("input", { placeholder: "note (why this change?)" }) as HTMLInputElement;
  const saveBtn = h("button", {}, "save as new version & activate");
  saveBtn.onclick = async () => {
    try {
      const raw = editor.value.replace(/```(json)?/g, "").trim();
      const parsed = JSON.parse(raw);
      const params = parsed.params ?? parsed;
      const author = parsed.params ? "ai" : "user";
      const { notes } = validateParams(params);
      const p = await app.createPolicy(params, author, note.value || parsed.note || "edited");
      say(`activated ${p.id}${notes.length ? " — adjusted: " + notes.join("; ") : ""}`);
      void renderStats(root, app);
    } catch (e) {
      say(`invalid JSON: ${(e as Error).message}`);
    }
  };
  const history = h(
    "ul",
    { class: "policies" },
    ...[...app.policies].reverse().map((p) => {
      const li = h("li", {}, h("span", { class: "mono" }, p.id), ` ${p.author} · ${p.note} `);
      if (p.id === pol.id) li.append(h("span", { class: "tag" }, "active"));
      else {
        const b = h("button", { class: "small" }, "activate");
        b.onclick = async () => {
          await app.activatePolicy(p);
          void renderStats(root, app);
        };
        li.append(b);
      }
      return li;
    }),
  );

  // --- data
  const btn = (label: string, fn: () => Promise<void>) => {
    const b = h("button", {}, label);
    b.onclick = () => fn().catch((e) => say(String(e)));
    return b;
  };
  const dataBtns = h(
    "div",
    { class: "buttons" },
    btn("copy coach report", async () => {
      say("building report…");
      const text = await buildReport(app);
      await navigator.clipboard.writeText(text).catch(() => download("coach-report.txt", text, "text/plain"));
      say(`coach report copied (${(text.length / 1000).toFixed(0)}k chars). Paste into any LLM; paste its JSON back above.`);
    }),
    btn("export all data", async () => {
      download(`typing-trainer-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(await buildDump(app.db)));
    }),
    btn("back up now", async () => {
      const info = await autoBackup(app.db, true).catch((e) => {
        throw new Error(`automatic backup unavailable (${(e as Error).message}); use export instead`);
      });
      if (info) say(`backed up ${(info.bytes / 1024).toFixed(0)} KB → ${info.file}`);
    }),
    btn("restore backup", async () => {
      const text = await pickFile(".json,.gz");
      if (!text) return;
      const dump = JSON.parse(text);
      if (dump.format !== "typing-trainer-backup") throw new Error("not a typing-trainer backup");
      if (!confirm(`Replace ALL current data with this backup (${dump.rounds.length} rounds)?`)) return;
      await app.flush(); // no pending write may land after the restore
      await app.db.restore(dump);
      location.reload();
    }),
    btn("import monkeytype csv", async () => {
      const text = await pickFile(".csv");
      if (!text) return;
      const results = parseMonkeytypeCsv(text);
      const n = await app.importExternal(results);
      say(`imported ${n} new Monkeytype results (${results.length - n} already present)`);
      void renderStats(root, app);
    }),
    btn("rebuild model from raw log", async () => {
      await app.rebuildModel(say);
      say("model rebuilt");
    }),
  );

  // --- coach: what you're working on, why, and how it's going
  const freq = app.generator.freqTable(app.policy);
  const L = app.learner;
  const today = localDate();
  const week = snapshotBefore(app.snapshots, today, 7) ?? snapshotBefore(app.snapshots, today, 2);
  const li = (text: string) => h("li", {}, text);
  const list = (items: string[], empty: string) => (items.length ? h("ul", { class: "plain" }, ...items.map(li)) : h("p", { class: "sub" }, empty));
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
    : h("p", { class: "sub" }, app.aiReady ? "No AI note yet today — one is written automatically after today's benchmarks." : "Optional: add an API key under settings to get a short daily note from an AI coach.");
  const noteBtn = h("button", {}, "write a note now");
  noteBtn.onclick = async () => {
    noteBtn.textContent = "writing…";
    try {
      await app.writeCoachNote();
      void renderStats(root, app);
    } catch (e) {
      noteBtn.textContent = "write a note now";
      say(`AI coach failed: ${(e as Error).message}`);
    }
  };
  const focusNow = targets.slice(0, 4).map((t) => whyTarget(t, freq, L.typicalIki));
  const coach = section(
    "coach",
    noteBox,
    ...(app.aiReady ? [h("div", { class: "buttons" }, noteBtn)] : []),
    app.coachError ? h("p", { class: "sub" }, `last AI error: ${app.coachError}`) : "",
    h("h3", {}, "working on"),
    list(focusNow, "Collecting data — weak spots appear after a few rounds."),
    h("h3", {}, "up next"),
    h("p", { class: "sub mono" }, targets.slice(4, 10).map((t) => show(t.gram)).join("  ") || "—"),
    h("h3", {}, "faster since you started"),
    list(sinceStart(L, freq, 8).map(imp), "Each sequence needs ~60 clean samples before a 'then vs now' comparison is trustworthy."),
    h("h3", {}, week ? `since ${week.date}` : "this week"),
    list(week ? sinceSnapshot(L, week, freq, 8).map(imp) : [], "Needs a few days of history."),
    h("h3", {}, "no longer weak spots"),
    list(week ? graduatedSince(L, week, freq, app.policy.params).map(imp) : [], "None yet — sequences graduate when they drop well down the weakness list."),
    h("p", { class: "sub" }, `Review queue: ${[...L.words.values()].filter((w) => w.due > 0).length} words · changes under 15% are treated as noise and not reported.`),
  );
  // --- trends: weekly table + individual sequences over time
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
    weeks.push(
      h(
        "tr",
        {},
        h("td", {}, k === 0 ? "this week" : `${k} week${k > 1 ? "s" : ""} ago`),
        h("td", {}, `${((endMs - startMs) / 60000).toFixed(0)} min`),
        h("td", {}, String(days)),
        h("td", {}, avgB("assess-words")),
        h("td", {}, avgB("assess-prose")),
      ),
    );
    if (!start) break;
  }
  const weekTable = h("table", {}, h("tr", {}, ...["", "practice", "days", "unfamiliar words", "fresh prose"].map((x) => h("th", {}, x))), ...weeks);
  const weekNow = weekSummary(L, app.snapshots, app.benches, freq, app.policy.params, today);
  const experimentLine = h("p", { class: "sub" }, weekNow ? `Targeting experiment since ${weekNow.since}: ${describeExperiment(weekNow.experiment)}` : "Targeting experiment: needs a week of history.");

  // Multi-character sequences are the interesting ones to watch; single letters only as a fallback.
  const multi = (g: string) => (g.trim().length >= 2 || /[^a-z ]/.test(g)) && (L.gram(g)?.n ?? 0) >= 20;
  const candidates = [...targets.map((t) => t.gram), ...sinceStart(L, freq, 8).map((x) => x.gram)];
  const trendGrams = [...new Set([...candidates.filter(multi), ...candidates.filter((g) => (L.gram(g)?.n ?? 0) >= 20)])].slice(0, 6);
  const wanted = new Set(trendGrams);
  const pointsBy = new Map<string, { x: number; y: number }[]>(trendGrams.map((g) => [g, []]));
  for (const s of app.snapshots) {
    for (const [g, m, , n] of s.grams) if (wanted.has(g) && n >= 5) pointsBy.get(g)!.push({ x: day(s.date), y: Math.exp(m) });
  }
  for (const g of trendGrams) {
    const s = L.gram(g);
    if (s && s.n >= 5) pointsBy.get(g)!.push({ x: Date.now(), y: Math.exp(s.m) });
  }
  const minis = trendGrams
    .filter((g) => pointsBy.get(g)!.length >= 2)
    .map((g) =>
      h(
        "div",
        { class: "mini" },
        h("div", { class: "mini-title mono" }, `${show(g)}  ${Math.round(pointsBy.get(g)!.at(-1)!.y)} ms`),
        lineChart([{ name: show(g), color: C.main, points: pointsBy.get(g)! }], { height: 110, width: 400 }),
      ),
    );
  const trends = section(
    "trends",
    weekTable,
    experimentLine,
    h("h3", {}, "your focus and most-improved sequences (time per keystroke)"),
    minis.length ? h("div", { class: "minis" }, ...minis) : h("p", { class: "sub" }, "Charts appear after a couple of days of practice (one point per day)."),
  );

  const how = section(
    "how it works",
    h("p", { class: "sub" }, "[E] established · [T] typing research · [X] extrapolated from other skills · [H] hypothesis this app measures"),
    ...EXPLAINERS.map((e) => h("details", {}, h("summary", {}, `${e.title} `, h("span", { class: "card-tag" }, e.tag)), h("p", { class: "sub" }, e.body))),
  );

  // --- settings
  const chk = (label: string, value: boolean, onChange: (v: boolean) => void) => {
    const c = h("input", { type: "checkbox" }) as HTMLInputElement;
    c.checked = value;
    c.onchange = () => onChange(c.checked);
    return h("label", { class: "check" }, c, ` ${label}`);
  };
  const ui = { ...app.ui };
  const saveUi = () => void app.saveUi({ ...ui }).then(() => say("display settings saved"));
  const every = h("input", { type: "number", min: "2", max: "50", value: String(ui.cardEvery), class: "num" }) as HTMLInputElement;
  every.onchange = () => {
    ui.cardEvery = Math.max(2, Math.min(50, Math.round(+every.value || 6)));
    saveUi();
  };
  const codeSel = h(
    "select",
    {},
    h("option", { value: "normal" }, "normal (~15% of rounds)"),
    h("option", { value: "less" }, "less often (~6%)"),
    h("option", { value: "off" }, "off"),
  ) as HTMLSelectElement;
  codeSel.value = ui.codeRounds;
  codeSel.onchange = () => {
    ui.codeRounds = codeSel.value as typeof ui.codeRounds;
    saveUi();
  };
  const ai = { ...app.ai };
  const field = (ph: string, val: string, type = "text") => {
    const i = h("input", { placeholder: ph, type, value: val, spellcheck: "false", autocomplete: "off" }) as HTMLInputElement;
    return i;
  };
  const provider = h("select", {}, h("option", { value: "openai" }, "OpenAI-compatible (OpenRouter, OpenAI, local…)"), h("option", { value: "anthropic" }, "Anthropic")) as HTMLSelectElement;
  provider.value = ai.provider;
  const baseUrl = field("base URL", ai.baseUrl);
  const model = field("model id, e.g. anthropic/claude-sonnet-4.5", ai.model);
  const key = field("API key (stored only in this browser, never exported)", ai.apiKey, "password");
  const languages = field("languages for code passages, e.g. TypeScript, Python", ai.languages);
  const regs = new Set(ai.registers);
  const regChecks = Object.keys(REGISTERS).map((r) => chk(r, regs.has(r), (v) => (v ? regs.add(r) : regs.delete(r))));
  const aiSave = h("button", {}, "save AI settings");
  aiSave.onclick = async () => {
    await app.saveAi({
      provider: provider.value as "openai" | "anthropic",
      baseUrl: baseUrl.value.trim(),
      model: model.value.trim(),
      apiKey: key.value.trim(),
      daily: ai.daily,
      practiceText: ai.practiceText,
      registers: Object.keys(REGISTERS).filter((r) => regs.has(r)),
      languages: languages.value.trim(),
      experiment: ai.experiment,
    });
    say("AI settings saved");
    void renderStats(root, app);
  };
  const usage = app.aiUsage.date === today ? app.aiUsage.calls : 0;
  const poolInfo = `${app.aiPool.length} AI passages cached (${app.aiPool.map((p) => p.register).join(", ") || "none"}) · ${usage}/${MAX_CALLS_PER_DAY} AI calls today`;
  const settings = section(
    "settings",
    h(
      "div",
      { class: "checks" },
      chk("describe each round", ui.captions, (v) => ((ui.captions = v), saveUi())),
      chk("mark focus sequences in the text", ui.highlight, (v) => ((ui.highlight = v), saveUi())),
      chk("show occasional insight cards", ui.cards, (v) => ((ui.cards = v), saveUi())),
      h("label", { class: "check" }, "a card every ", every, " rounds"),
      chk("space mid-word jumps to the next word (Monkeytype style; off = inserted as an error, like an editor)", ui.spaceMode === "skip", (v) => ((ui.spaceMode = v ? "skip" : "strict"), saveUi())),
      h("label", { class: "check" }, "code rounds ", codeSel),
    ),
    h("h3", {}, "AI (optional · capped at a few short calls per day · training works the same without it)"),
    h("div", { class: "form" }, provider, baseUrl, model, key),
    h("div", { class: "checks" }, chk("write a short coach note each day (after benchmarks)", ai.daily, (v) => (ai.daily = v)), chk("write practice passages in these registers:", ai.practiceText, (v) => (ai.practiceText = v))),
    h("div", { class: "row regs" }, ...regChecks),
    h("div", { class: "form" }, languages),
    h("div", { class: "checks" }, chk("experiment: alternate AI-passage weeks and non-AI weeks to measure whether they help", ai.experiment, (v) => (ai.experiment = v))),
    h("p", { class: "sub" }, poolInfo),
    app.aiTextError ? h("p", { class: "sub" }, `last passage error: ${app.aiTextError}`) : "",
    h("div", { class: "row" }, aiSave),
  );

  root.replaceChildren(
    h("div", { class: "stats-head" }, h("h1", {}, "progress"), h("span", { class: "sub" }, "esc to return")),
    overview,
    coach,
    trends,
    section("benchmarks · held-out, never trained", bmChart, pauseChart, rollChart, transfer),
    section("AI-written vs corpus rounds", aiReadout),
    section("practice", practiceChart, h("p", { class: "sub" }, `${practice.length} practice rounds`)),
    section("current focus · details", tTable, h("h3", {}, "slowest familiar words"), words),
    how,
    settings,
    section(
      "training policy",
      h("p", { class: "sub" }, `active: ${pol.id} (${pol.author}) — ${pol.note}`),
      history,
      editor,
      h("div", { class: "row" }, note, saveBtn),
    ),
    section(
      "data",
      h(
        "p",
        { class: "sub" },
        lastBackup
          ? `Automatic daily backup: last ${lastBackup.date} (${(lastBackup.bytes / 1024).toFixed(0)} KB) → ${lastBackup.file}. Keeps 7 daily + 12 monthly.`
          : "Automatic daily backup: none yet (runs when the app starts; needs the local server from npm start / npm run dev).",
      ),
      dataBtns,
      msg,
    ),
  );
}
