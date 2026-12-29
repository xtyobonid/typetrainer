import "@fontsource/roboto-mono/400.css";
import "@fontsource/roboto-mono/500.css";
import "./style.css";
import { App } from "./app";
import { caption, type Card } from "./coach/insights";
import type { Capture, RoundRecord, RoundSpec } from "./core/types";
import { CALIBRATION_ROUNDS, type Evaluation } from "./model/projection";
import { showKey } from "./ui/keybinds";
import { renderStats } from "./ui/stats-view";
import { applyCachedTheme, applyTheme } from "./ui/theme";
import { CLOUD } from "./io/cloud";
import { TypingView } from "./ui/typing-view";

const $ = (id: string) => document.getElementById(id)!;

applyCachedTheme(); // paint in the user's colours before the database has opened

const LABEL: Record<string, string> = {
  "assess-words": "benchmark · held-out words",
  "assess-prose": "benchmark · held-out prose",
};

function status(rec: RoundRecord | null, app: App, ev: Evaluation | null = null): void {
  const el = $("status");
  if (el.classList.contains("error")) return; // keep a storage warning visible
  const today = `today ${app.roundsToday} · ${(app.msToday / 60000).toFixed(1)} min`;
  if (!rec) {
    el.textContent = today;
    return;
  }
  const s = rec.summary;
  const label = LABEL[rec.purpose] ?? rec.kind;
  el.replaceChildren();
  const strong = document.createElement("span");
  strong.className = "last";
  strong.textContent = `${Math.round(s.wpm)} wpm  ${Math.round(s.acc * 100)}%`;
  el.append(strong);
  if (ev && app.ui.projection !== "off") {
    const proj = document.createElement("span");
    proj.className = "proj";
    const diff = Math.round((ev.a / ev.p - 1) * 100);
    const inRange = ev.a >= ev.lo && ev.a <= ev.hi;
    proj.textContent = `  projected ${Math.round(ev.p)} (${Math.round(ev.lo)}–${Math.round(ev.hi)}) ${diff > 0 ? "+" : ""}${diff}%${ev.n < CALIBRATION_ROUNDS ? " · calibrating" : ""}`;
    proj.title = `${inRange ? "Inside" : "Outside"} the projected 80% range. Raw: ${Math.round(ev.ar)} vs ${Math.round(ev.pr)} projected. The projection is made from the text, your sequence statistics before this round and the time; see progress → stats.`;
    if (!inRange) proj.classList.add(ev.a > ev.hi ? "above" : "below");
    el.append(proj);
  }
  el.append(`  ${label}  ·  ${today}`);
  el.classList.remove("pulse");
  void el.offsetWidth;
  el.classList.add("pulse");
}

/** Cards appear between rounds, dim once typing starts, and clear after that round. */
function showCard(card: Card | null): void {
  const el = $("card");
  el.classList.remove("dim");
  if (!card) {
    el.classList.remove("visible");
    return;
  }
  const title = document.createElement("div");
  title.className = "card-title";
  title.textContent = card.title;
  if (card.tag) {
    const tag = document.createElement("span");
    tag.className = "card-tag";
    tag.textContent = ` ${card.tag}`;
    tag.title = "[E] established · [T] typing research · [X] extrapolated from other skills · [H] hypothesis being tested";
    title.append(tag);
  }
  const body = document.createElement("div");
  body.className = "card-body";
  body.textContent = card.body;
  el.replaceChildren(title, body);
  el.classList.remove("visible");
  void el.offsetWidth;
  el.classList.add("visible");
}

/** Footer hints follow the user's key bindings. */
function footer(app: App): void {
  const k = app.ui.keys;
  const hint = (key: string, what: string) => {
    const s = document.createElement("span");
    for (const [i, part] of showKey(key).split(" + ").entries()) {
      if (i) s.append("+");
      const kbd = document.createElement("kbd");
      kbd.textContent = part;
      s.append(kbd);
    }
    s.append(` ${what}`);
    return s;
  };
  $("footer").replaceChildren(
    hint(k.skip, "skip"),
    hint(k.restart, "restart"),
    hint(k.stats, "progress"),
    hint("Ctrl+Backspace", "delete word"),
  );
  $("stats-link").title = `progress (${showKey(k.stats)})`;
}

/** First visit to the website: say plainly what is saved online, once. */
function showNotice(app: App): void {
  const el = document.createElement("div");
  el.id = "notice";
  const ok = document.createElement("button");
  ok.textContent = "ok";
  ok.onclick = () => {
    el.remove();
    void app.cloud.dismissNotice();
  };
  el.append(
    "Just start typing. Your progress is saved to this site so it isn't lost when the browser clears its data. No account: the words you type and your keystroke timings, used anonymously to improve the trainer. Turn it off or delete it any time under progress → data. ",
    ok,
  );
  document.body.append(el);
}

async function main(): Promise<void> {
  const loading = $("loading");
  let app: App;
  try {
    app = await App.init((m) => (loading.textContent = m));
  } catch (e) {
    loading.textContent = `failed to start: ${(e as Error).message}`;
    throw e;
  }
  loading.remove();
  applyTheme(app.ui.theme);
  footer(app);
  if (CLOUD && !app.cloud.state.noticed) showNotice(app);
  if (import.meta.env.DEV) (window as unknown as { __app: App }).__app = app; // debugging aid
  app.onPersistError = (m) => {
    const el = $("status");
    el.textContent = `⚠ could not save to browser storage (${m}). Export your data from the data tab.`;
    el.classList.add("error");
  };

  const statsEl = $("stats");
  let statsOpen = false;

  const show = (spec: RoundSpec) => {
    view.load(spec, app.ui.highlight);
    let mode = app.ui.captions ? caption(spec) : spec.purpose === "practice" ? spec.kind : "";
    // Never before benchmarks: a visible target changes how a round is typed.
    if (app.ui.projection === "before" && spec.purpose === "practice") {
      const p = app.previewProjection(spec);
      mode += `${mode ? "  ·  " : ""}projected ${Math.round(p.wpm)} wpm (${Math.round(p.lo)}–${Math.round(p.hi)})`;
    }
    $("mode").textContent = mode;
  };
  const next = () => show(app.nextSpec());

  const view = new TypingView(
    $("words-wrapper"),
    $("words"),
    $("caret"),
    {
      onStart() {
        $("card").classList.add("dim");
      },
      onComplete(spec: RoundSpec, cap: Capture) {
        const res = app.record(spec, cap, false);
        status(res?.record ?? null, app, res?.evaluation ?? null);
        showCard(res?.card ?? null);
        next();
      },
      onSkip(spec: RoundSpec, cap: Capture) {
        app.record(spec, cap, true); // also marks a skipped benchmark as done, even untouched
        status(null, app);
        showCard(null);
        next();
      },
      onRestart(spec: RoundSpec, cap: Capture) {
        // Benchmarks can't be retaken (that would let the best attempt count): restart = skip.
        app.record(spec, cap, true);
        status(null, app);
        if (spec.purpose === "practice") show(spec);
        else {
          showCard(null);
          next();
        }
      },
      onEscape: () => toggleStats(),
    },
    () => app.ui.keys,
  );

  function toggleStats(): void {
    statsOpen = !statsOpen;
    document.body.classList.toggle("stats-open", statsOpen);
    view.setActive(!statsOpen);
    if (statsOpen) {
      statsEl.scrollTop = 0;
      statsEl.replaceChildren("loading…");
      void renderStats(statsEl, app);
    } else {
      footer(app);
  if (CLOUD && !app.cloud.state.noticed) showNotice(app);
      if (!view.inProgress) next(); // policy or display settings may have changed
    }
  }

  $("stats-link").onclick = toggleStats;
  window.addEventListener("blur", () => document.body.classList.add("blurred"));
  window.addEventListener("focus", () => document.body.classList.remove("blurred"));
  status(null, app);
  next();
}

void main();
