import { describe, expect, it } from "vitest";
import { caption } from "../src/coach/insights";
import { buildPassagePrompt, describeTarget, normalizeText, parsePassages, pickPassage, type Passage } from "../src/gen/ai-text";
import { Generator } from "../src/gen/generator";
import { seeded } from "../src/gen/rng";
import { Learner } from "../src/model/learner";
import { Vocab } from "../src/model/vocab";
import { DEFAULT_POLICY } from "../src/policy/policy";
import { prune } from "../server/backup-plugin";

describe("backup pruning", () => {
  it("keeps the last 7 daily and the first backup of each of the last 12 months", () => {
    const files: string[] = [];
    for (let d = 0; d < 400; d++) {
      const date = new Date(Date.UTC(2025, 0, 1) + d * 86_400_000).toISOString().slice(0, 10);
      files.push(`typing-trainer-${date}.json.gz`);
    }
    files.push("unrelated.txt", "typing-trainer-2026-01-01.json.gz.tmp");
    const drop = new Set(prune(files));
    const kept = files.filter((f) => f.startsWith("typing-trainer-") && f.endsWith(".gz") && !drop.has(f));
    // Files run 2025-01-01 .. 2026-02-04. Kept: the 7 newest days (Jan 29 - Feb 4) plus the
    // first file of each of the 12 newest months (2025-03 .. 2026-02); Feb 1 is in both sets.
    expect(kept).toHaveLength(7 + 12 - 1);
    expect(drop.has("unrelated.txt")).toBe(false);
    expect(kept).toContain(files[399]);
    expect(kept.some((f) => f.includes("-01.json.gz"))).toBe(true);
  });
});

describe("AI passages", () => {
  const targets = ["ght", " wh", "ly ", ", "];

  it("describes targets and builds a prompt", () => {
    expect(describeTarget(" wh")).toBe('words starting with "wh"');
    expect(describeTarget("ly ")).toBe('words ending in "ly"');
    expect(describeTarget("ght")).toBe('"ght" inside words');
    expect(describeTarget(", ")).toBe('the character sequence ", "');
    const { user } = buildPassagePrompt(["chat", "code"], "Rust", targets, 6);
    expect(user).toMatch(/in one of: Rust/);
    expect(user).toMatch(/Write 6 passages/);
  });

  it("validates, normalises and records the targets each passage contains", () => {
    const raw = JSON.stringify({
      passages: [
        { register: "chat", text: "honestly i thought we\u2019d grab lunch tonight, which works if you\u2019re free. let me know what you think, no rush at all really" },
        { register: "code", text: "const height = getHeight(box);\nif (height > 10) {\n  return whatever;\n}" },
        { register: "chat", text: "too short" },
        { register: "poetry", text: "a perfectly fine sentence that is long enough but has an unknown register here ok" },
        { register: "email", text: "this passage contains none of the requested things at all so it gets dropped by validation" },
        { register: "email", text: "caf\u00e9 is fine but non ascii like \u4e2d\u6587 must be rejected because it cannot be typed here at all, nightly" },
      ],
    });
    const ps = parsePassages("here you go:\n" + raw, ["chat", "email", "code"], targets, "m", 1000);
    expect(ps.map((p) => p.register)).toEqual(["chat", "code"]);
    expect(ps[0].text).toContain("we'd");
    expect(ps[0].targets).toEqual(expect.arrayContaining(["ght", " wh", "ly ", ", "]));
    expect(ps[1].kind).toBe("code");
    expect(ps[1].text).toBe("const height = getHeight(box);\nif (height > 10) {\n  return whatever;\n}");
    expect(normalizeText("a\n  b\t c")).toBe("a b c");
  });

  it("is used by the generator when cached, and falls back otherwise", () => {
    const v = new Vocab([["the", 7], ["of", 6.9], ["and", 6.8], ["light", 5], ["which", 5.5]]);
    const g = new Generator(v, { train: ["The light was bright."], heldout: [] }, () => new Learner());
    const pool: Passage[] = [{ id: "a", register: "email", kind: "prose", text: "Thanks for the light update, which helps a lot.", targets: ["ght"], createdAt: Date.now(), model: "m" }];
    g.aiSource = (kind, focus) => {
      const p = pickPassage(pool, kind, focus);
      if (p) pool.splice(pool.indexOf(p), 1);
      return p;
    };
    const policy = { ...DEFAULT_POLICY, params: { ...DEFAULT_POLICY.params, kindWeights: { words: 0, prose: 1, code: 0 }, aiShare: 1 } };
    const first = g.practice(policy, seeded(1));
    expect(first.register).toBe("email");
    expect(first.sources.every((s) => s === "ai")).toBe(true);
    expect(caption(first)).toBe("email  ·  AI-written for ‘ght’");
    const second = g.practice(policy, seeded(2));
    expect(second.register).toBeUndefined();
    expect(second.kind).toBe("prose");
  });
});
