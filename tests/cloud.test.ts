import { describe, expect, it } from "vitest";
import { parseCode, uploadable } from "../src/io/cloud";
import type { RoundRecord } from "../src/core/types";
import { b64ToBytes, badRound, bytesToB64, type RoundUpload } from "../server/worker";

describe("online sync", () => {
  it("parses sync codes and keeps personal text local", () => {
    const code = "a".repeat(32) + "." + "b".repeat(64);
    expect(parseCode(` ${code.toUpperCase()} `)).toEqual({ id: "a".repeat(32), token: "b".repeat(64) });
    expect(parseCode("nope")).toBeNull();
    expect(uploadable({ sources: ["natural", "review"] } as RoundRecord)).toBe(true);
    expect(uploadable({ sources: ["custom", "custom"] } as RoundRecord)).toBe(false);
  });

  it("validates uploads on the server", () => {
    const good: RoundUpload = { id: 3, ts: 1, date: "2026-12-29", kind: "words", purpose: "practice", wpm: 80, acc: 0.9, ms: 1, v: "x", data: "AAAA" };
    expect(badRound(good)).toBeNull();
    expect(badRound({ ...good, id: -1 })).toBe("id");
    expect(badRound({ ...good, date: "yesterday" })).toBe("ts/date");
    expect(badRound({ ...good, kind: "DROP TABLE" })).toBe("kind");
    expect(badRound({ ...good, data: "A".repeat(200_000) })).toBe("size");
    const bytes = new Uint8Array([0, 1, 2, 250, 255]);
    expect([...b64ToBytes(bytesToB64(bytes))]).toEqual([...bytes]);
  });
});
