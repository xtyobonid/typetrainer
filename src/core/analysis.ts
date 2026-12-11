import { Engine, isSeparator, type SpaceMode } from "./engine";
import { BACKSPACE, CTRL_BACKSPACE, type KeyEvent, type RoundSummary } from "./types";

/** Gaps longer than this are treated as pauses (looked away, stopped) and ignored. */
export const AFK_MS = 3000;

/** A clean (correct -> correct, no correction in between) inter-keystroke interval. */
export interface Transition {
  prev2: string;
  prev: string;
  ch: string;
  iki: number;
  word: number;
  /** Position of `ch` in the word; equals word length for the trailing space. */
  pos: number;
  /** ms the previous key was still held when this one went down (>0 = rollover); null if unknown */
  overlap: number | null;
}

/** First attempt at a target position whose preceding text was correct. */
export interface Attempt {
  prev2: string;
  prev: string;
  ch: string;
  ok: boolean;
  typed: string;
  word: number;
}

export interface WordResult {
  word: string;
  typed: string;
  correct: boolean;
  /** Correct and typed without any error or correction. */
  clean: boolean;
  errors: number;
  corrections: number;
  /** Space -> first letter latency (word initiation), if clean. */
  initIki: number | null;
  /** Mean ms per keystroke across the word (clean words only). */
  msPerKey: number | null;
  maxIki: number;
}

export interface Analysis {
  transitions: Transition[];
  /** hold time (keydown -> keyup) of typed characters, when captured */
  dwells: number[];
  attempts: Attempt[];
  words: WordResult[];
  summary: RoundSummary;
}

export interface Layout {
  /** separator after each word: " " (default) or "\n" */
  seps?: string[];
  mode?: SpaceMode;
  /** key-release times parallel to events (-1 = unknown) */
  ups?: number[];
}

export function analyze(words: string[], events: KeyEvent[], hesitationMs = 400, layout: Layout = {}): Analysis {
  const eng = new Engine(words, layout.mode ?? "skip");
  const sep = (i: number) => layout.seps?.[i] ?? " ";
  const transitions: Transition[] = [];
  const attempts: Attempt[] = [];
  const attempted = new Set<string>();
  const n = words.length;
  const errors = new Array<number>(n).fill(0);
  const corrections = new Array<number>(n).fill(0);
  const firstT = new Array<number | null>(n).fill(null);
  const startT = new Array<number | null>(n).fill(null);
  const endT = new Array<number | null>(n).fill(null);
  const initIki = new Array<number | null>(n).fill(null);
  const maxIki = new Array<number>(n).fill(0);
  const endBySpace = new Array<boolean>(n).fill(false);

  let prev: { t: number; ok: boolean; idx: number } | null = null;
  const dwells: number[] = [];
  const upAt = (i: number) => {
    const u = layout.ups?.[i];
    return u !== undefined && u >= 0 ? u : null;
  };
  let keystrokes = 0;
  let okKeys = 0;
  let backspaces = 0;
  let hesitations = 0;

  const ctx = (wi: number, pos: number): [string, string] => {
    const w = words[wi];
    const before = (pos > 0 ? w.slice(0, pos) : "");
    const prevWord = wi > 0 ? words[wi - 1] : "";
    const stream = (prevWord ? prevWord + sep(wi - 1) : " ") + before;
    const p = stream[stream.length - 1] ?? " ";
    const p2 = stream[stream.length - 2] ?? " ";
    return [p2, p];
  };

  for (let ei = 0; ei < events.length; ei++) {
    const [t, k] = events[ei];
    if (eng.done) break;
    const wi = eng.index;
    const w = words[wi];
    const typedBefore = eng.typed[wi];
    const pos = typedBefore.length;
    const prefixOk = w.startsWith(typedBefore);

    if (k === BACKSPACE || k === CTRL_BACKSPACE) {
      if (eng.apply(k)) {
        backspaces++;
        corrections[wi]++;
        if (eng.index !== wi) corrections[eng.index]++;
      }
      prev = null;
      continue;
    }
    if (isSeparator(k) && typedBefore === "") continue; // ignored by engine
    if (k.length !== 1) continue;

    const expected = prefixOk ? (pos < w.length ? w[pos] : sep(wi)) : null;
    const ok = expected !== null && k === expected;
    if (firstT[wi] === null) firstT[wi] = t;

    if (expected !== null) {
      const key = `${wi}:${pos}`;
      if (!attempted.has(key)) {
        attempted.add(key);
        const [p2, p] = ctx(wi, pos);
        attempts.push({ prev2: p2, prev: p, ch: expected, ok, typed: k, word: wi });
      }
    }
    if (!ok) errors[wi]++;

    if (ok && prev && prev.ok) {
      const iki = t - prev.t;
      if (iki > 0 && iki < AFK_MS) {
        const [p2, p] = ctx(wi, pos);
        const pu = upAt(prev.idx);
        transitions.push({ prev2: p2, prev: p, ch: expected!, iki, word: wi, pos, overlap: pu === null ? null : pu - t });
        if (iki > hesitationMs) hesitations++;
        if (pos === 0) initIki[wi] = iki;
        if (iki > maxIki[wi]) maxIki[wi] = iki;
      }
    }

    keystrokes++;
    if (ok) okKeys++;
    eng.apply(k);
    if (isSeparator(k) && (eng.index !== wi || eng.done)) {
      endT[wi] = t;
      endBySpace[wi] = true;
      if (!eng.done) startT[eng.index] = t;
    } else if (eng.done) {
      endT[wi] = t;
    }
    prev = { t, ok, idx: ei };
    const u = upAt(ei);
    if (u !== null && u - t > 0 && u - t < 1000) dwells.push(u - t);
  }

  const results: WordResult[] = words.map((word, i) => {
    const typed = eng.typed[i];
    const correct = typed === word;
    const clean = correct && errors[i] === 0 && corrections[i] === 0;
    let msPerKey: number | null = null;
    const e = endT[i];
    if (clean && e !== null) {
      const s = startT[i];
      // keystrokes spanned: letters (+ trailing space if the word was ended by space)
      const keys = word.length + (endBySpace[i] ? 1 : 0);
      if (s !== null) {
        msPerKey = (e - s) / keys;
      } else if (firstT[i] !== null && keys > 1) {
        msPerKey = (e - firstT[i]!) / (keys - 1);
      }
      if (msPerKey !== null && msPerKey * (word.length + 1) > AFK_MS * 2) msPerKey = null;
    }
    return {
      word,
      typed,
      correct,
      clean,
      errors: errors[i],
      corrections: corrections[i],
      initIki: clean ? initIki[i] : null,
      msPerKey,
      maxIki: maxIki[i],
    };
  });

  const lastTyped = results.reduce((acc, r, i) => (r.typed !== "" ? i : acc), -1);
  let correctChars = 0;
  results.forEach((r, i) => {
    if (r.correct) correctChars += r.word.length + (i < lastTyped ? 1 : 0);
  });
  const durationMs = events.length > 1 ? events[events.length - 1][0] - events[0][0] : 0;
  const minutes = durationMs / 60000;
  const summary: RoundSummary = {
    wpm: minutes > 0 ? correctChars / 5 / minutes : 0,
    raw: minutes > 0 ? keystrokes / 5 / minutes : 0,
    acc: keystrokes > 0 ? okKeys / keystrokes : 1,
    durationMs,
    keystrokes,
    errors: keystrokes - okKeys,
    corrections: backspaces,
    hesitations,
    wordsTyped: results.filter((r) => r.typed !== "").length,
    wordsCorrect: results.filter((r) => r.correct).length,
  };
  return { transitions, dwells, attempts, words: results, summary };
}
