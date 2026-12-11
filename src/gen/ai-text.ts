/**
 * AI-written practice passages in the registers the user actually types
 * (chat, email, code...). Generated in the background in small batches,
 * validated, cached locally, and used for some prose/code rounds. Typing never
 * waits on the network: if nothing is cached the normal corpus is used.
 */

export interface Passage {
  id: string;
  register: string;
  kind: "prose" | "code";
  text: string;
  /** target sequences this passage actually contains */
  targets: string[];
  createdAt: number;
  model: string;
}

export const REGISTERS: Record<string, string> = {
  chat: "casual chat messages to a friend or coworker (contractions, informal phrasing, real words, occasional lowercase)",
  email: "a short work or personal email paragraph (no greeting or sign-off lines)",
  notes: "personal notes, to-do items or meeting notes written in sentences",
  docs: "technical documentation or a code-review comment in plain English",
  code: "3-8 lines of realistic code with normal indentation (spaces)",
};

/** Human description of an n-gram for the prompt. */
export function describeTarget(g: string): string {
  const core = g.trim();
  if (/^[a-z]+$/i.test(core)) {
    if (g.startsWith(" ") && g.endsWith(" ")) return `the word "${core}"`;
    if (g.startsWith(" ")) return `words starting with "${core}"`;
    if (g.endsWith(" ")) return `words ending in "${core}"`;
    return `"${core}" inside words`;
  }
  return `the character sequence ${JSON.stringify(g)}`;
}

const REPLACE: [RegExp, string][] = [
  [/[\u2018\u2019\u201B]/g, "'"],
  [/[\u201C\u201D]/g, '"'],
  [/[\u2013\u2014]/g, "-"],
  [/\u2026/g, "..."],
  [/\u00A0/g, " "],
];

export function normalizeText(s: string): string {
  let t = s;
  for (const [re, rep] of REPLACE) t = t.replace(re, rep);
  return t
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Like normalizeText but keeps line breaks and leading indentation. */
export function normalizeCode(s: string): string {
  let t = s.replace(/```[a-z]*\n?/gi, "");
  for (const [re, rep] of REPLACE) t = t.replace(re, rep);
  return t
    .replace(/\t/g, "    ")
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""))
    .filter((l) => l.trim())
    .join("\n");
}

const PRINTABLE = /^[\x20-\x7E]+$/;

export function containedTargets(text: string, targets: string[]): string[] {
  // Case-sensitive on purpose: "Th" is a different key sequence from "th".
  const padded = " " + text + " ";
  return targets.filter((g) => padded.includes(g));
}

export function buildPassagePrompt(registers: string[], languages: string, targets: string[], n: number): { system: string; user: string } {
  const regs = registers.filter((r) => REGISTERS[r]);
  const lines = regs.map((r) => `- "${r}": ${REGISTERS[r]}${r === "code" && languages.trim() ? ` in one of: ${languages}` : ""}`);
  const system = `You write short practice passages for a typing trainer. They must read like real text a person types day to day.
Rules:
- Prose passages 150-300 characters, code passages up to 400 characters. Plain ASCII only: straight quotes, no emoji, no accented letters, no tabs.
- Prose registers: a single paragraph, no line breaks. Code: real line breaks and normal space indentation, no comments.
- Naturally include as many of the requested letter sequences as you can (several per passage), without producing nonsense or unnatural word salad.
- Vary topics. No real people's names. No offensive content.
Respond with JSON only: {"passages":[{"register":"<one of the registers>","text":"..."}]}`;
  const user = `Registers (spread the passages across them):
${lines.join("\n")}

Sequences this typist is slow or error-prone on (most important first):
${targets.map((g) => `- ${describeTarget(g)}`).join("\n")}

Write ${n} passages.`;
  return { system, user };
}

export function parsePassages(raw: string, registers: string[], targets: string[], model: string, now = Date.now()): Passage[] {
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("no JSON in response");
  const j = JSON.parse(m[0]) as { passages?: unknown };
  if (!Array.isArray(j.passages)) throw new Error("missing passages[]");
  const out: Passage[] = [];
  j.passages.forEach((p: unknown, i: number) => {
    const o = (p ?? {}) as Record<string, unknown>;
    const register = typeof o.register === "string" && registers.includes(o.register) ? o.register : null;
    if (!register || typeof o.text !== "string") return;
    const isCode = register === "code";
    const text = isCode ? normalizeCode(o.text) : normalizeText(o.text);
    const flat = text.replace(/\s+/g, " ");
    if (flat.length < 60 || flat.length > (isCode ? 520 : 450) || flat.split(" ").length < 8) return;
    if (!text.split("\n").every((l) => PRINTABLE.test(l))) return;
    const hit = containedTargets(isCode ? text.replace(/\n\s*/g, "\n") : text, targets);
    if (!hit.length) return;
    out.push({ id: `ai${now.toString(36)}-${i}`, register, kind: isCode ? "code" : "prose", text, targets: hit, createdAt: now, model });
  });
  return out;
}

/** Pick the cached passage of `kind` that best matches the current focus. */
export function pickPassage(pool: Passage[], kind: "prose" | "code", focus: string[]): Passage | undefined {
  let best: Passage | undefined;
  let bestScore = -1;
  for (const p of pool) {
    if (p.kind !== kind) continue;
    const score = p.targets.filter((t) => focus.includes(t)).length * 10 - (Date.now() - p.createdAt) / 86_400_000;
    if (score > bestScore) {
      best = p;
      bestScore = score;
    }
  }
  return best;
}
