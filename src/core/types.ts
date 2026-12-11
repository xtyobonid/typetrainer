/** A single raw keystroke: [ms since the round's first keystroke, key]. */
export type KeyEvent = [t: number, k: string];

export const BACKSPACE = "Backspace";
export const CTRL_BACKSPACE = "CtrlBackspace";

export type RoundKind = "words" | "prose" | "code";
export type Purpose = "practice" | "assess-words" | "assess-prose";
export type Source = "natural" | "targeted" | "review" | "explore" | "prose" | "code" | "heldout" | "ai";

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

export interface RoundRecord extends RoundSpec {
  id?: number;
  /** Wall-clock start (ms epoch). */
  ts: number;
  /** Local calendar day, YYYY-MM-DD. */
  date: string;
  events: KeyEvent[];
  /** key-release time per event (same index, ms since first keystroke; -1 = not captured). v0.6+ */
  ups?: number[];
  aborted: boolean;
  summary: RoundSummary;
  /** Derived measurements frozen at record time (novel-word speed, pauses, ...). */
  metrics: Record<string, number>;
  /** practice word rounds: clean word timings for the matched unfamiliar-word penalty (v0.7.2+) */
  wordSamples?: [number, number, number, 0 | 1][];
  appVersion: string;
}

export const APP_VERSION = "0.7.2";

export function localDate(ts = Date.now()): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
