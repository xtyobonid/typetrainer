import { Engine, isSeparator, type SpaceMode } from "./engine";
import { classifyError, handOf, type ErrorKind, type KeyGeometry } from "./keys";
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
  /** character that follows `ch` in the text ("" at the end of the round) */
  next: string;
  ok: boolean;
  typed: string;
  word: number;
  /** position in the word (word length = the separator after it) */
  pos: number;
  /** kind of slip, for errors */
  kind?: ErrorKind;
}

/** A capital or shifted symbol typed while a Shift key was held. */
export interface ShiftUse {
  /** which Shift was held ("B" = both) */
  side: "L" | "R" | "B";
  /** hand that types the shifted key (from the physical key code), null if unknown */
  hand: "L" | "R" | null;
  /** ms from pressing Shift to pressing the key */
  lead: number;
  ok: boolean;
}

/** [event index of the shifted key, Shift side, ms Shift was down before it] (v0.8+) */
export type ShiftPress = [number, "L" | "R" | "B", number];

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
  /** The word was left (separator) or completed; false for the word in progress when an aborted round stopped. */
  finished: boolean;
}

export interface Analysis {
  transitions: Transition[];
  /** hold time (keydown -> keyup) of typed characters, when captured */
  dwells: number[];
  attempts: Attempt[];
  words: WordResult[];
  summary: RoundSummary;
  /** active time spent on mistakes: wrong keys, backspaces and getting back into the flow */
  lostMs: number;
  shifts: ShiftUse[];
}

export interface Layout {
  /** separator after each word: " " (default) or "\n" */
  seps?: string[];
  mode?: SpaceMode;
  /** key-release times parallel to events (-1 = unknown) */
  ups?: number[];
  /** physical key code per event ("" = unknown), v0.8+ */
  codes?: string[];
  /** Shift presses behind shifted keys, v0.8+ */
  shifts?: ShiftPress[];
  /** keyboard layout geometry for neighbour-key slips (default QWERTY) */
  keyboard?: KeyGeometry;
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
  /** a pause >= AFK_MS happened while this word was in progress */
  const afk = new Array<boolean>(n).fill(false);
  let afkTotal = 0;
  let lastT: number | null = null;
  // Key releases of the last keys often arrive after the round has already ended,
  // and the missing ones are disproportionately rollovers; ignore them all so
  // the rollover rate is not biased downward.
  const tailStart = events.length - 2;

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
  let lostMs = 0;
  let recovering = false;
  const okAt = new Array<boolean>(events.length).fill(false);

  const ctx = (wi: number, pos: number): [string, string] => {
    const w = words[wi];
    const before = (pos > 0 ? w.slice(0, pos) : "");
    const prevWord = wi > 0 ? words[wi - 1] : "";
    const stream = (prevWord ? prevWord + sep(wi - 1) : " ") + before;
    const p = stream[stream.length - 1] ?? " ";
    const p2 = stream[stream.length - 2] ?? " ";
    return [p2, p];
  };
  /** the character after position `pos` of word `wi` in the text stream */
  const nextChar = (wi: number, pos: number): string => {
    const w = words[wi];
    if (pos < w.length - 1) return w[pos + 1];
    if (pos === w.length - 1) return wi < n - 1 ? sep(wi) : "";
    return words[wi + 1]?.[0] ?? "";
  };

  for (let ei = 0; ei < events.length; ei++) {
    const [t, k] = events[ei];
    if (eng.done) break;
    const wi = eng.index;
    const w = words[wi];
    const typedBefore = eng.typed[wi];
    const pos = typedBefore.length;
    const prefixOk = w.startsWith(typedBefore);
    const gap = lastT === null ? 0 : t - lastT;
    if (lastT !== null && t - lastT >= AFK_MS) {
      afkTotal += t - lastT;
      afk[wi] = true;
    }
    lastT = t;
    const lose = () => {
      if (gap > 0 && gap < AFK_MS) lostMs += gap;
    };

    if (k === BACKSPACE || k === CTRL_BACKSPACE) {
      if (eng.apply(k)) {
        backspaces++;
        // Backspacing on an empty word only moves back into the previous (wrong)
        // word: that is the word being corrected, not the untouched current one.
        corrections[typedBefore.length > 0 ? wi : eng.index]++;
      }
      lose();
      recovering = true;
      prev = null;
      continue;
    }
    if (isSeparator(k) && typedBefore === "") {
      prev = null; // ignored by the engine, but it breaks the timing chain
      continue;
    }
    if (k.length !== 1) continue;

    const expected = prefixOk ? (pos < w.length ? w[pos] : sep(wi)) : null;
    const ok = expected !== null && k === expected;
    okAt[ei] = ok;
    if (firstT[wi] === null) firstT[wi] = t;
    // Lost time: every wrong key, every backspace, and the first correct key after them.
    if (!ok || recovering) lose();
    recovering = !ok;

    if (expected !== null) {
      const key = `${wi}:${pos}`;
      if (!attempted.has(key)) {
        attempted.add(key);
        const [p2, p] = ctx(wi, pos);
        const next = nextChar(wi, pos);
        attempts.push({ prev2: p2, prev: p, ch: expected, next, ok, typed: k, word: wi, pos, ...(ok ? {} : { kind: classifyError(expected, k, p, next, layout.keyboard) }) });
      }
    }
    if (!ok) errors[wi]++;

    if (ok && prev && prev.ok) {
      const iki = t - prev.t;
      if (iki > 0 && iki < AFK_MS) {
        const [p2, p] = ctx(wi, pos);
        const pu = ei >= tailStart ? null : upAt(prev.idx);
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
    const u = ei >= tailStart ? null : upAt(ei);
    if (u !== null && u - t > 0 && u - t < 1000) dwells.push(u - t);
  }

  const results: WordResult[] = words.map((word, i) => {
    const typed = eng.typed[i];
    const correct = typed === word;
    const clean = correct && errors[i] === 0 && corrections[i] === 0;
    let msPerKey: number | null = null;
    const e = endT[i];
    if (clean && e !== null && !afk[i]) {
      const s = startT[i];
      // keystrokes spanned: letters (+ trailing space if the word was ended by space)
      const keys = word.length + (endBySpace[i] ? 1 : 0);
      if (s !== null) {
        msPerKey = (e - s) / keys;
      } else if (firstT[i] !== null && keys > 1) {
        msPerKey = (e - firstT[i]!) / (keys - 1);
      }
      if (msPerKey !== null && !(msPerKey > 0)) msPerKey = null;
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
      finished: i < eng.index || (eng.done && i === eng.index),
    };
  });

  const lastTyped = results.reduce((acc, r, i) => (r.typed !== "" ? i : acc), -1);
  let correctChars = 0;
  results.forEach((r, i) => {
    if (r.correct) correctChars += r.word.length + (i < lastTyped ? 1 : 0);
  });
  // Active typing time: long pauses (looked away, interrupted) are excluded.
  const durationMs = events.length > 1 ? events[events.length - 1][0] - events[0][0] - afkTotal : 0;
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
  const shifts: ShiftUse[] = [];
  for (const [ei, side, lead] of layout.shifts ?? []) {
    if (ei < 0 || ei >= events.length || !(lead >= 0)) continue;
    shifts.push({ side, hand: handOf(layout.codes?.[ei]), lead, ok: okAt[ei] });
  }
  return { transitions, dwells, attempts, words: results, summary, lostMs, shifts };
}
