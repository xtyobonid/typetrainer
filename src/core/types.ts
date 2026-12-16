/** A single raw keystroke: [ms since the round's first keystroke, key]. */
export type KeyEvent = [t: number, k: string];

export const BACKSPACE = "Backspace";
export const CTRL_BACKSPACE = "CtrlBackspace";

export type RoundKind = "words" | "prose" | "code" | "drill";
export type Purpose = "practice" | "assess-words" | "assess-prose";
export type Source = "natural" | "targeted" | "review" | "explore" | "prose" | "code" | "heldout" | "ai" | "custom" | "drill";

export interface RoundSpec {
  kind: RoundKind;
  purpose: Purpose;
  words: string[];
  /** Why each word was chosen (parallel to `words`). */
  sources: Source[];
  /** n-grams / symbols this round was built to target. */
  targets: string[];
  policyId: string;
  /** for AI-written passages: chat, email, code, ... */
  register?: string;
  /** separator after each word (" " or "\n"); default all spaces */
  seps?: string[];
  /** indentation level of each word's line (only meaningful for a line's first word) */
  indent?: number[];
  /** Engine behaviour the round is typed with; absent = "skip" (pre-v0.4 rounds). */
  spaceMode?: "skip" | "strict";
  /** AI experiment arm of the week this round was typed in (absent = experiment not running) */
  aiArm?: "on" | "off";
  /** benchmarks: the day they were generated for */
  forDate?: string;
  /**
   * Drill rounds: the stuck words considered, with their stats at the time.
   * "drill" words were practised, "control" words were left out on purpose
   * (stable hash), so later rounds can show whether drilling helped.
   */
  drill?: DrillItem[];
}

export interface DrillItem {
  word: string;
  arm: "drill" | "control";
  /** word's ln ms/key (null if never typed cleanly), error rate and times typed when chosen */
  m: number | null;
  e: number;
  a: number;
  /** the part of the word that trips the user up */
  spot?: string;
}

export interface RoundSummary {
  wpm: number;
  raw: number;
  acc: number;
  durationMs: number;
  keystrokes: number;
  errors: number;
  corrections: number;
  hesitations: number;
  wordsTyped: number;
  wordsCorrect: number;
}

/**
 * Expected speed for a round, computed before it is folded into the model from
 * only the text, the model as it was before the round, and the start time: no
 * keystroke of the round itself is used. v0.8+
 */
export interface Projection {
  /** projection model version */
  v: number;
  /** projected net and raw WPM, with 80% ranges */
  wpm: number;
  lo: number;
  hi: number;
  raw: number;
  rawLo: number;
  rawHi: number;
  /** passage-difficulty estimate (sequence model only, before the correction for time/session/form) */
  base: number;
  baseRaw: number;
  /** characters of the passage */
  chars: number;
  /** first-try errors the sequence model expects (before calibration) */
  err: number;
  /** inputs of the correction model */
  x: number[];
  /** completed rounds the correction model had learned from */
  n: number;
}

export interface RoundRecord extends RoundSpec {
  id?: number;
  /** Wall-clock start (ms epoch). */
  ts: number;
  /** Local calendar day, YYYY-MM-DD. */
  date: string;
  events: KeyEvent[];
  /** key-release time per event (same index, ms since first keystroke; -1 = not captured). v0.6+ */
  ups?: number[];
  /** physical key (KeyboardEvent.code) per event, "" = unknown. v0.8+ */
  codes?: string[];
  /** Shift presses behind capitals/shifted symbols: [event index, side, ms Shift led]. v0.8+ */
  shifts?: [number, "L" | "R" | "B", number][];
  aborted: boolean;
  summary: RoundSummary;
  /** Derived measurements frozen at record time (novel-word speed, pauses, ...). */
  metrics: Record<string, number>;
  /** practice word rounds: clean word timings for the matched unfamiliar-word penalty (v0.7.2+) */
  wordSamples?: [number, number, number, 0 | 1][];
  /** speed projected for this round before it counted (v0.8+) */
  projection?: Projection;
  appVersion: string;
}

export const APP_VERSION = "0.10.0";

/** Everything the typing view captured for one round. */
export interface Capture {
  events: KeyEvent[];
  ups: number[];
  codes: string[];
  shifts: [number, "L" | "R" | "B", number][];
}

export function localDate(ts = Date.now()): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
