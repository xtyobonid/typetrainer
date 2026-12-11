export interface CodeLine {
  indent: number;
  text: string;
}

export interface Laid {
  words: string[];
  /** separator after each word: " " within a line, "\n" at a line end */
  seps: string[];
  indent: number[];
}

/** Turn indented lines into word tokens with per-word separators. */
export function layoutLines(lines: CodeLine[]): Laid {
  const out: Laid = { words: [], seps: [], indent: [] };
  for (const line of lines) {
    const toks = line.text.trim().split(/\s+/).filter(Boolean);
    toks.forEach((t, j) => {
      out.words.push(t);
      out.seps.push(j === toks.length - 1 ? "\n" : " ");
      out.indent.push(line.indent);
    });
  }
  if (out.seps.length) out.seps[out.seps.length - 1] = " ";
  return out;
}

/** Parse raw multi-line code (e.g. from the AI) into lines with indentation levels. */
export function parseCodeText(text: string): CodeLine[] {
  const raw = text
    .replace(/\t/g, "    ")
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""))
    .filter((l) => l.trim());
  const leads = raw.map((l) => l.length - l.trimStart().length);
  const unit = Math.min(...leads.filter((x) => x > 0), Infinity);
  const u = Number.isFinite(unit) ? unit : 2;
  return raw.map((l, i) => ({ indent: Math.min(6, Math.round(leads[i] / u)), text: l.trim().replace(/\s+/g, " ") }));
}

export function layoutCodeText(text: string): Laid {
  return layoutLines(parseCodeText(text));
}
