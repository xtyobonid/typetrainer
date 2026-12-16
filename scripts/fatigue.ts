/**
 * Finger fatigue check on a backup file:
 *   npm run fatigue -- backups/typing-trainer-YYYY-MM-DD.json.gz
 * Within each session (breaks over 15 min split sessions), compares every keystroke
 * with the model as it was when the session started, per finger (standard touch-typing
 * fingering assumed): time per key, first-try errors vs expected, and key hold time,
 * as a change per 30 minutes. Rounds are the unit, so the uncertainties are honest
 * about keystrokes within a round being correlated.
 */
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { analyze } from "../src/core/analysis";
import { BACKSPACE, type RoundRecord } from "../src/core/types";
import { fingerOf, FINGERS, type Finger } from "../src/core/keys";
import { foldRound } from "../src/model/fold";
import { Learner, type Stat } from "../src/model/learner";
import { Vocab } from "../src/model/vocab";
import { keyGeometry, migrateUi } from "../src/settings";

const buf = readFileSync(process.argv[2]);
const dump = JSON.parse((buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf) : buf).toString("utf8")) as { rounds: RoundRecord[]; kvEntries: [string, unknown][] };
const kv = new Map(dump.kvEntries);
const vocab = new Vocab(JSON.parse(readFileSync(new URL("../public/data/words.json", import.meta.url), "utf8")));
const kb = keyGeometry(migrateUi(kv.get("ui")));
const L = new Learner();
L.vocabSig = vocab.signature;

const shrink = (s: Stat | undefined, prior: number, k = 6) => (!s || s.n === 0 ? prior : (s.n * s.m + k * prior) / (s.n + k));
const shrinkE = (s: Stat | undefined, prior: number, k = 30) => (!s || s.a === 0 ? prior : (s.a * s.e + k * prior) / (s.a + k));
const fing = (c: string): Finger | null => fingerOf(kb.code(c));

/** one row per (round, finger) */
interface Row { sess: number; min: number; f: Finger; n: number; r: number; na: number; err: number; expErr: number; nd: number; dwell: number }
const rows: Row[] = [];
let frozen: Learner | null = null;
let sess = -1, sessStart = 0, lastEnd = 0, sessMs = 0;
for (const r of [...dump.rounds].sort((a, b) => (a.id ?? 0) - (b.id ?? 0))) {
  if (!lastEnd || r.ts - lastEnd > 15 * 60_000) {
    sess++;
    sessStart = r.ts;
    sessMs = 0;
    frozen = Learner.fromJSON(JSON.parse(JSON.stringify(L.toJSON())), L.vocabSig)!; // baseline = model at session start
  }
  const an = analyze(r.words, r.events, 400, { seps: r.seps, mode: r.spaceMode ?? "skip", ups: r.ups, keyboard: kb });
  const F = frozen!;
  const g = F.global.m, ge = F.global.e;
  const acc = new Map<Finger, Row>();
  const row = (f: Finger) => {
    let x = acc.get(f);
    if (!x) acc.set(f, (x = { sess, min: sessMs / 60000, f, n: 0, r: 0, na: 0, err: 0, expErr: 0, nd: 0, dwell: 0 }));
    return x;
  };
  if (!r.aborted && F.global.n > 2000) {
    for (const t of an.transitions) {
      const f = fing(t.ch);
      if (!f) continue;
      const lt = shrink(F.trigrams.get(t.prev2 + t.prev + t.ch), shrink(F.bigrams.get(t.prev + t.ch), shrink(F.chars.get(t.ch), g)));
      const x = row(f);
      x.n++;
      x.r += Math.log(t.iki) - lt;
    }
    for (const a of an.attempts) {
      const f = fing(a.ch);
      if (!f) continue;
      const e = shrinkE(F.trigrams.get(a.prev2 + a.prev + a.ch), shrinkE(F.bigrams.get(a.prev + a.ch), shrinkE(F.chars.get(a.ch), ge)));
      const x = row(f);
      x.na++;
      x.err += a.ok ? 0 : 1;
      x.expErr += e;
    }
    if (r.ups) {
      r.events.forEach(([t, k], i) => {
        const u = r.ups![i];
        if (k.length !== 1 || k === BACKSPACE || u === undefined || u < 0 || i >= r.events.length - 2) return;
        const d = u - t;
        const f = fing(k);
        if (!f || !(d > 0 && d < 1000)) return;
        const x = row(f);
        x.nd++;
        x.dwell += Math.log(d);
      });
    }
    rows.push(...acc.values());
  }
  foldRound(L, vocab, an, r, r.ts + r.summary.durationMs);
  sessMs += r.summary.durationMs;
  lastEnd = r.ts + r.summary.durationMs;
}

/** Weighted within-session slope of y on minutes; returns [slope per 30 min, SE]. */
function slope(rs: { sess: number; min: number; y: number; w: number }[]): [number, number, number] {
  const bySess = new Map<number, typeof rs>();
  for (const x of rs) (bySess.get(x.sess) ?? bySess.set(x.sess, []).get(x.sess)!).push(x);
  let sxx = 0, sxy = 0, n = 0;
  const pts: { x: number; y: number; w: number }[] = [];
  for (const g of bySess.values()) {
    const W = g.reduce((a, x) => a + x.w, 0);
    const mx = g.reduce((a, x) => a + x.w * x.min, 0) / W, my = g.reduce((a, x) => a + x.w * x.y, 0) / W;
    for (const x of g) pts.push({ x: x.min - mx, y: x.y - my, w: x.w });
  }
  for (const p of pts) { sxx += p.w * p.x * p.x; sxy += p.w * p.x * p.y; n++; }
  const b = sxy / sxx;
  // residual variance per unit weight
  const s2 = pts.reduce((a, p) => a + p.w * (p.y - b * p.x) ** 2, 0) / Math.max(1, n - bySess.size - 1);
  return [b * 30, Math.sqrt(s2 / sxx) * 30, n];
}

const fmt = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}%`;
console.log(`sessions ${sess + 1}, round x finger rows ${rows.length}\n`);
console.log("change per 30 min into a session (within-session, vs the model at session start)");
console.log("finger  keys    speed(time/key)     vs all fingers        errors(obs-exp per key)   hold time");
const all = (sel: (x: Row) => boolean) => {
  const byRound = new Map<string, Row>();
  for (const x of rows.filter(sel)) {
    const k = `${x.sess}:${x.min}`;
    const a = byRound.get(k) ?? { ...x, f: "T" as Finger, n: 0, r: 0, na: 0, err: 0, expErr: 0, nd: 0, dwell: 0 };
    a.n += x.n; a.r += x.r; a.na += x.na; a.err += x.err; a.expErr += x.expErr; a.nd += x.nd; a.dwell += x.dwell;
    byRound.set(k, a);
  }
  return [...byRound.values()];
};
const sp = (rs: Row[]) => slope(rs.filter((x) => x.n > 0).map((x) => ({ sess: x.sess, min: x.min, y: x.r / x.n, w: x.n })));
const er = (rs: Row[]) => slope(rs.filter((x) => x.na > 0).map((x) => ({ sess: x.sess, min: x.min, y: (x.err - x.expErr) / x.na, w: x.na })));
const dw = (rs: Row[]) => slope(rs.filter((x) => x.nd > 0).map((x) => ({ sess: x.sess, min: x.min, y: x.dwell / x.nd, w: x.nd })));
const tot = all(() => true);
const [gS] = sp(tot);
const line = (label: string, rs: Row[], rel: boolean) => {
  const [s, se] = sp(rs), [e, ee] = er(rs), [d, de] = dw(rs);
  const keys = rs.reduce((a, x) => a + x.n, 0);
  console.log(`${label.padEnd(7)} ${String(keys).padStart(6)}  ${fmt(s).padStart(7)} ±${(se * 100).toFixed(1)}   ${rel ? `${fmt(s - gS).padStart(7)} (z ${((s - gS) / se).toFixed(1)})` : "".padStart(16)}     ${(e * 100).toFixed(2).padStart(6)}pp ±${(ee * 100).toFixed(2)}      ${fmt(d).padStart(7)} ±${(de * 100).toFixed(1)}`);
};
line("all", tot, false);
for (const f of FINGERS) line(f, rows.filter((x) => x.f === f), true);

// Does finger-specific "current vs baseline" in the previous rounds predict the next round's per-finger residual?
console.log("\npersistence: per-finger residual (minus that round's all-finger residual) vs the same finger's in the previous round of the session");
const key = (x: Row) => `${x.sess}:${x.min}`;
const roundAll = new Map(tot.map((x) => [key(x), x.r / Math.max(1, x.n)]));
const prev = new Map<Finger, Row>();
const xs: number[] = [], ys: number[] = [], ws: number[] = [];
let lastSess = -1;
for (const x of rows) {
  if (x.sess !== lastSess) { prev.clear(); lastSess = x.sess; }
  const p = prev.get(x.f);
  if (p && p.n >= 20 && x.n >= 20) {
    xs.push(p.r / p.n - roundAll.get(key(p))!);
    ys.push(x.r / x.n - roundAll.get(key(x))!);
    ws.push(Math.min(p.n, x.n));
  }
  prev.set(x.f, x);
}
const W = ws.reduce((a, b) => a + b, 0);
const mx = xs.reduce((a, x, i) => a + ws[i] * x, 0) / W, my = ys.reduce((a, y, i) => a + ws[i] * y, 0) / W;
const cov = xs.reduce((a, x, i) => a + ws[i] * (x - mx) * (ys[i] - my), 0) / W;
const vx = xs.reduce((a, x, i) => a + ws[i] * (x - mx) ** 2, 0) / W, vy = ys.reduce((a, y, i) => a + ws[i] * (y - my) ** 2, 0) / W;
console.log(`pairs ${xs.length}, correlation ${(cov / Math.sqrt(vx * vy)).toFixed(3)}, slope ${(cov / vx).toFixed(2)}`);
