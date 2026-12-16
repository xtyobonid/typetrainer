/** Remappable control keys. A binding is "[Ctrl+][Alt+][Shift+]<key>", e.g. "Tab", "Escape", "Ctrl+Enter". */
export interface KeyBinds {
  /** skip the current round */
  skip: string;
  /** start the current round over */
  restart: string;
  /** open/close the progress panel */
  stats: string;
}

export const DEFAULT_KEYS: KeyBinds = { skip: "Tab", restart: "Shift+Tab", stats: "Escape" };

export const KEY_LABEL: Record<keyof KeyBinds, string> = {
  skip: "skip round",
  restart: "restart round",
  stats: "open / close progress",
};

const MODS = ["Control", "Alt", "Shift", "Meta", "AltGraph", "CapsLock"];

function keyName(e: KeyboardEvent): string {
  if (e.key === " ") return "Space";
  return e.key.length === 1 ? e.key.toLowerCase() : e.key;
}

/** Binding string for a key press, or null for a lone modifier. */
export function comboOf(e: KeyboardEvent): string | null {
  if (MODS.includes(e.key)) return null;
  return [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Meta", keyName(e)].filter(Boolean).join("+");
}

export function matchKey(e: KeyboardEvent, binding: string): boolean {
  if (!binding) return false;
  const parts = binding.split("+");
  const key = parts.pop()!;
  const has = (m: string) => parts.includes(m);
  return (
    keyName(e).toLowerCase() === key.toLowerCase() &&
    e.ctrlKey === has("Ctrl") &&
    e.altKey === has("Alt") &&
    e.metaKey === has("Meta") &&
    e.shiftKey === has("Shift")
  );
}

/**
 * Why a binding can't be used, or null if it is fine. Keys that type text
 * (letters, space, Enter, Backspace without Ctrl/Alt) would break typing.
 */
export function bindingProblem(binding: string, others: string[]): string | null {
  const parts = binding.split("+");
  const key = parts.pop()!;
  const ctrlish = parts.includes("Ctrl") || parts.includes("Alt") || parts.includes("Meta");
  if (!ctrlish && (key.length === 1 || key === "Space" || key === "Enter" || key === "Backspace")) {
    return "that key types text; add Ctrl or Alt, or use Tab, Escape or a function key";
  }
  if ((parts.includes("Ctrl") || parts.includes("Alt")) && key === "Backspace") return "Ctrl/Alt+Backspace deletes a word";
  if (parts.includes("Ctrl") && parts.includes("Alt") && key.length === 1) return "Ctrl+Alt is AltGr on many layouts and types symbols";
  if (others.includes(binding)) return "already used for another action";
  return null;
}

/** Readable label: "Shift+Tab" -> "shift + tab". */
export function showKey(binding: string): string {
  return binding ? binding.split("+").map((p) => p.toLowerCase()).join(" + ") : "none";
}
