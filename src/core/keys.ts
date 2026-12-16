/**
 * Keyboard geometry used for diagnostics only (never for scoring rounds).
 * Neighbour-key slips depend on the layout (which character sits on which
 * physical key); hand analysis uses the physical key code (KeyboardEvent.code),
 * which does not depend on the layout.
 */

/** Physical keys of the main block, row by row (ANSI/ISO positions). */
export const CODE_ROWS: string[][] = [
  ["Backquote", ...Array.from({ length: 10 }, (_, i) => `Digit${(i + 1) % 10}`), "Minus", "Equal"],
  [..."QWERTYUIOP"].map((c) => `Key${c}`).concat(["BracketLeft", "BracketRight"]),
  [..."ASDFGHJKL"].map((c) => `Key${c}`).concat(["Semicolon", "Quote"]),
  [..."ZXCVBNM"].map((c) => `Key${c}`).concat(["Comma", "Period", "Slash"]),
];
const CODE_POS = new Map<string, [number, number]>();
CODE_ROWS.forEach((row, y) => row.forEach((code, x) => CODE_POS.set(code, [y, x + y * 0.25])));

/** Unshifted characters of each layout, aligned with CODE_ROWS. */
export const LAYOUTS: Record<string, string[]> = {
  qwerty: ["`1234567890-=", "qwertyuiop[]", "asdfghjkl;'", "zxcvbnm,./"],
  qwertz: ["^1234567890ß´", "qwertzuiopü+", "asdfghjklöä", "yxcvbnm,.-"],
  azerty: ["²&é\"'(-è_çà)=", "azertyuiop^$", "qsdfghjklmù", "wxcvbn,;:!"],
  dvorak: ["`1234567890[]", "',.pyfgcrl/=", "aoeuidhtns-", ";qjkxbmwvz"],
  colemak: ["`1234567890-=", "qwfpgjluy;[]", "arstdhneio'", "zxcvbkm,./"],
  "colemak-dh": ["`1234567890-=", "qwfpbjluy;[]", "arstgmneio'", "zxcdvkh,./"],
};

/** code -> unshifted character */
export type CodeMap = Record<string, string>;

export function presetMap(name: string): CodeMap {
  const rows = LAYOUTS[name] ?? LAYOUTS.qwerty;
  const out: CodeMap = {};
  CODE_ROWS.forEach((codes, y) => codes.forEach((code, x) => rows[y][x] !== undefined && (out[code] = [...rows[y]][x])));
  return out;
}

/** Touch-typing finger per physical key: 0–3 left pinky→index, 4–7 right index→pinky. */
const FINGER_OF_CODE: Record<string, number> = {};
(
  [
    ["Backquote Digit1 KeyQ KeyA KeyZ IntlBackslash", 0],
    ["Digit2 KeyW KeyS KeyX", 1],
    ["Digit3 KeyE KeyD KeyC", 2],
    ["Digit4 Digit5 KeyR KeyT KeyF KeyG KeyV KeyB", 3],
    ["Digit6 Digit7 KeyY KeyU KeyH KeyJ KeyN KeyM", 4],
    ["Digit8 KeyI KeyK Comma", 5],
    ["Digit9 KeyO KeyL Period", 6],
    ["Digit0 Minus Equal KeyP BracketLeft BracketRight Semicolon Quote Slash Backslash", 7],
  ] as const
).forEach(([codes, f]) => codes.split(" ").forEach((c) => (FINGER_OF_CODE[c] = f)));

export interface KeyPlace {
  row: number;
  col: number;
  finger: number;
}

/** Character -> position on the keyboard, for one layout. */
export class KeyGeometry {
  private pos = new Map<string, [number, number]>();
  private codeOf = new Map<string, string>();
  constructor(map: CodeMap) {
    for (const [code, ch] of Object.entries(map)) {
      const p = CODE_POS.get(code);
      if (p && ch && !this.pos.has(ch.toLowerCase())) {
        this.pos.set(ch.toLowerCase(), p);
        this.codeOf.set(ch.toLowerCase(), code);
      }
    }
  }
  /** Physical key that types a character on this layout ("Space"/"Enter" for separators), or null. */
  code(c: string): string | null {
    if (c === " ") return "Space";
    if (c === "\n") return "Enter";
    return this.codeOf.get(this.base(c)) ?? null;
  }
  /** Row, column and touch-typing finger of the key that types `c`, or null (space, unknown). */
  place(c: string): KeyPlace | null {
    const code = this.codeOf.get(this.base(c));
    const p = code ? CODE_POS.get(code) : undefined;
    const f = code ? FINGER_OF_CODE[code] : undefined;
    return p && f !== undefined ? { row: p[0], col: p[1], finger: f } : null;
  }
  /** On US-style layouts, shifted symbols are known; elsewhere only letters fold case. */
  private base(c: string): string {
    const lower = c.toLowerCase();
    if (this.pos.has(lower)) return lower;
    const us = SHIFTED[c];
    return us && this.pos.has(us) ? us : lower;
  }
  adjacent(a: string, b: string): boolean {
    const p = this.pos.get(this.base(a));
    const q = this.pos.get(this.base(b));
    if (!p || !q || this.base(a) === this.base(b)) return false;
    return Math.abs(p[0] - q[0]) <= 1 && Math.abs(p[1] - q[1]) <= 1.3;
  }
  /** Same key apart from Shift (a/A, and 9/( on US-style layouts). */
  shiftOnly(expected: string, typed: string): boolean {
    return expected !== typed && this.base(expected) === this.base(typed) && this.pos.has(this.base(expected));
  }
}

const SHIFTED: Record<string, string> = {
  "!": "1", "@": "2", "#": "3", $: "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0", _: "-", "+": "=",
  "{": "[", "}": "]", ":": ";", '"': "'", "<": ",", ">": ".", "?": "/", "~": "`",
};

export const QWERTY = new KeyGeometry(presetMap("qwerty"));

/** Physically neighbouring keys (case/shift ignored). */
export function adjacentKeys(a: string, b: string, g: KeyGeometry = QWERTY): boolean {
  return g.adjacent(a, b);
}

/** Same character apart from Shift. */
export function shiftOnly(expected: string, typed: string, g: KeyGeometry = QWERTY): boolean {
  return g.shiftOnly(expected, typed);
}

/** Best-matching preset for a detected layout map (by letter positions), or null. */
export function matchPreset(map: CodeMap): string | null {
  let best: string | null = null;
  let bestScore = 0;
  for (const name of Object.keys(LAYOUTS)) {
    const p = presetMap(name);
    const codes = Object.keys(p).filter((c) => c.startsWith("Key"));
    const same = codes.filter((c) => (map[c] ?? "").toLowerCase() === p[c]).length / codes.length;
    if (same > bestScore) [best, bestScore] = [name, same];
  }
  return bestScore >= 0.96 ? best : null;
}

/** The OS keyboard layout as reported by the browser (Chromium only), or null. */
export async function detectLayout(): Promise<CodeMap | null> {
  const kb = (globalThis.navigator as unknown as { keyboard?: { getLayoutMap?: () => Promise<Map<string, string>> } } | undefined)?.keyboard;
  if (!kb?.getLayoutMap) return null;
  try {
    const m = await kb.getLayoutMap();
    const out: CodeMap = {};
    m.forEach((ch, code) => {
      if (CODE_POS.has(code)) out[code] = ch;
    });
    return Object.keys(out).filter((c) => c.startsWith("Key")).length >= 20 ? out : null;
  } catch {
    return null;
  }
}

const LEFT_CODES = new Set([
  "Backquote", "Digit1", "Digit2", "Digit3", "Digit4", "Digit5",
  "KeyQ", "KeyW", "KeyE", "KeyR", "KeyT", "KeyA", "KeyS", "KeyD", "KeyF", "KeyG", "KeyZ", "KeyX", "KeyC", "KeyV", "KeyB", "IntlBackslash",
]);

/** Hand that normally types a physical key in touch typing (null = unknown / thumb). */
export function handOf(code: string | undefined): "L" | "R" | null {
  if (!code || code === "Space" || code === "Enter" || code.startsWith("Shift") || code.startsWith("Numpad")) return null;
  if (LEFT_CODES.has(code)) return "L";
  if (/^(Key[A-Z]|Digit\d|Minus|Equal|Bracket|Backslash|Semicolon|Quote|Comma|Period|Slash)/.test(code)) return "R";
  return null;
}

export type ErrorKind = "anticipation" | "early-sep" | "overrun" | "double" | "adjacent" | "shift" | "other";

/** Fingers of standard touch typing: left/right pinky, ring, middle, index, and thumbs. */
export const FINGERS = ["LP", "LR", "LM", "LI", "RI", "RM", "RR", "RP", "T"] as const;
export type Finger = (typeof FINGERS)[number];
/** finger per column of CODE_ROWS (the number row is shifted one column right of the letter rows) */
const COL_FINGER: Finger[] = ["LP", "LR", "LM", "LI", "LI", "RI", "RI", "RM", "RR", "RP", "RP", "RP", "RP"];

/**
 * Finger that types a physical key under standard touch-typing fingering. Many
 * fast typists deviate from it, so per-finger results are approximate.
 */
export function fingerOf(code: string | null | undefined): Finger | null {
  if (!code) return null;
  if (code === "Space") return "T";
  if (code === "Enter" || code === "Backslash") return "RP";
  if (code === "IntlBackslash") return "LP";
  for (let y = 0; y < CODE_ROWS.length; y++) {
    const x = CODE_ROWS[y].indexOf(code);
    if (x >= 0) return y === 0 ? (x <= 1 ? "LP" : COL_FINGER[x - 1]) : COL_FINGER[x];
  }
  return null;
}

export const ERROR_LABEL: Record<ErrorKind, string> = {
  anticipation: "typed the next letter too early",
  "early-sep": "space/enter before the word was finished",
  overrun: "kept typing past the end of the word",
  double: "repeated the previous key",
  adjacent: "hit a neighbouring key",
  shift: "wrong case (Shift timing)",
  other: "other substitution",
};

/**
 * What kind of slip a first-attempt error was. `next` is the character that
 * followed the expected one in the text ("" at the end of the round).
 */
export function classifyError(expected: string, typed: string, prev: string, next: string, g: KeyGeometry = QWERTY): ErrorKind {
  const sep = (c: string) => c === " " || c === "\n";
  if (g.shiftOnly(expected, typed)) return "shift";
  if (typed === next && next !== "") return sep(typed) ? "early-sep" : "anticipation";
  if (sep(typed)) return "early-sep";
  if (sep(expected)) return "overrun";
  if (typed === prev && !sep(prev)) return "double";
  if (g.adjacent(expected, typed)) return "adjacent";
  return "other";
}
