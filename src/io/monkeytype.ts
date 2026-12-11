/**
 * Monkeytype "Export results" CSV import. Monkeytype only exports per-test
 * summaries (no keystrokes), so this seeds baselines and history charts rather
 * than the n-gram model.
 */
export interface ExternalResult {
  id?: number;
  source: "monkeytype";
  extId: string;
  ts: number;
  wpm: number;
  raw: number;
  acc: number;
  consistency: number | null;
  mode: string;
  mode2: string;
  language: string;
  punctuation: boolean;
  numbers: boolean;
  duration: number;
}

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else q = false;
      } else field += c;
    } else if (c === '"') q = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      if (row.some((f) => f !== "")) rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f !== "")) rows.push(row);
  return rows;
}

export function parseMonkeytypeCsv(text: string): ExternalResult[] {
  const rows = parseCsv(text);
  if (rows.length < 2) return [];
  const h = rows[0].map((x) => x.trim());
  const col = (name: string) => h.indexOf(name);
  const need = ["wpm", "acc", "timestamp"];
  for (const n of need) if (col(n) < 0) throw new Error(`Not a Monkeytype results CSV (missing "${n}" column)`);
  const num = (r: string[], n: string) => {
    const i = col(n);
    const v = i >= 0 ? parseFloat(r[i]) : NaN;
    return Number.isFinite(v) ? v : NaN;
  };
  const str = (r: string[], n: string) => (col(n) >= 0 ? r[col(n)] ?? "" : "");
  const out: ExternalResult[] = [];
  for (const r of rows.slice(1)) {
    const ts = num(r, "timestamp");
    const wpm = num(r, "wpm");
    if (!Number.isFinite(ts) || !Number.isFinite(wpm)) continue;
    const cons = num(r, "consistency");
    out.push({
      source: "monkeytype",
      extId: str(r, "_id") || `${ts}`,
      ts,
      wpm,
      raw: num(r, "rawWpm"),
      acc: num(r, "acc"),
      consistency: Number.isFinite(cons) ? cons : null,
      mode: str(r, "mode"),
      mode2: str(r, "mode2"),
      language: str(r, "language"),
      punctuation: str(r, "punctuation") === "true",
      numbers: str(r, "numbers") === "true",
      duration: num(r, "testDuration"),
    });
  }
  return out;
}
