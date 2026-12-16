import { KeyGeometry, LAYOUTS, matchPreset, presetMap, QWERTY } from "./core/keys";
import { DEFAULT_KEYS, type KeyBinds } from "./ui/keybinds";

export type Level = "off" | "less" | "normal" | "more";
export const LEVEL_FACTOR: Record<Level, number> = { off: 0, less: 0.4, normal: 1, more: 2 };

export type CodeLang = "js" | "py" | "misc";
export const CODE_LANGS: Record<CodeLang, string> = { js: "JavaScript / TypeScript", py: "Python", misc: "shell & SQL one-liners" };

export type VocabRange = "everyday" | "standard" | "wide";
export const VOCAB_RANGE: Record<VocabRange, string> = {
  everyday: "everyday (5,000 most common words)",
  standard: "standard",
  wide: "wide (more rare words)",
};

export interface ThemeSettings {
  preset: string;
  /** per-colour overrides on top of the preset */
  custom: Record<string, string>;
}

export interface UiSettings {
  /** one-line description of each round */
  captions: boolean;
  /** subtle marks under target sequences in untyped text */
  highlight: boolean;
  /** occasional between-round cards */
  cards: boolean;
  /** minutes of typing between rotation cards */
  cardMinutes: number;
  /** projected speed: shown after each round, also before practice rounds, or not at all */
  projection: "after" | "before" | "off";
  /** what space/Enter do before a word is complete */
  spaceMode: "strict" | "skip";
  /** how often each kind of round appears, relative to the training policy */
  kinds: { words: Level; prose: Level; code: Level; drill: Level };
  /** languages for generated code rounds */
  codeLangs: CodeLang[];
  /** vocabulary of word rounds */
  vocab: VocabRange;
  /** share of prose rounds taken from your own texts (when you have added some) */
  customShare: number;
  theme: ThemeSettings;
  keys: KeyBinds;
  /** keyboard layout: "auto" (ask the browser), or a preset name from LAYOUTS */
  layout: string;
  /** last layout reported by the browser (code -> character) */
  detectedLayout?: Record<string, string>;
}

export const DEFAULT_UI: UiSettings = {
  captions: true,
  highlight: true,
  cards: true,
  cardMinutes: 3,
  projection: "after",
  spaceMode: "strict",
  kinds: { words: "normal", prose: "normal", code: "normal", drill: "normal" },
  codeLangs: ["js", "py", "misc"],
  vocab: "standard",
  customShare: 0.5,
  theme: { preset: "serika dark", custom: {} },
  keys: { ...DEFAULT_KEYS },
  layout: "auto",
};

const LEVELS: Level[] = ["off", "less", "normal", "more"];

/** Fill in defaults and migrate settings saved by older versions. */
export function migrateUi(stored: unknown): UiSettings {
  const s = (stored && typeof stored === "object" ? stored : {}) as Partial<UiSettings> & { codeRounds?: "normal" | "less" | "off" };
  const kinds = { ...DEFAULT_UI.kinds, ...(s.kinds ?? {}) };
  if (!s.kinds && s.codeRounds) kinds.code = s.codeRounds; // v0.7 setting
  for (const k of Object.keys(kinds) as (keyof typeof kinds)[]) if (!LEVELS.includes(kinds[k])) kinds[k] = "normal";
  if (kinds.words === "off" && kinds.prose === "off" && kinds.code === "off") kinds.words = "normal";
  const codeLangs = (s.codeLangs ?? DEFAULT_UI.codeLangs).filter((l): l is CodeLang => l in CODE_LANGS);
  const { codeRounds: _legacy, cardEvery: _rounds, ...rest } = s as typeof s & { cardEvery?: number };
  return {
    ...DEFAULT_UI,
    ...rest,
    kinds,
    codeLangs: codeLangs.length ? codeLangs : [...DEFAULT_UI.codeLangs],
    vocab: s.vocab && s.vocab in VOCAB_RANGE ? s.vocab : "standard",
    cardMinutes: Math.max(1, Math.min(30, Number(s.cardMinutes) || DEFAULT_UI.cardMinutes)),
    projection: s.projection === "before" || s.projection === "off" ? s.projection : "after",
    customShare: Math.max(0, Math.min(1, s.customShare ?? DEFAULT_UI.customShare)),
    theme: { ...DEFAULT_UI.theme, ...(s.theme ?? {}), custom: { ...(s.theme?.custom ?? {}) } },
    keys: { ...DEFAULT_KEYS, ...(s.keys ?? {}) },
    layout: s.layout === "auto" || (s.layout && s.layout in LAYOUTS) ? s.layout : "auto",
  };
}

/** Geometry for the configured layout (auto: the detected map, else QWERTY). */
export function keyGeometry(ui: Pick<UiSettings, "layout" | "detectedLayout">): KeyGeometry {
  if (ui.layout !== "auto") return new KeyGeometry(presetMap(ui.layout));
  return ui.detectedLayout ? new KeyGeometry(ui.detectedLayout) : QWERTY;
}

/** Human-readable name of the layout in use. */
export function layoutName(ui: Pick<UiSettings, "layout" | "detectedLayout">): string {
  if (ui.layout !== "auto") return ui.layout;
  if (!ui.detectedLayout) return "auto (not reported by this browser: assuming qwerty)";
  return `auto (${matchPreset(ui.detectedLayout) ?? "custom layout"})`;
}
