import type { Analysis } from "../core/analysis";
import type { RoundSpec } from "../core/types";
import type { Learner, UpdateEvents } from "./learner";
import type { Vocab } from "./vocab";

/**
 * Word-level stats and spaced review only for plain vocabulary words. Tokens
 * like "lakes," or "fetch(`/api`)" are still measured at the sequence level,
 * but must not end up in the review queue of lowercase word rounds.
 */
export function trackWord(vocab: Vocab, w: string): boolean {
  const r = vocab.rank.get(w);
  return r !== undefined && !vocab.heldout[r];
}

/** Fold one analysed round into the model. Shared by live recording, replay and the backtest so all agree. */
export function foldRound(learner: Learner, vocab: Vocab, an: Analysis, r: Pick<RoundSpec, "purpose" | "kind" | "drill">, ts: number): UpdateEvents {
  // Drills repeat words back to back: that speed is not real-world speed, so drills
  // count toward totals only. Their effect shows up in later ordinary rounds.
  if (r.kind === "drill") {
    // Only fully typed drills count as "drilled"; the left-out words are logged either way.
    learner.logDrill((r.drill ?? []).filter((d) => d.arm === "control" || an.summary.wordsCorrect >= an.words.length * 0.8));
    return learner.update(an, ts, () => false, { timing: false });
  }
  // Words inside code ("if", "return" after a brace or a line break) are timed in a
  // different context; they are measured at the sequence level but get no word stats.
  const track = r.kind === "code" ? () => false : (w: string) => trackWord(vocab, w);
  const events = learner.update(an, ts, track);
  if (r.purpose === "practice") {
    learner.expose(an.words.filter((x) => x.typed !== "" && vocab.isHeldOut(x.word)).map((x) => x.word));
  }
  return events;
}
