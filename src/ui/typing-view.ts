import { focusMask } from "../coach/insights";
import { Engine } from "../core/engine";
import { BACKSPACE, CTRL_BACKSPACE, type Capture, type KeyEvent, type RoundSpec } from "../core/types";
import { matchKey, type KeyBinds } from "./keybinds";

/** keys swallowed after a round ends (see lockUntil) */
export const END_LOCK_MS = 400;

export interface TypingCallbacks {
  onStart(): void;
  onComplete(spec: RoundSpec, cap: Capture): void;
  onSkip(spec: RoundSpec, cap: Capture): void;
  /** start the same round over (the partial attempt is still kept) */
  onRestart(spec: RoundSpec, cap: Capture): void;
  onEscape(): void;
}

const VISIBLE_LINES = 3;

export class TypingView {
  private spec!: RoundSpec;
  private engine!: Engine;
  private events: KeyEvent[] = [];
  /** key-release time for each event (same index), -1 until released */
  private ups: number[] = [];
  /** physical key of each event */
  private codes: string[] = [];
  /** Shift presses behind shifted keys */
  private shifts: Capture["shifts"] = [];
  /** Shift keys currently held: code -> keydown timeStamp */
  private shiftDown = new Map<string, number>();
  /** physical key (e.code) -> index of its pending keydown event */
  private down = new Map<string, number>();
  private t0: number | null = null;
  private wordEls: HTMLElement[] = [];
  private scroll = 0;
  private lineH = 0;
  private idleTimer = 0;
  private active = true;
  /**
   * Typing keys are ignored until this time after a round ends, so a key already on its
   * way (an extra letter, a space) doesn't start the next round with a typo. On real
   * data no deliberate first key came sooner than ~680 ms after the previous round.
   */
  private lockUntil = 0;
  private masks: boolean[][] = [];

  constructor(
    private wrapper: HTMLElement,
    private wordsEl: HTMLElement,
    private caret: HTMLElement,
    private cb: TypingCallbacks,
    private keys: () => KeyBinds,
  ) {
    window.addEventListener("keydown", (e) => this.onKey(e));
    // Key releases give hold time and rollover (pressing the next key before releasing this one).
    window.addEventListener("keyup", (e) => {
      this.shiftDown.delete(e.code);
      const i = this.down.get(e.code);
      if (i === undefined || this.t0 === null) return;
      this.down.delete(e.code);
      this.ups[i] = Math.round((e.timeStamp - this.t0) * 10) / 10;
    });
    // A Shift released while the window was unfocused never reports a keyup.
    window.addEventListener("blur", () => this.shiftDown.clear());
    window.addEventListener("resize", () => this.layout());
  }

  setActive(active: boolean): void {
    this.active = active;
  }

  get inProgress(): boolean {
    return this.t0 !== null;
  }

  load(spec: RoundSpec, highlight = false): void {
    this.spec = spec;
    this.engine = new Engine(spec.words, spec.spaceMode ?? "skip");
    // Single letters would mark half the text; only mark real sequences.
    const marks = spec.targets.filter((g) => g.length >= 2);
    this.masks = highlight && spec.purpose === "practice" && marks.length ? spec.words.map((w) => focusMask(w, marks)) : [];
    this.events = [];
    this.ups = [];
    this.codes = [];
    this.shifts = [];
    this.down = new Map();
    this.t0 = null;
    this.scroll = 0;
    this.wordsEl.style.transform = "translateY(0)";
    this.wordsEl.replaceChildren(this.caret);
    this.wordEls = spec.words.map((_, i) => {
      if (i > 0 && spec.seps?.[i - 1] === "\n") {
        const br = document.createElement("div");
        br.className = "br";
        this.wordsEl.appendChild(br);
      }
      const el = document.createElement("div");
      el.className = spec.seps?.[i] === "\n" ? "word eol" : "word";
      const startsLine = i === 0 || spec.seps?.[i - 1] === "\n";
      // Editors auto-indent, so indentation is shown, not typed.
      if (startsLine && spec.indent?.[i]) el.style.marginLeft = `${spec.indent[i] * 2}ch`;
      this.renderWord(i, el, i === 0);
      this.wordsEl.appendChild(el);
      return el;
    });
    this.wrapper.classList.remove("fade-in");
    void this.wrapper.offsetWidth; // restart animation
    this.wrapper.classList.add("fade-in");
    this.layout();
    this.setBlink(true);
  }

  private layout(): void {
    const first = this.wordEls[0];
    if (!first) return;
    const cs = getComputedStyle(first);
    this.lineH = first.offsetHeight + parseFloat(cs.marginTop) + parseFloat(cs.marginBottom);
    this.wrapper.style.height = `${this.lineH * VISIBLE_LINES}px`;
    this.update(true);
  }

  private renderWord(wi: number, el: HTMLElement, current: boolean): void {
    const target = this.spec.words[wi];
    const typed = this.engine.typed[wi];
    const mask = this.masks[wi];
    const frag = document.createDocumentFragment();
    const len = Math.max(target.length, typed.length);
    for (let i = 0; i < len; i++) {
      const s = document.createElement("span");
      if (i >= target.length) {
        s.className = "letter extra";
        s.textContent = typed[i];
      } else {
        s.textContent = target[i];
        if (i < typed.length) s.className = typed[i] === target[i] ? "letter correct" : "letter incorrect";
        else s.className = mask?.[i] ? "letter focus" : "letter";
      }
      frag.appendChild(s);
    }
    el.replaceChildren(frag);
    el.classList.toggle("active", current);
  }

  private markDone(i: number): void {
    const el = this.wordEls[i];
    const typed = this.engine.typed[i];
    el.classList.toggle("error", typed !== this.spec.words[i]);
    el.classList.toggle("typed", true);
  }

  private update(instant = false): void {
    const i = this.engine.index;
    const wordEl = this.wordEls[i];
    if (!wordEl) return;
    const typedLen = this.engine.typed[i].length;
    const letters = wordEl.children as HTMLCollectionOf<HTMLElement>;
    let x: number;
    if (typedLen < letters.length) x = wordEl.offsetLeft + letters[typedLen].offsetLeft;
    else {
      const last = letters[letters.length - 1];
      x = wordEl.offsetLeft + (last ? last.offsetLeft + last.offsetWidth : 0);
    }
    const y = wordEl.offsetTop;
    if (instant) this.caret.style.transition = "none";
    this.caret.style.transform = `translate(${x}px, ${y}px)`;
    if (instant) {
      void this.caret.offsetWidth;
      this.caret.style.transition = "";
    }
    // Keep the active line as the second visible line (Monkeytype-like).
    const top = wordEl.offsetTop - this.wordEls[0].offsetTop;
    const desired = Math.max(0, top - this.lineH);
    if (desired !== this.scroll) {
      this.scroll = desired;
      this.wordsEl.style.transform = `translateY(${-desired}px)`;
    }
  }

  private setBlink(on: boolean): void {
    this.caret.classList.toggle("blink", on);
  }

  private onKey(e: KeyboardEvent): void {
    if (e.key === "Shift") {
      if (!e.repeat) this.shiftDown.set(e.code, e.timeStamp);
      return;
    }
    const keys = this.keys();
    if (matchKey(e, keys.stats)) {
      e.preventDefault();
      this.cb.onEscape();
      return;
    }
    if (!this.active) return;
    if (matchKey(e, keys.skip)) {
      e.preventDefault();
      this.cb.onSkip(this.spec, this.capture());
      return;
    }
    if (matchKey(e, keys.restart)) {
      e.preventDefault();
      this.cb.onRestart(this.spec, this.capture());
      return;
    }
    let k: string | null = null;
    // AltGr (reported as Ctrl+Alt on Windows) produces @ { } [ ] \ | ~ on many European layouts.
    const altGr = e.getModifierState?.("AltGraph") ?? false;
    const plain = (!e.ctrlKey && !e.metaKey && !e.altKey) || altGr;
    if (e.key === "Backspace") k = (e.ctrlKey || e.altKey) && !altGr ? CTRL_BACKSPACE : BACKSPACE;
    else if (e.key === "Enter" && plain && !e.shiftKey) k = "\n";
    else if (e.key.length === 1 && plain) k = e.key;
    if (k === null) return;
    e.preventDefault();
    if (e.repeat && k !== BACKSPACE && k !== CTRL_BACKSPACE) return;
    if (e.timeStamp < this.lockUntil) return;

    const before = this.engine.index;
    const changed = this.engine.apply(k);
    if (this.t0 === null) {
      if (!changed) return; // leading space / backspace before starting
      this.t0 = e.timeStamp;
      this.cb.onStart();
    }
    this.events.push([Math.round((e.timeStamp - this.t0) * 10) / 10, k]);
    this.ups.push(-1);
    this.codes.push(e.code ?? "");
    this.down.set(e.code, this.events.length - 1);
    if (e.shiftKey && k.length === 1 && k !== " " && k !== "\n" && this.shiftDown.size) {
      const sides = [...this.shiftDown.keys()];
      const side = sides.length > 1 ? "B" : sides[0] === "ShiftRight" ? "R" : "L";
      const lead = e.timeStamp - Math.max(...this.shiftDown.values());
      this.shifts.push([this.events.length - 1, side, Math.round(lead * 10) / 10]);
    }
    if (!changed) return;

    const after = this.engine.index;
    if (after !== before) {
      this.renderWord(before, this.wordEls[before], false);
      if (after > before) this.markDone(before);
      else this.wordEls[after].classList.remove("error", "typed");
    }
    this.renderWord(after, this.wordEls[after], true);
    this.update();

    this.setBlink(false);
    clearTimeout(this.idleTimer);
    this.idleTimer = window.setTimeout(() => this.setBlink(true), 600);

    if (this.engine.done) {
      this.lockUntil = e.timeStamp + END_LOCK_MS;
      this.cb.onComplete(this.spec, this.capture());
    }
  }

  private capture(): Capture {
    return { events: this.events, ups: this.ups, codes: this.codes, shifts: this.shifts };
  }
}
