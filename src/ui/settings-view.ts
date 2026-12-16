import type { App } from "../app";
import { listModels, MAX_CALLS_PER_DAY, testConnection, type AiSettings } from "../coach/ai";
import { localDate } from "../core/types";
import { REGISTERS } from "../gen/ai-text";
import { makeCustomText } from "../gen/custom";
import { CODE_LANGS, layoutName, LEVEL_FACTOR, VOCAB_RANGE, type CodeLang, type Level, type UiSettings, type VocabRange } from "../settings";
import { LAYOUTS } from "../core/keys";
import { button, check, h, section, select } from "./dom";
import { bindingProblem, comboOf, DEFAULT_KEYS, KEY_LABEL, showKey, type KeyBinds } from "./keybinds";
import { applyTheme, palette, THEME_VARS, THEMES, VAR_LABEL } from "./theme";

const LEVELS: [Level, string][] = [
  ["off", "off"],
  ["less", "less often"],
  ["normal", "normal"],
  ["more", "more often"],
];

/** Settings tab: display, colours, practice text, keys and the optional AI. */
export function settingsTab(app: App, say: (t: string) => void, rerender: () => void): HTMLElement[] {
  const ui: UiSettings = structuredClone(app.ui);
  const save = (msg = "settings saved") => void app.saveUi(structuredClone(ui)).then(() => say(msg));

  // --- display
  const minutes = h("input", { type: "number", min: "1", max: "30", value: String(ui.cardMinutes), class: "num" }) as HTMLInputElement;
  minutes.onchange = () => {
    ui.cardMinutes = Math.max(1, Math.min(30, Math.round(+minutes.value || 3)));
    minutes.value = String(ui.cardMinutes);
    save();
  };
  const display = section(
    "display",
    h(
      "div",
      { class: "checks" },
      check("describe each round", ui.captions, (v) => ((ui.captions = v), save())),
      check("mark focus sequences in the text", ui.highlight, (v) => ((ui.highlight = v), save())),
      check("show occasional insight cards", ui.cards, (v) => ((ui.cards = v), save())),
      h("label", { class: "check" }, "at most one card every ", minutes, " minutes of typing"),
      h(
        "label",
        { class: "check" },
        "projected speed: ",
        select(
          [
            ["after", "after each round"],
            ["before", "before practice rounds too"],
            ["off", "off"],
          ],
          ui.projection,
          (v) => ((ui.projection = v), save()),
        ),
      ),
      check("space mid-word jumps to the next word (Monkeytype style; off = inserted as an error, like an editor)", ui.spaceMode === "skip", (v) => ((ui.spaceMode = v ? "skip" : "strict"), save())),
    ),
    h("p", { class: "sub" }, "Benchmarks always use the editor-style space rule, so changing it never breaks the trend. A projection shown before a round can change how you type it (pushing to beat it), so it is never shown before benchmarks."),
  );

  // --- theme
  const pal = palette(ui.theme);
  const swatches = THEME_VARS.map((v) => {
    const inp = h("input", { type: "color", value: pal[v], title: VAR_LABEL[v] }) as HTMLInputElement;
    inp.oninput = () => {
      ui.theme.custom[v] = inp.value;
      applyTheme(ui.theme);
    };
    inp.onchange = () => save("colours saved");
    return h("label", { class: "swatch" }, inp, VAR_LABEL[v]);
  });
  const theme = section(
    "colours",
    h(
      "div",
      { class: "row" },
      select(
        Object.keys(THEMES).map((t) => [t, t] as [string, string]),
        ui.theme.preset,
        (v) => {
          ui.theme = { preset: v, custom: {} };
          applyTheme(ui.theme);
          save("theme saved");
          rerender();
        },
      ),
      button("reset colours", () => {
        ui.theme.custom = {};
        applyTheme(ui.theme);
        save("colours reset");
        rerender();
      }),
    ),
    h("div", { class: "swatches" }, ...swatches),
  );

  // --- practice text
  const kindRow = (k: keyof UiSettings["kinds"], label: string) =>
    h(
      "label",
      { class: "check" },
      `${label} `,
      select(LEVELS, ui.kinds[k], (v) => {
        ui.kinds[k] = v;
        if ([ui.kinds.words, ui.kinds.prose, ui.kinds.code].every((x) => LEVEL_FACTOR[x] === 0)) {
          ui.kinds.words = "normal";
          say("at least one kind of round has to stay on: word rounds switched back on");
          save("");
          rerender();
          return;
        }
        save();
      }),
    );
  const langs = new Set(ui.codeLangs);
  const langChecks = (Object.keys(CODE_LANGS) as CodeLang[]).map((l) =>
    check(CODE_LANGS[l], langs.has(l), (v) => {
      if (v) langs.add(l);
      else langs.delete(l);
      if (!langs.size) {
        langs.add(l);
        say("keep at least one language (or turn code rounds off above)");
        rerender();
        return;
      }
      ui.codeLangs = (Object.keys(CODE_LANGS) as CodeLang[]).filter((x) => langs.has(x));
      save();
    }),
  );
  const texts = app.customTexts;
  const textList = texts.length
    ? h(
        "ul",
        { class: "policies" },
        ...texts.map((t) =>
          h(
            "li",
            {},
            `${t.name} · ${t.sentences.length} sentences `,
            button(
              "remove",
              async () => {
                await app.saveCustomTexts(app.customTexts.filter((x) => x.id !== t.id));
                say(`removed "${t.name}"`);
                rerender();
              },
              "small",
            ),
          ),
        ),
      )
    : h("p", { class: "sub" }, "No texts of your own yet.");
  const name = h("input", { placeholder: "name, e.g. work emails" }) as HTMLInputElement;
  const body = h("textarea", { rows: "6", spellcheck: "false", placeholder: "Paste text you actually type: emails, notes, docs, chat. Stored only in this browser (and in your backups)." }) as HTMLTextAreaElement;
  const share = select(
    [
      ["0.25", "a quarter of prose rounds"],
      ["0.5", "half of prose rounds"],
      ["1", "all prose rounds"],
    ],
    String(ui.customShare) as "0.25" | "0.5" | "1",
    (v) => ((ui.customShare = +v), save()),
  );
  const text = section(
    "practice text",
    h("p", { class: "sub" }, "These change practice only. Benchmarks stay fixed, so your progress line stays comparable whatever you choose here."),
    h("div", { class: "checks" }, kindRow("words", "word rounds"), kindRow("prose", "prose rounds"), kindRow("code", "code rounds"), kindRow("drill", "drills (short repetition of words you keep missing)")),
    h(
      "div",
      { class: "checks" },
      h(
        "label",
        { class: "check" },
        "vocabulary in word rounds ",
        select(Object.entries(VOCAB_RANGE) as [VocabRange, string][], ui.vocab, (v) => ((ui.vocab = v), save())),
      ),
    ),
    h("h3", {}, "code round languages"),
    h("div", { class: "row regs" }, ...langChecks),
    h("h3", {}, "your own texts"),
    textList,
    h("div", { class: "form" }, name, body),
    h(
      "div",
      { class: "row" },
      button("add text", async () => {
        const t = makeCustomText(name.value, body.value);
        if (t.sentences.length < 3) {
          say("found fewer than 3 usable sentences (plain ASCII text works best)");
          return;
        }
        await app.saveCustomTexts([...app.customTexts, t]);
        say(`added "${t.name}": ${t.sentences.length} sentences`);
        rerender();
      }),
      h("label", { class: "check" }, "use them for ", share),
    ),
  );

  // --- keys
  const keyRows = (Object.keys(KEY_LABEL) as (keyof KeyBinds)[]).map((action) => {
    const b = h("button", { class: "keycap" }, showKey(ui.keys[action]));
    b.onclick = () => {
      b.textContent = "press a key…";
      const onKey = (e: KeyboardEvent) => {
        e.preventDefault();
        e.stopImmediatePropagation();
        const combo = comboOf(e);
        if (combo === null) return; // wait for a non-modifier key
        window.removeEventListener("keydown", onKey, true);
        const others = (Object.keys(ui.keys) as (keyof KeyBinds)[]).filter((a) => a !== action).map((a) => ui.keys[a]);
        const problem = bindingProblem(combo, others);
        if (problem) {
          say(`${showKey(combo)}: ${problem}`);
          b.textContent = showKey(ui.keys[action]);
          return;
        }
        ui.keys[action] = combo;
        b.textContent = showKey(combo);
        save(`${KEY_LABEL[action]}: ${showKey(combo)}`);
      };
      window.addEventListener("keydown", onKey, true);
    };
    return h("tr", {}, h("th", {}, KEY_LABEL[action]), h("td", {}, b));
  });
  const layoutSel = select(
    [["auto", layoutName(ui)] as [string, string], ...Object.keys(LAYOUTS).map((l) => [l, l] as [string, string])],
    ui.layout,
    (v) => {
      ui.layout = v;
      say("re-reading your history for the new layout…");
      void app.saveUi(structuredClone(ui)).then(() => {
        say(`keyboard layout: ${layoutName(ui)}`);
        rerender();
      });
    },
  );
  const keys = section(
    "keys",
    h("table", {}, ...keyRows, h("tr", {}, h("th", {}, "keyboard layout"), h("td", {}, layoutSel))),
    h("div", { class: "row" }, button("reset keys", () => ((ui.keys = { ...DEFAULT_KEYS }), save("keys reset"), rerender()))),
    h("p", { class: "sub" }, "Keys that type text are refused. Ctrl+Backspace always deletes a word. A restarted benchmark counts as skipped, so it can't be retaken. The layout is only used to tell neighbour-key slips apart; which hand types a key comes from the physical key."),
  );

  return [display, theme, text, keys, aiSection(app, say, rerender)];
}

function aiSection(app: App, say: (t: string) => void, rerender: () => void): HTMLElement {
  const ai = { ...app.ai };
  const field = (ph: string, val: string, type = "text") => h("input", { placeholder: ph, type, value: val, spellcheck: "false", autocomplete: "off" }) as HTMLInputElement;
  const provider = h("select", {}, h("option", { value: "openai" }, "OpenAI-compatible (OpenRouter, OpenAI, local…)"), h("option", { value: "anthropic" }, "Anthropic")) as HTMLSelectElement;
  provider.value = ai.provider;
  const baseUrl = field("base URL", ai.baseUrl);
  const model = field("model id (required), e.g. anthropic/claude-sonnet-4.5. Type to search the list", ai.model);
  model.setAttribute("list", "ai-models");
  const modelList = h("datalist", { id: "ai-models" });
  const key = field("API key (stored only in this browser, never exported)", ai.apiKey, "password");
  const languages = field("languages for code passages, e.g. TypeScript, Python", ai.languages);
  const regs = new Set(ai.registers);
  const regChecks = Object.keys(REGISTERS).map((r) => check(r, regs.has(r), (v) => (v ? regs.add(r) : regs.delete(r))));
  const usage = app.aiUsage.date === localDate() ? app.aiUsage.calls : 0;
  const poolInfo = `${app.aiPool.length} AI passages cached (${app.aiPool.map((p) => p.register).join(", ") || "none"}) · ${usage}/${MAX_CALLS_PER_DAY} AI calls today`;
  const current = (): AiSettings => ({
    provider: provider.value as "openai" | "anthropic",
    baseUrl: baseUrl.value.trim(),
    model: model.value.trim(),
    apiKey: key.value.trim(),
    daily: ai.daily,
    practiceText: ai.practiceText,
    registers: Object.keys(REGISTERS).filter((r) => regs.has(r)),
    languages: languages.value.trim(),
    experiment: ai.experiment,
  });
  const status = h("p", { class: "sub" });
  const loadModels = async () => {
    try {
      const ids = await listModels(current());
      modelList.replaceChildren(...ids.map((id) => h("option", { value: id })));
      status.textContent = ids.length ? `${ids.length} models available: click the model field and type to search.` : "The endpoint listed no models; type the id by hand.";
    } catch (e) {
      status.textContent = `could not load the model list: ${(e as Error).message}`;
    }
  };
  if (ai.apiKey || provider.value === "openai") void loadModels();
  const missing = !ai.apiKey && !ai.model ? null : !ai.apiKey ? "an API key" : !ai.model ? "a model id" : null;
  if (missing) status.textContent = `Not active yet: still needs ${missing}.`;
  return section(
    "AI (optional)",
    h("p", { class: "sub" }, "Capped at a few short calls per day. Training works the same without it. Needs an API key and a model id."),
    h("div", { class: "form" }, provider, baseUrl, model, modelList, key),
    h("div", { class: "checks" }, check("write a short coach note each day (after benchmarks)", ai.daily, (v) => (ai.daily = v)), check("write practice passages in these registers:", ai.practiceText, (v) => (ai.practiceText = v))),
    h("div", { class: "row regs" }, ...regChecks),
    h("div", { class: "form" }, languages),
    h("div", { class: "checks" }, check("experiment: alternate AI-passage weeks and non-AI weeks to measure whether they help", ai.experiment, (v) => (ai.experiment = v))),
    h("p", { class: "sub" }, poolInfo),
    app.aiTextError ? h("p", { class: "sub" }, `last passage error: ${app.aiTextError}`) : "",
    h(
      "div",
      { class: "row" },
      button("save AI settings", async () => {
        const s = current();
        await app.saveAi(s);
        say(!s.apiKey ? "AI settings saved (no API key: AI stays off)" : !s.model ? "saved, but a model id is still needed before AI can run" : "AI settings saved");
        rerender();
      }),
      button("test connection", async () => {
        const s = current();
        if (!s.apiKey || !s.model) {
          status.textContent = `needs ${!s.apiKey ? "an API key" : "a model id"} first`;
          return;
        }
        status.textContent = "testing…";
        try {
          const reply = await testConnection(s);
          await app.saveAi(s);
          status.textContent = `works: ${s.model} replied "${reply}". Settings saved.`;
        } catch (e) {
          status.textContent = `failed: ${(e as Error).message}`;
        }
      }),
      button("reload model list", loadModels),
    ),
    status,
  );
}
