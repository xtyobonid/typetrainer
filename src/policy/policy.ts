import { hashString } from "../gen/rng";

export interface PolicyParams {
  /** Words per practice round (short rounds keep feedback frequent). */
  roundWords: number;
  /** Relative frequency of round types. */
  kindWeights: { words: number; prose: number; code: number };
  /** Composition of word rounds; normalised at use. */
  mix: { natural: number; targeted: number; review: number; explore: number };
  /** p(word) ∝ 10^(alpha·zipf) for natural slots. 1 = real text, 0 = uniform. */
  naturalAlpha: number;
  /** Same, for choosing words that carry a targeted n-gram (lower = more variety). */
  targetAlpha: number;
  /** Explore slots draw never-seen words with zipf at or below this. */
  exploreZipfMax: number;
  /** Only the N most frequent words are eligible for natural slots. */
  vocabLimit: number;
  /** Size of the weakness pool and how many targets one round focuses on. */
  topTargets: number;
  targetsPerRound: number;
  /** Cost of a single error in ms (correction time) when ranking weaknesses. */
  errorPenaltyMs: number;
  /** Exploration bonus for rarely observed n-grams. */
  exploreBonus: number;
  /** Bayesian shrinkage strength (pseudo-observations at the user's baseline). */
  shrinkK: number;
  /** Weakness priority ∝ frequency^freqExponent (1 = pure expected time cost). */
  freqExponent: number;
  /** Deficits within this fraction of baseline are treated as noise. */
  noiseMargin: number;
  /** Weight of punctuation/capital/symbol n-grams relative to letters. */
  symbolWeight: number;
  /** Hesitation threshold = factor × typical inter-key interval. */
  hesitationFactor: number;
  /** Approximate characters per prose round. */
  proseChars: number;
  /**
   * Fraction of n-grams permanently assigned to a no-targeting control arm
   * (they still occur naturally). Lets the app measure whether targeting works.
   */
  controlFraction: number;
  /** Share of prose/code rounds served from cached AI passages when available. */
  aiShare: number;
  /** Statements per code round. */
  codeLines: number;
}

export interface Policy {
  id: string;
  parentId: string | null;
  createdAt: number;
  author: "default" | "user" | "ai";
  note: string;
  params: PolicyParams;
}

export const DEFAULT_PARAMS: PolicyParams = {
  roundWords: 30,
  kindWeights: { words: 0.5, prose: 0.35, code: 0.15 },
  mix: { natural: 0.35, targeted: 0.35, review: 0.15, explore: 0.15 },
  naturalAlpha: 0.6,
  targetAlpha: 0.4,
  exploreZipfMax: 3.8,
  vocabLimit: 50000,
  topTargets: 12,
  targetsPerRound: 3,
  errorPenaltyMs: 400,
  exploreBonus: 0.5,
  shrinkK: 8,
  freqExponent: 0.6,
  noiseMargin: 0.1,
  symbolWeight: 0.5,
  hesitationFactor: 3,
  proseChars: 220,
  controlFraction: 0.2,
  aiShare: 0.5,
  codeLines: 6,
};

type NumKey = { [K in keyof PolicyParams]: PolicyParams[K] extends number ? K : never }[keyof PolicyParams];

/** Hard bounds. Anything (user edit, AI proposal) outside them is clamped. */
export const BOUNDS: Record<NumKey, [number, number]> = {
  roundWords: [10, 80],
  naturalAlpha: [0, 1.2],
  targetAlpha: [0, 1.2],
  exploreZipfMax: [2.5, 6],
  vocabLimit: [1000, 50000],
  topTargets: [1, 40],
  targetsPerRound: [1, 8],
  errorPenaltyMs: [0, 2000],
  exploreBonus: [0, 5],
  shrinkK: [0, 50],
  freqExponent: [0.2, 1],
  noiseMargin: [0, 0.5],
  symbolWeight: [0, 3],
  hesitationFactor: [1.5, 10],
  proseChars: [80, 600],
  controlFraction: [0, 0.5],
  aiShare: [0, 1],
  codeLines: [1, 14],
};

function clamp(x: unknown, [lo, hi]: [number, number], fallback: number): number {
  const n = typeof x === "number" && Number.isFinite(x) ? x : fallback;
  return Math.min(hi, Math.max(lo, n));
}

function weights<T extends Record<string, number>>(x: unknown, fallback: T): T {
  const src = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
  const out = {} as Record<string, number>;
  let total = 0;
  for (const k of Object.keys(fallback)) {
    out[k] = clamp(src[k], [0, 1], fallback[k]);
    total += out[k];
  }
  if (total <= 0) return { ...fallback };
  for (const k of Object.keys(out)) out[k] = Math.round((out[k] / total) * 1000) / 1000;
  return out as T;
}

/** Sanitise arbitrary input into valid params, reporting every adjustment. */
export function validateParams(input: unknown): { params: PolicyParams; notes: string[] } {
  const src = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const notes: string[] = [];
  const params = { ...DEFAULT_PARAMS } as PolicyParams;
  for (const k of Object.keys(BOUNDS) as NumKey[]) {
    const v = clamp(src[k], BOUNDS[k], DEFAULT_PARAMS[k]);
    if (src[k] !== undefined && v !== src[k]) notes.push(`${k}: ${String(src[k])} -> ${v}`);
    (params as unknown as Record<string, number>)[k] = v;
  }
  for (const k of ["roundWords", "vocabLimit", "topTargets", "targetsPerRound", "proseChars", "codeLines"] as const) {
    params[k] = Math.round(params[k]);
  }
  params.kindWeights = weights(src.kindWeights, DEFAULT_PARAMS.kindWeights);
  params.mix = weights(src.mix, DEFAULT_PARAMS.mix);
  const known = new Set(Object.keys(DEFAULT_PARAMS));
  for (const k of Object.keys(src)) if (!known.has(k)) notes.push(`ignored unknown parameter "${k}"`);
  return { params, notes };
}

export function makePolicy(
  params: unknown,
  author: Policy["author"],
  note: string,
  parentId: string | null,
  now = Date.now(),
): Policy {
  const { params: p } = validateParams(params);
  const id = `p${now.toString(36)}-${hashString(JSON.stringify(p)).toString(36).slice(0, 5)}`;
  return { id, parentId, createdAt: now, author, note, params: p };
}

/**
 * Stable arm assignment for the built-in item-level experiment. Assignment
 * depends only on the gram, so it never changes between sessions or policies.
 */
export function isControlGram(gram: string, fraction: number): boolean {
  return (hashString("control:" + gram) % 1000) / 1000 < fraction;
}

export const DEFAULT_POLICY: Policy = {
  id: "default-v1",
  parentId: null,
  createdAt: 0,
  author: "default",
  note: "Built-in default policy",
  params: DEFAULT_PARAMS,
};
