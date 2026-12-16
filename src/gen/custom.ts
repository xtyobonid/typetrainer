/** Your own practice texts (emails, notes, docs, code comments...), pasted in the settings. */
export interface CustomText {
  id: string;
  name: string;
  addedAt: number;
  /** cleaned, typeable sentences */
  sentences: string[];
}

const REPLACE: [RegExp, string][] = [
  [/[\u2018\u2019\u201A\u2032]/g, "'"],
  [/[\u201C\u201D\u201E\u2033]/g, '"'],
  [/[\u2013\u2014\u2212]/g, "-"],
  [/\u2026/g, "..."],
  [/[\u00A0\u2007\u202F\t]/g, " "],
];

/**
 * Split pasted text into typeable sentences: typographic quotes and dashes become
 * ASCII, words with other non-ASCII characters are dropped, very short fragments
 * are skipped and very long sentences are cut at a word boundary.
 */
export function cleanText(raw: string, maxLen = 220): string[] {
  let t = raw.normalize("NFKC");
  for (const [re, s] of REPLACE) t = t.replace(re, s);
  const out: string[] = [];
  for (const para of t.split(/\n\s*\n|\r?\n(?=\s*[-*\d]+[.)]?\s)/)) {
    const flat = para.replace(/\s+/g, " ").trim();
    if (!flat) continue;
    for (const s of flat.match(/[^.!?]+(?:[.!?]+["')\]]*|$)/g) ?? []) {
      const words = s.trim().split(" ").filter((w) => w && /^[\x21-\x7e]+$/.test(w));
      let line: string[] = [];
      const flush = () => {
        if (line.join(" ").length >= 12) out.push(line.join(" "));
        line = [];
      };
      for (const w of words) {
        if (line.join(" ").length + w.length + 1 > maxLen) flush();
        line.push(w);
      }
      flush();
    }
  }
  return out;
}

export function makeCustomText(name: string, raw: string, now = Date.now()): CustomText {
  return { id: `c${now.toString(36)}`, name: name.trim() || "untitled", addedAt: now, sentences: cleanText(raw) };
}
