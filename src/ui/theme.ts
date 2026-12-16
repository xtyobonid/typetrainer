import type { ThemeSettings } from "../settings";

export const THEME_VARS = ["bg", "main", "caret", "sub", "sub-alt", "text", "error", "error-extra", "accent"] as const;
export type ThemeVar = (typeof THEME_VARS)[number];
export type Palette = Record<ThemeVar, string>;

export const VAR_LABEL: Record<ThemeVar, string> = {
  bg: "background",
  main: "accent",
  caret: "caret",
  sub: "untyped text",
  "sub-alt": "panels",
  text: "typed text",
  error: "errors",
  "error-extra": "extra letters",
  accent: "second chart colour",
};

export const THEMES: Record<string, Palette> = {
  "serika dark": { bg: "#323437", main: "#e2b714", caret: "#e2b714", sub: "#646669", "sub-alt": "#2c2e31", text: "#d1d0c5", error: "#ca4754", "error-extra": "#7e2a33", accent: "#7fb4ca" },
  carbon: { bg: "#313131", main: "#f66e0d", caret: "#f66e0d", sub: "#616161", "sub-alt": "#2b2b2b", text: "#f5e6c8", error: "#e72d2d", "error-extra": "#7b1e1e", accent: "#7fb4ca" },
  nord: { bg: "#2e3440", main: "#88c0d0", caret: "#d8dee9", sub: "#4c566a", "sub-alt": "#3b4252", text: "#eceff4", error: "#bf616a", "error-extra": "#793e44", accent: "#a3be8c" },
  night: { bg: "#282a36", main: "#bd93f9", caret: "#f8f8f2", sub: "#6272a4", "sub-alt": "#21222c", text: "#f8f8f2", error: "#ff5555", "error-extra": "#a83838", accent: "#8be9fd" },
  matcha: { bg: "#2a2d28", main: "#9ec27b", caret: "#9ec27b", sub: "#5f6658", "sub-alt": "#232521", text: "#dfe5d5", error: "#d96c5f", "error-extra": "#8a3f37", accent: "#e0c97f" },
  paper: { bg: "#eeeeee", main: "#444444", caret: "#444444", sub: "#b2b2b2", "sub-alt": "#dddddd", text: "#444444", error: "#d70000", "error-extra": "#923a3a", accent: "#3a7bd5" },
  "high contrast": { bg: "#000000", main: "#ffd400", caret: "#ffd400", sub: "#8a8a8a", "sub-alt": "#1a1a1a", text: "#ffffff", error: "#ff4040", "error-extra": "#b02020", accent: "#4fc3f7" },
};

export const DEFAULT_THEME = "serika dark";

const HEX = /^#[0-9a-f]{6}$/i;

export function palette(t: ThemeSettings): Palette {
  const base = THEMES[t.preset] ?? THEMES[DEFAULT_THEME];
  const out = { ...base };
  for (const v of THEME_VARS) if (HEX.test(t.custom[v] ?? "")) out[v] = t.custom[v];
  return out;
}

export function applyTheme(t: ThemeSettings, root: HTMLElement = document.documentElement): void {
  const p = palette(t);
  for (const v of THEME_VARS) root.style.setProperty(`--${v}`, p[v]);
  try {
    // Lets the next page load paint in the right colours before the database is open.
    localStorage.setItem("tt-theme", JSON.stringify(t));
  } catch {
    /* storage unavailable: the theme is still applied from settings after startup */
  }
}

/** Theme remembered from the last visit, applied before the app has loaded its settings. */
export function applyCachedTheme(): void {
  try {
    const t = JSON.parse(localStorage.getItem("tt-theme") ?? "null") as ThemeSettings | null;
    if (t && typeof t.preset === "string") applyTheme({ preset: t.preset, custom: t.custom ?? {} });
  } catch {
    /* ignore */
  }
}

/** Current value of a theme colour (for SVG charts, which need concrete colours). */
export function themeColor(v: ThemeVar): string {
  return getComputedStyle(document.documentElement).getPropertyValue(`--${v}`).trim() || THEMES[DEFAULT_THEME][v];
}
