/**
 * Offline backtest of the speed projection on a backup file:
 *   npm run backtest -- backups/typing-trainer-YYYY-MM-DD.json.gz
 * Replays the raw log in order exactly like the app (project -> fold -> learn),
 * so every projection only used data from before its round.
 */
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { analyze } from "../src/core/analysis";
import type { RoundRecord } from "../src/core/types";
import { foldRound } from "../src/model/fold";
import { Learner } from "../src/model/learner";
import { accuracy, CALIBRATION_ROUNDS, outcomeOf, Projector, type Evaluation, type ProjectorOptions } from "../src/model/projection";
import { Vocab } from "../src/model/vocab";
import { DEFAULT_POLICY } from "../src/policy/policy";
import { keyGeometry, migrateUi } from "../src/settings";

const file = process.argv[2];
if (!file) {
  console.error("usage: npm run backtest -- <backup .json or .json.gz>");
  process.exit(1);
}
const buf = readFileSync(file);
const dump = JSON.parse((buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf) : buf).toString("utf8")) as {
  rounds: RoundRecord[];
  external?: { language?: string; wpm: number }[];
  kvEntries: [string, unknown][];
};
const kv = new Map(dump.kvEntries);
const vocab = new Vocab(JSON.parse(readFileSync(new URL("../public/data/words.json", import.meta.url), "utf8")));
const keyboard = keyGeometry(migrateUi(kv.get("ui")));
Learner.keyboard = keyboard;
// Same starting-speed prior as App.externalPrior (median of 5+ imported English Monkeytype results).
const eng = (dump.external ?? []).filter((e) => e.language?.startsWith("english") && e.wpm > 0).map((e) => e.wpm).sort((a, b) => a - b);
// Same lookup as App.zipf.
const zipf = (w: string) => {
  const r = vocab.rank.get(w) ?? vocab.rank.get(w.toLowerCase().replace(/[^a-z']/g, ""));
  return r === undefined ? undefined : vocab.zipf[r];
};
const sorted = [...dump.rounds].sort((a, b) => (a.id ?? 0) - (b.id ?? 0));

/** Replays the whole log with one model configuration. */
function run(opts: Partial<ProjectorOptions>): Projector {
  const learner = new Learner();
  learner.vocabSig = vocab.signature;
  if (eng.length >= 5) learner.applySpeedPrior(eng[Math.floor(eng.length / 2)]);
  const projector = new Projector(opts);
  for (const r of sorted) {
    const proj = projector.project(r, learner, r.ts, zipf);
    const an = analyze(r.words, r.events, learner.hesitationMs(DEFAULT_POLICY.params.hesitationFactor), {
      seps: r.seps,
      mode: r.spaceMode ?? "skip",
      ups: r.ups,
      codes: r.codes,
      shifts: r.shifts,
      keyboard,
    });
    const out = outcomeOf(an, { spec: r, learner, zipf });
    foldRound(learner, vocab, an, r, r.ts + r.summary.durationMs);
    projector.observe(r, proj, out);
  }
  return projector;
}

const projector = run({});
const evals = projector.evaluations;
const pct = (x: number | null | undefined) => (x === null || x === undefined ? "   —  " : `${(x * 100).toFixed(1).padStart(5)}%`);
function row(label: string, es: readonly Evaluation[]): void {
  const a = accuracy(es);
  if (!a) return console.log(`${label.padEnd(26)} (no rounds)`);
  console.log(
    `${label.padEnd(26)} n=${String(a.n).padStart(4)}  err ${pct(a.mape)} (median ${pct(a.median)})  raw ${pct(a.mapeRaw)}  ` +
      `bias ${pct(a.bias)}  in 80% range ${pct(a.within)}  | naive ${pct(a.baseline)} vs model ${pct(a.modelOnBaseline)}`,
  );
}

console.log(`${dump.rounds.length} rounds, ${evals.length} completed and evaluated\n`);
row("all", evals);
row(`first ${CALIBRATION_ROUNDS} (calibrating)`, evals.filter((e) => e.n < CALIBRATION_ROUNDS));
row("after calibration", evals.filter((e) => e.n >= CALIBRATION_ROUNDS));
const late = evals.filter((e) => e.n >= CALIBRATION_ROUNDS);
const half = Math.floor(late.length / 2);
row("  first half", late.slice(0, half));
row("  second half", late.slice(half));
for (const kind of ["words", "prose", "code"] as const) row(`  ${kind}`, late.filter((e) => e.kind === kind));
row("  benchmarks", late.filter((e) => e.purpose !== "practice"));
console.log("\nlearned effects (net WPM):");
for (const e of projector.effects(0)) console.log(`  ${(e.pct > 0 ? "+" : "") + (e.pct * 100).toFixed(1)}%  ${e.label}`);

const ww = projector.wordWeights();
console.log(`\nword model (${ww.n} clean words; ln speed vs letter sequences, + = slower):`);
for (const c of ww.coef) console.log(`  ${c.v >= 0 ? "+" : ""}${c.v.toFixed(3)}  ${c.name}`);
console.log("\nlast-round inputs (net head):");
for (const w of projector.weights().filter((w) => w.name.startsWith("last round"))) console.log(`  ${w.net >= 0 ? "+" : ""}${w.net.toFixed(3)}  ${w.name}`);

if (process.argv.includes("--ablate")) {
  console.log("\nablation (after calibration):            net err   raw err   in range");
  const configs: [string, Partial<ProjectorOptions>][] = [
    ["previous model (none of the three)", { lag: false, wordModel: false, wordErrors: false }],
    ["+ last-round inputs", { lag: true, wordModel: false, wordErrors: false }],
    ["+ word model (zipf/length/practice)", { lag: false, wordModel: true, wordErrors: false }],
    ["+ word error rates", { lag: false, wordModel: false, wordErrors: true }],
    ["all three", {}],
  ];
  for (const [label, o] of configs) {
    const a = accuracy(run(o).evaluations.filter((e) => e.n >= CALIBRATION_ROUNDS))!;
    console.log(`  ${label.padEnd(38)} ${pct(a.mape)}    ${pct(a.mapeRaw)}    ${pct(a.within)}`);
  }
}
if (process.argv.includes("--movement")) {
  // Does the finger-movement prior for rarely typed pairs make the projection more accurate?
  console.log("\nmovement prior (after calibration):       net err   raw err   in range");
  for (const on of [false, true]) {
    Learner.movementInEstimate = on;
    const es = run({}).evaluations.filter((e) => e.n >= CALIBRATION_ROUNDS);
    const a = accuracy(es)!;
    const novel = accuracy(es.filter((e) => e.kind !== "words"))!;
    const early = accuracy(run({}).evaluations.filter((e) => e.n < 150))!;
    console.log(`  ${(on ? "with movement" : "without").padEnd(38)} ${pct(a.mape)}    ${pct(a.mapeRaw)}    ${pct(a.within)}   (prose/code ${pct(novel.mape)}; first 150 rounds raw ${pct(early.mapeRaw)})`);
  }
  Learner.movementInEstimate = true;
}