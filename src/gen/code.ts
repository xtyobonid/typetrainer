import type { CodeLine } from "./layout";
import type { Rng } from "./rng";

/**
 * Synthetic code. Identifiers are built from real words so letter patterns stay
 * natural, while templates cover the symbol sequences that dominate everyday
 * programming (brackets, operators, quotes, separators) and real line structure:
 * blocks, indentation and Enter.
 */
const JS_STMTS = [
  "const {c} = {c}({c}, {n});",
  "let {c} = [{n}, {n}, {n}];",
  "if (!{c} || {c}.length < {n}) return;",
  "{c}.{c}(\"{w}\");",
  "{c}.push({ {w}: {c}, {w}: {n} });",
  "const {c} = await fetch(`/api/{w}/${{c}}`);",
  "return {c}.map(({c}) => {c}.{c});",
  "{c} += {c} * {n};",
  "throw new Error(\"{w} {w}\");",
  "const [{c}, {c}] = useState<{P}>();",
  "console.log(`{w}: ${{c}}`);",
  "{c}?.{c}({c} ?? {n});",
  "const {c} = {c} >= {n} ? {c} : -{n};",
  "return { ...{c}, {w}: {c} };",
  "{c}[{c}] = {c}.{c} || [];",
];

const JS_TOP = [
  "import { {P}, {c} } from \"./{w}\";",
  "type {P} = { {w}: string; {w}?: number };",
  "export const {c} = {n};",
];

/** [opener, closer] pairs; body lines are indented one level. */
const JS_BLOCKS: [string, string][] = [
  ["if ({c} === {n}) {", "}"],
  ["for (const {c} of {c}) {", "}"],
  ["for (let i = 0; i < {c}.length; i++) {", "}"],
  ["function {c}({c}, {c}) {", "}"],
  ["export async function {c}({c}: string): Promise<{P}> {", "}"],
  ["while ({c} > {n} && !{c}) {", "}"],
  ["{c}.forEach(({c}) => {", "});"],
  ["try {", "} catch (err) {"],
];

const PY_STMTS = [
  "{s} = {s}[{n}:{n}]",
  "return {s} if {s} else None",
  "self.{s} = {s}",
  "print(f\"{w} {{s}}\")",
  "{s}: dict[str, int] = {}",
  "{s}.append(({s}, {n}))",
  "{s} = [{s} for {s} in {s} if {s} > {n}]",
  "raise ValueError(\"{w} {w}\")",
  "{s} += {s} * {n}",
];

const PY_BLOCKS = [
  "def {s}({s}, {s}={n}):",
  "for {s} in {s}.items():",
  "if {s} is not None and {s} > {n}:",
  "with open(\"{w}.txt\") as {s}:",
  "class {P}:",
  "while {s} < {n}:",
];

const MISC = [
  "SELECT {s}, {s} FROM {s} WHERE {s} > {n};",
  "git commit -m \"{w} {w}\"",
  "cd ~/{w}/{w} && npm run {w}",
  "#include <{w}.h>",
  "int {c} = {c}[{n}] % {n};",
];

/** Every template, for symbol-frequency estimation and target matching. */
export const CODE_TEMPLATES: string[] = [
  ...JS_STMTS,
  ...JS_TOP,
  ...JS_BLOCKS.flat(),
  ...PY_STMTS,
  ...PY_BLOCKS,
  ...MISC,
];

const cap = (w: string) => w[0].toUpperCase() + w.slice(1);

export function fillTemplate(tpl: string, words: () => string, rng: Rng): string {
  return tpl
    .replace(/\{c\}/g, () => {
      const parts = rng() < 0.5 ? 1 : 2;
      let id = words();
      for (let i = 1; i < parts; i++) id += cap(words());
      return id;
    })
    .replace(/\{s\}/g, () => (rng() < 0.5 ? words() : `${words()}_${words()}`))
    .replace(/\{P\}/g, () => cap(words()) + (rng() < 0.5 ? cap(words()) : ""))
    .replace(/\{w\}/g, () => words())
    .replace(/\{n\}/g, () => String(rng() < 0.6 ? Math.floor(rng() * 10) : Math.floor(rng() * 1000)));
}

/** Symbol skeleton of a template (for matching symbol targets). */
export function templateSymbols(tpl: string): string {
  return tpl.replace(/\{[cswPn]\}/g, "a");
}

export type CodeLang = "js" | "py" | "misc";

/**
 * Build roughly `count` lines of structured code. `pick` chooses a template
 * from a list (the generator weights it toward weak symbol sequences).
 */
export function codeLines(lang: CodeLang, count: number, pick: (list: string[]) => string, fill: (tpl: string) => string, rng: Rng): CodeLine[] {
  const lines: CodeLine[] = [];
  const push = (indent: number, tpl: string) => lines.push({ indent, text: fill(tpl) });
  if (lang === "misc") {
    while (lines.length < count) push(0, pick(MISC));
    return lines;
  }
  if (lang === "js" && rng() < 0.4) push(0, pick(JS_TOP));
  const body = (depth: number, n: number) => {
    for (let i = 0; i < n; i++) {
      if (depth < 2 && rng() < 0.25) block(depth);
      else push(depth, pick(lang === "js" ? JS_STMTS : PY_STMTS));
    }
  };
  const block = (depth: number) => {
    if (lang === "js") {
      const opener = pick(JS_BLOCKS.map((b) => b[0]));
      const closer = JS_BLOCKS.find((b) => b[0] === opener)![1];
      push(depth, opener);
      body(depth + 1, 1 + Math.floor(rng() * 2));
      push(depth, closer);
      if (closer.endsWith("{")) {
        body(depth + 1, 1);
        push(depth, "}");
      }
    } else {
      push(depth, pick(PY_BLOCKS));
      body(depth + 1, 1 + Math.floor(rng() * 2));
    }
  };
  while (lines.length < count) {
    if (rng() < 0.7) block(0);
    else push(0, pick(lang === "js" ? JS_STMTS : PY_STMTS));
  }
  return lines;
}
