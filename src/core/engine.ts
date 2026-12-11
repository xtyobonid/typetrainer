import { BACKSPACE, CTRL_BACKSPACE } from "./types";

export const MAX_EXTRA = 10;

/**
 * How space/Enter behave before a word is fully typed.
 * - "skip":   jump to the next word (Monkeytype default). Used by rounds recorded before v0.4.
 * - "strict": the key is inserted as a wrong character, like in a real text editor; fix it
 *             with backspace. Only a separator typed at or past the word's end moves on.
 */
export type SpaceMode = "skip" | "strict";

export const isSeparator = (k: string) => k === " " || k === "\n";

/**
 * Monkeytype-style word typing state machine. Pure and deterministic: the live UI
 * and the offline analysis replay feed the same key stream through it, so all
 * derived statistics can be recomputed from the raw keystroke log at any time.
 * Space and Enter both end a word; which one was *expected* is the analysis' concern.
 */
export class Engine {
  readonly words: string[];
  readonly typed: string[];
  index = 0;
  done = false;

  constructor(words: string[], readonly mode: SpaceMode = "skip") {
    this.words = words;
    this.typed = words.map(() => "");
  }

  get current(): string {
    return this.typed[this.index];
  }

  /** Returns false when the key had no effect. */
  apply(k: string): boolean {
    if (this.done) return false;
    const i = this.index;
    if (isSeparator(k)) {
      // A separator on an empty word is always ignored (double space, stray space after a round).
      if (this.typed[i] === "") return false;
      if (this.mode === "strict" && this.typed[i].length < this.words[i].length) {
        this.typed[i] += k;
        return true;
      }
      if (i === this.words.length - 1) {
        this.done = true;
      } else {
        this.index++;
      }
      return true;
    }
    if (k === BACKSPACE || k === CTRL_BACKSPACE) {
      if (this.typed[i].length > 0) {
        this.typed[i] = k === BACKSPACE ? this.typed[i].slice(0, -1) : "";
        return true;
      }
      if (i > 0 && this.typed[i - 1] !== this.words[i - 1]) {
        this.index--;
        if (k === CTRL_BACKSPACE) this.typed[this.index] = "";
        return true;
      }
      return false;
    }
    if (k.length !== 1) return false;
    if (this.typed[i].length >= this.words[i].length + MAX_EXTRA) return false;
    this.typed[i] += k;
    if (i === this.words.length - 1 && this.typed[i] === this.words[i]) this.done = true;
    return true;
  }
}
