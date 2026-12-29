import { isBlocked } from "../gen/blocklist";
import { hashString, WeightedSampler } from "../gen/rng";

/** The most common words are never held out: everyone types them daily anyway. */
export const HELDOUT_MIN_RANK = 300;
/** ~10% of the remaining vocabulary is reserved for benchmarks and never trained. */
export const HELDOUT_MODULO = 10;

export function isHeldOutWord(word: string, rank: number): boolean {
  return rank >= HELDOUT_MIN_RANK && hashString("heldout:" + word) % HELDOUT_MODULO === 0;
}

export class Vocab {
  readonly words: string[];
  readonly zipf: Float32Array;
  readonly heldout: Uint8Array;
  readonly rank = new Map<string, number>();
  /** Natural-language relative frequency of n-grams (space-delimited words). */
  readonly ngramFreq = new Map<string, number>();
  private samplers = new Map<string, WeightedSampler>();
  private containing = new Map<string, number[]>();

  constructor(raw: [string, number][]) {
    const data = raw.filter((d) => !isBlocked(d[0]));
    this.words = data.map((d) => d[0]);
    this.zipf = Float32Array.from(data.map((d) => d[1]));
    this.heldout = new Uint8Array(this.words.length);
    let total = 0;
    this.words.forEach((w, i) => {
      this.rank.set(w, i);
      if (isHeldOutWord(w, i)) this.heldout[i] = 1;
      const f = Math.pow(10, this.zipf[i]);
      total += f;
      const s = " " + w + " ";
      for (let n = 1; n <= 3; n++) {
        for (let j = 0; j + n <= s.length; j++) {
          const g = s.slice(j, j + n);
          if (g.trim() === "" ) continue;
          this.ngramFreq.set(g, (this.ngramFreq.get(g) ?? 0) + f);
        }
      }
    });
    // Normalise to "expected occurrences per word typed".
    for (const [g, f] of this.ngramFreq) this.ngramFreq.set(g, f / total);
  }

  get size(): number {
    return this.words.length;
  }

  /** Signature of the vocabulary (size + hash of the held-out split), stored with the model. */
  get signature(): string {
    let h = 0;
    for (let i = 0; i < this.size; i += 97) h = (Math.imul(h, 31) + hashString(this.words[i]) + this.heldout[i]) >>> 0;
    return `${this.size}:${h.toString(36)}`;
  }

  isHeldOut(word: string): boolean {
    const r = this.rank.get(word);
    return r !== undefined && this.heldout[r] === 1;
  }

  /**
   * Sampler with p(word) ∝ 10^(alpha·zipf). alpha=1 reproduces natural text
   * frequency, alpha=0 is uniform over the list (the "450k problem").
   */
  sampler(alpha: number, pool: "train" | "heldout", limit = this.size): WeightedSampler {
    const key = `${alpha}:${pool}:${limit}`;
    let s = this.samplers.get(key);
    if (!s) {
      const w = new Float64Array(this.size);
      const want = pool === "heldout" ? 1 : 0;
      for (let i = 0; i < Math.min(limit, this.size); i++) {
        if (this.heldout[i] === want) w[i] = Math.pow(10, alpha * this.zipf[i]);
      }
      s = new WeightedSampler(w);
      this.samplers.set(key, s);
    }
    return s;
  }

  /** Indices of training words containing `gram` (cached). */
  wordsContaining(gram: string): number[] {
    let list = this.containing.get(gram);
    if (!list) {
      list = [];
      const lead = gram.startsWith(" ");
      const trail = gram.endsWith(" ");
      const core = gram.trim();
      for (let i = 0; i < this.size; i++) {
        if (this.heldout[i]) continue;
        const w = this.words[i];
        if (lead && trail ? w === core : lead ? w.startsWith(core) : trail ? w.endsWith(core) : w.includes(core)) {
          list.push(i);
        }
      }
      this.containing.set(gram, list);
    }
    return list;
  }
}
