import { describe, expect, it } from "vitest";
import { analyze } from "../src/core/analysis";
import { BACKSPACE, CTRL_BACKSPACE, type KeyEvent } from "../src/core/types";
import { Learner } from "../src/model/learner";
import { allowed, BACKUP_HEADER } from "../server/backup-plugin";

const ev = (s: (string | [number, string])[]): KeyEvent[] => {
  let t = 0;
  return s.map((x) => (Array.isArray(x) ? (t = x[0], [x[0], x[1]] as KeyEvent) : [(t += 100), x] as KeyEvent));
};

/** Regression tests for the independent code review (v0.7.1). */
describe("review fixes", () => {
  it("going back to fix a previous word does not mark the next word as corrected", () => {
    // t e h ␣ ⌫ ⌫ ⌫ h e ␣ c a t   (fix "teh" -> "the", then type "cat" cleanly)
    const a = analyze(["the", "cat"], ev(["t", "e", "h", " ", BACKSPACE, BACKSPACE, BACKSPACE, "h", "e", " ", "c", "a", "t"]));
    expect(a.words[0].corrections).toBeGreaterThan(0);
    expect(a.words[1].corrections).toBe(0);
    expect(a.words[1].clean).toBe(true);
    expect(a.words[1].msPerKey).not.toBeNull();
    const b = analyze(["ab", "cd"], ev(["a", "x", " ", CTRL_BACKSPACE, "a", "b", " ", "c", "d"]));
    expect(b.words[1].corrections).toBe(0);
  });

  it("an ignored double space breaks the timing chain instead of stretching the next interval", () => {
    const a = analyze(["ab", "cd"], [[0, "a"], [100, "b"], [200, " "], [900, " "], [1000, "c"], [1100, "d"]]);
    expect(a.transitions.find((t) => t.ch === "c")).toBeUndefined();
    expect(a.words[1].initIki).toBeNull();
  });

  it("long pauses are excluded from round duration and word speed", () => {
    const a = analyze(["cat", "dog"], [[0, "c"], [100, "a"], [5100, "t"], [5200, " "], [5300, "d"], [5400, "o"], [5500, "g"]]);
    expect(a.summary.durationMs).toBe(500);
    expect(a.words[0].msPerKey).toBeNull(); // pause inside the word
    expect(a.words[1].msPerKey).toBeCloseTo(100);
  });

  it("zero-duration words never poison the model with NaN", () => {
    const l = new Learner();
    l.update(analyze(["ab", "cd"], [[0, "a"], [0, "b"], [0, " "], [0, "c"], [0, "d"]]), 1);
    for (const w of l.words.values()) expect(Number.isFinite(w.m)).toBe(true);
  });

  it("the half-typed word of an aborted round is not scheduled for review", () => {
    const l = new Learner();
    l.global.m = Math.log(100);
    const a = analyze(["the", "elephant"], ev(["t", "h", "e", " ", "e", "l", "e"]));
    expect(a.words[1].finished).toBe(false);
    l.update(a, 1);
    expect(l.words.has("elephant")).toBe(false);
    expect(l.words.has("the")).toBe(true);
  });

  it("the stored model is a detached copy and rejects another vocabulary", () => {
    const l = new Learner();
    l.vocabSig = "v1";
    l.update(analyze(["ab"], ev(["a", "b"])), 1);
    const snap = l.toJSON() as { bigrams: [string, { n: number }][] };
    l.update(analyze(["ab"], ev(["a", "b"])), 2);
    expect(snap.bigrams.find(([g]) => g === "ab")![1].n).toBe(1);
    expect(Learner.fromJSON(snap, "v1")).not.toBeNull();
    expect(Learner.fromJSON(snap, "v2")).toBeNull();
  });

  it("the backup endpoint only accepts same-origin requests from this machine", () => {
    const ok = { [BACKUP_HEADER]: "1", origin: "http://localhost:5317", "sec-fetch-site": "same-origin" };
    expect(allowed("127.0.0.1", ok)).toBe(true);
    expect(allowed("10.0.0.5", ok)).toBe(false);
    expect(allowed("127.0.0.1", { ...ok, [BACKUP_HEADER]: undefined })).toBe(false);
    expect(allowed("127.0.0.1", { ...ok, origin: "https://evil.example" })).toBe(false);
    expect(allowed("127.0.0.1", { ...ok, "sec-fetch-site": "cross-site" })).toBe(false);
  });
});
