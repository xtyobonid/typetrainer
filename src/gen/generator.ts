import type { RoundSpec, Source } from "../core/types";
import type { Learner, Target } from "../model/learner";
import type { Vocab } from "../model/vocab";
import { isControlGram, type Policy } from "../policy/policy";
import type { Passage } from "./ai-text";
import { buildDrill } from "./drill";
import { codeLines, fillTemplate, templateSymbols } from "./code";
import { layoutCodeText, layoutLines } from "./layout";
import { hashString, pickWeighted, seeded, shuffle, type Rng } from "./rng";

export interface Corpus {
  train: string[];
  heldout: string[];
}

/** Fixed benchmark definitions. Never policy-controlled, so results stay comparable. */
export const ASSESSMENT = {
  /** A2: least-seen selection within the same frequency band (rotates the held-out pool) */
  version: "A2",
  words: 40,
  candidates: 12,
  alpha: 0.4,
  proseChars: 260,
  /** engine rules for benchmarks, independent of the user's setting */
  spaceMode: "strict",
} as const;

const LOWER = /^[a-z ]+$/;
/** share of word rounds that capitalise words when capitals are among the top weak spots */
export const CAPS_ROUND_SHARE = 0.35;
const CAPS_PER_LETTER = 4;

export class Generator {
  private recentSentences: number[] = [];
  private recentCustom: number[] = [];
  private symbolFreq = new Map<string, number>();
  private commonWords: number;
  /** Optional supplier of cached AI passages (removes the passage it returns). */
  aiSource?: (kind: "prose" | "code", focus: string[]) => Passage | undefined;
  /** the user's own texts, as sentences */
  customSentences: string[] = [];
  /** share of prose rounds drawn from them */
  customShare = 0;
  /** languages for generated code rounds */
  codeLangs: ("js" | "py" | "misc")[] = ["js", "py", "misc"];
  /** probability that a practice round is a drill (set by the app from evidence + preference) */
  drillShare = 0;

  constructor(
    private vocab: Vocab,
    private corpus: Corpus,
    private learner: () => Learner,
  ) {
    this.commonWords = Math.min(3000, vocab.size);
    this.buildSymbolFreq();
  }

  /** n-grams containing capitals/punctuation/symbols, as occurrences per word of prose+code. */
  private buildSymbolFreq(): void {
    const rng = seeded(1);
    const fill = (t: string) => fillTemplate(t, () => "word", rng);
    const pick = (list: string[]) => list[Math.floor(rng() * list.length)];
    const sample = [
      ...this.corpus.train,
      ...Array.from({ length: 150 }, (_, i) =>
        codeLines((["js", "py", "misc"] as const)[i % 3], 6, pick, fill, rng)
          .map((l) => l.text)
          .join("\n"),
      ),
    ];
    let words = 0;
    for (const text of sample) {
      words += text.split(/\s+/).length;
      const s = " " + text + " ";
      for (let n = 1; n <= 3; n++) {
        for (let j = 0; j + n <= s.length; j++) {
          const g = s.slice(j, j + n);
          if (LOWER.test(g)) continue;
          if (n === 3 && g[1] === " ") continue;
          this.symbolFreq.set(g, (this.symbolFreq.get(g) ?? 0) + 1);
        }
      }
    }
    for (const [g, c] of this.symbolFreq) {
      if (c < 3) this.symbolFreq.delete(g);
      else this.symbolFreq.set(g, c / Math.max(1, words));
    }
  }

  /** Combined natural-frequency table used for weakness ranking. */
  freqTable(policy: Policy): Map<string, number> {
    const m = new Map(this.vocab.ngramFreq);
    const w = policy.params.symbolWeight;
    for (const [g, f] of this.symbolFreq) m.set(g, (m.get(g) ?? 0) + f * w);
    return m;
  }

  /** Trainable weaknesses, excluding the control arm of the item-level experiment. */
  targets(policy: Policy): Target[] {
    const p = policy.params;
    return this.learner()
      .targets(this.freqTable(policy), p)
      .filter((t) => !isControlGram(t.gram, p.controlFraction))
      .slice(0, p.topTargets * 3);
  }

  practice(policy: Policy, rng: Rng = Math.random): RoundSpec {
    const p = policy.params;
    const all = this.targets(policy);
    if (this.drillShare > 0 && rng() < this.drillShare) {
      const zipf = (w: string) => Math.pow(10, 0.3 * (this.vocab.zipf[this.vocab.rank.get(w) ?? -1] ?? 3));
      const d = buildDrill(policy, this.vocab, this.learner(), all, rng, zipf);
      if (d) return d;
    }
    const kinds = (["words", "prose", "code"] as const).filter((k) => k !== "prose" || this.corpus.train.length > 0);
    const kind = pickWeighted([...kinds], (k) => p.kindWeights[k], rng) ?? "words";
    if ((kind === "prose" || kind === "code") && this.aiSource && rng() < p.aiShare) {
      const passage = this.aiSource(kind, all.slice(0, p.topTargets).map((t) => t.gram));
      if (passage) {
        const laid =
          passage.kind === "code"
            ? layoutCodeText(passage.text)
            : { words: passage.text.split(/\s+/).filter(Boolean), seps: undefined, indent: undefined };
        return {
          kind,
          purpose: "practice",
          words: laid.words,
          sources: laid.words.map(() => "ai" as const),
          targets: passage.targets.slice(0, 4),
          policyId: policy.id,
          register: passage.register,
          ...(laid.seps ? { seps: laid.seps, indent: laid.indent } : {}),
        };
      }
    }
    if (kind === "prose") return this.prose(policy, all, rng);
    if (kind === "code") return this.code(policy, all, rng);
    return this.wordsRound(policy, all, rng);
  }

  private chooseTargets(pool: Target[], n: number, rng: Rng): Target[] {
    const left = [...pool];
    const out: Target[] = [];
    while (out.length < n && left.length) {
      const t = pickWeighted(left, (x) => x.score, rng)!;
      out.push(t);
      left.splice(left.indexOf(t), 1);
    }
    return out;
  }

  wordsRound(policy: Policy, allTargets: Target[], rng: Rng = Math.random): RoundSpec {
    const p = policy.params;
    const v = this.vocab;
    const learner = this.learner();
    const n = p.roundWords;
    const mixTotal = p.mix.natural + p.mix.targeted + p.mix.review + p.mix.explore || 1;
    const quota = (x: number) => Math.round((x / mixTotal) * n);

    // Candidate words for a gram within the vocabulary limit (lists are in rank order).
    const memo = new Map<string, number[]>();
    const within = (gram: string) => {
      const all = v.wordsContaining(gram);
      if (!all.length || all[all.length - 1] < p.vocabLimit) return all;
      const hit = memo.get(gram);
      if (hit) return hit;
      let lo = 0;
      let hi = all.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (all[mid] < p.vocabLimit) lo = mid + 1;
        else hi = mid;
      }
      const out = all.slice(0, lo);
      memo.set(gram, out);
      return out;
    };
    const pool = allTargets.filter((t) => LOWER.test(t.gram) && within(t.gram).length > 0).slice(0, p.topTargets);
    const targets = this.chooseTargets(pool, p.targetsPerRound, rng);
    const used = new Set<string>();
    const out: { w: string; s: Source }[] = [];
    const add = (w: string | undefined, s: Source) => {
      if (!w || used.has(w)) return false;
      used.add(w);
      out.push({ w, s });
      return true;
    };

    // Targeted: many *different* words carrying each weak n-gram (variable
    // practice), preferring words the user has typed least.
    const nt = targets.length ? quota(p.mix.targeted) : 0;
    for (let i = 0, tries = 0; i < nt && tries < nt * 20; tries++) {
      const t = targets[i % targets.length];
      const cands = within(t.gram);
      const sample = Array.from({ length: Math.min(40, cands.length) }, () => cands[Math.floor(rng() * cands.length)]);
      const idx = pickWeighted(sample, (j) => {
        const seen = learner.words.get(v.words[j])?.a ?? 0;
        return Math.pow(10, p.targetAlpha * v.zipf[j]) / (1 + seen);
      }, rng);
      if (idx !== undefined && add(v.words[idx], "targeted")) i++;
    }

    // Review: words that were slow or wrong, re-presented on an expanding schedule.
    // Common words first: fixing them pays off more often in real text.
    // (Re-checked against the held-out split in case the vocabulary changed.)
    const zipfOf = (w: string) => v.zipf[v.rank.get(w) ?? -1] ?? 3;
    for (const w of learner.dueWords(Date.now(), quota(p.mix.review) * 2, (w) => Math.pow(10, 0.3 * zipfOf(w)))) {
      if (out.filter((o) => o.s === "review").length >= quota(p.mix.review)) break;
      if (!v.isHeldOut(w)) add(w, "review");
    }

    // Explore: never-typed, less common words (direct exposure to the unfamiliar).
    const ne = quota(p.mix.explore);
    const exploreSampler = v.sampler(p.targetAlpha, "train", p.vocabLimit);
    for (let i = 0, tries = 0; i < ne && tries < ne * 60; tries++) {
      const j = exploreSampler.sample(rng);
      if (v.zipf[j] > p.exploreZipfMax || learner.words.has(v.words[j])) continue;
      if (add(v.words[j], "explore")) i++;
    }

    // Natural fill.
    const natural = v.sampler(p.naturalAlpha, "train", p.vocabLimit);
    for (let tries = 0; out.length < n && tries < n * 50; tries++) add(v.words[natural.sample(rng)], "natural");

    shuffle(out, rng);
    // Capitals only ever appeared in prose, so a weak capital (often the slowest keys of
    // all) got a handful of practice per round. When capitals are among the top weak
    // spots, some word rounds capitalise words starting with those letters.
    const capTargets = [...new Set(allTargets.slice(0, p.topTargets).filter((t) => /^ ?[A-Z]$/.test(t.gram)).map((t) => t.gram.trim()))].slice(0, 3);
    const marks = targets.map((t) => t.gram);
    if (capTargets.length && rng() < CAPS_ROUND_SHARE) {
      for (const C of capTargets) {
        const c = C.toLowerCase();
        let made = 0;
        for (const o of out) if (made < CAPS_PER_LETTER && o.s !== "review" && o.w[0] === c) (o.w = C + o.w.slice(1)), made++;
        // Not enough words with that letter: swap in common ones.
        for (let i = 0, tries = 0; made < CAPS_PER_LETTER && tries < 200; tries++) {
          const j = Math.floor(rng() * Math.min(3000, v.words.length));
          const w = v.words[j];
          if (!w || w[0] !== c || used.has(w) || v.isHeldOut(w) || !/^[a-z]+$/.test(w)) continue;
          used.add(w);
          while (i < out.length && out[i].s !== "natural") i++;
          if (i >= out.length) break;
          out[i] = { w: C + w.slice(1), s: "targeted" };
          made++;
          i++;
        }
        marks.push(C);
      }
    }
    return {
      kind: "words",
      purpose: "practice",
      words: out.map((o) => o.w),
      sources: out.map((o) => o.s),
      targets: marks,
      policyId: policy.id,
    };
  }

  private pickSentences(list: string[], chars: number, score: (s: string) => number, rng: Rng, avoid: number[]): number[] {
    const chosen: number[] = [];
    let total = 0;
    const avoidSet = new Set(avoid);
    while (total < chars && chosen.length < 8) {
      const cands = Array.from({ length: 60 }, () => Math.floor(rng() * list.length)).filter(
        (i) => !avoidSet.has(i) && !chosen.includes(i),
      );
      if (!cands.length) break;
      const i = pickWeighted(cands, (j) => 0.05 + score(list[j]), rng)!;
      chosen.push(i);
      total += list[i].length + 1;
    }
    return chosen;
  }

  prose(policy: Policy, allTargets: Target[], rng: Rng = Math.random): RoundSpec {
    const p = policy.params;
    const targets = this.chooseTargets(allTargets.slice(0, p.topTargets), p.targetsPerRound, rng);
    const own = this.customSentences.length > 0 && rng() < this.customShare;
    const list = own ? this.customSentences : this.corpus.train;
    const recent = own ? this.recentCustom : this.recentSentences;
    const score = (s: string) => {
      const padded = " " + s + " ";
      let x = 0;
      for (const t of targets) if (padded.includes(t.gram)) x += 1;
      return x;
    };
    const chosen = this.pickSentences(list, p.proseChars, score, rng, recent);
    recent.push(...chosen);
    if (recent.length > Math.floor(list.length * 0.6)) recent.splice(0, chosen.length);
    const words = chosen.map((i) => list[i]).join(" ").split(" ").filter(Boolean);
    const source = own ? ("custom" as const) : ("prose" as const);
    return {
      kind: "prose",
      purpose: "practice",
      words,
      sources: words.map(() => source),
      targets: targets.map((t) => t.gram),
      policyId: policy.id,
    };
  }

  code(policy: Policy, allTargets: Target[], rng: Rng = Math.random): RoundSpec {
    const p = policy.params;
    // Code rounds target symbol sequences; capitals are left to prose.
    const symbolTargets = allTargets.filter((t) => /[^A-Za-z ]/.test(t.gram)).slice(0, p.topTargets);
    const targets = this.chooseTargets(symbolTargets, p.targetsPerRound, rng);
    const v = this.vocab;
    const word = () => {
      for (;;) {
        const j = Math.floor(Math.pow(rng(), 2) * this.commonWords);
        if (!v.heldout[j] && v.words[j].length > 1 && !v.words[j].includes("'")) return v.words[j];
      }
    };
    const weight = (t: string) => {
      const sk = " " + templateSymbols(t) + " ";
      return 1 + 3 * targets.filter((x) => sk.includes(x.gram)).length;
    };
    const share = { js: 0.45, py: 0.35, misc: 0.2 } as const;
    const langs = this.codeLangs.length ? this.codeLangs : (["js", "py", "misc"] as const);
    const lang = pickWeighted([...langs], (l) => share[l], rng)!;
    const lines = codeLines(lang, p.codeLines, (list) => pickWeighted(list, weight, rng)!, (t) => fillTemplate(t, word, rng), rng);
    const laid = layoutLines(lines);
    return {
      kind: "code",
      purpose: "practice",
      words: laid.words,
      sources: laid.words.map(() => "code" as const),
      targets: targets.map((t) => t.gram),
      policyId: policy.id,
      seps: laid.seps,
      indent: laid.indent,
    };
  }

  /**
   * `seen(w)` = how often the word was already met (earlier benchmarks + prose
   * practice). Each slot draws a few candidates from the same frequency-weighted
   * sampler and keeps the least-seen one, so the pool rotates through fresh
   * words while the difficulty distribution stays the same.
   */
  assessWords(date: string, seen: (w: string) => number = () => 0): RoundSpec {
    const rng = seeded(hashString(`${ASSESSMENT.version}:words:${date}`));
    const s = this.vocab.sampler(ASSESSMENT.alpha, "heldout");
    const used = new Set<string>();
    for (let tries = 0; used.size < ASSESSMENT.words && tries < 5000; tries++) {
      // The first draw fixes the difficulty (frequency band); alternatives must be in the
      // same band, otherwise rotation would drift toward rarer words and fake a decline.
      const first = s.sample(rng);
      const band = Math.round(this.vocab.zipf[first] * 2);
      let best = "";
      let bestSeen = Infinity;
      for (let c = 0; c < ASSESSMENT.candidates; c++) {
        const j = c === 0 ? first : s.sample(rng);
        if (Math.round(this.vocab.zipf[j] * 2) !== band) continue;
        const w = this.vocab.words[j];
        if (used.has(w)) continue;
        const k = seen(w);
        if (k < bestSeen) [best, bestSeen] = [w, k];
      }
      if (best) used.add(best);
    }
    const words = [...used];
    return {
      kind: "words",
      purpose: "assess-words",
      words,
      sources: words.map(() => "heldout" as const),
      targets: [],
      policyId: ASSESSMENT.version,
      forDate: date,
    };
  }

  assessProse(date: string): RoundSpec {
    const rng = seeded(hashString(`${ASSESSMENT.version}:prose:${date}`));
    const list = this.corpus.heldout; // never fall back to training text
    const chosen = list.length ? this.pickSentences(list, ASSESSMENT.proseChars, () => 1, rng, []) : [];
    const words = chosen.map((i) => list[i]).join(" ").split(" ").filter(Boolean);
    return {
      kind: "prose",
      purpose: "assess-prose",
      words,
      sources: words.map(() => "heldout" as const),
      targets: [],
      policyId: ASSESSMENT.version,
      forDate: date,
    };
  }
}
