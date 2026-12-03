import { describe, expect, it } from "vitest";
import { findMatches, pieces, validRange } from "./highlight";

describe("search in the captured text", () => {
  it("finds without regard to case, literally, with positions in UTF-16 units", () => {
    expect(findMatches("😀 Ab.c ab.C abxc", "ab.c")).toEqual([
      { start: 3, end: 7 },
      { start: 8, end: 12 },
    ]);
    expect(findMatches("İİ x", "x")).toEqual([{ start: 3, end: 4 }]);
    expect(findMatches("aaaa", "aa")).toHaveLength(2);
    expect(findMatches("abc", "")).toEqual([]);
    expect(findMatches("aaaa", "a", 3)).toHaveLength(3);
  });
});

describe("marking", () => {
  const text = "one two three";
  it("accepts only ranges inside the text", () => {
    expect(validRange(text, 4, 7)).toEqual({ start: 4, end: 7 });
    for (const [a, b] of [[null, 3], [3, null], [-1, 3], [5, 5], [6, 2], [0, 99], [0.5, 3]] as const) expect(validRange(text, a, b)).toBeNull();
  });
  it("cuts at the quote and at the matches, also where they overlap, and loses nothing", () => {
    const parts = pieces(text, { start: 4, end: 13 }, [
      { start: 2, end: 5 },
      { start: 8, end: 10 },
    ]);
    expect(parts.map((p) => p.text).join("")).toBe(text);
    expect(parts.map((p) => [p.text, p.quote, p.match])).toEqual([
      ["on", false, null],
      ["e ", false, 0],
      ["t", true, 0],
      ["wo ", true, null],
      ["th", true, 1],
      ["ree", true, null],
    ]);
  });
  it("is one piece without marks, none for no text", () => {
    expect(pieces(text, null, [])).toEqual([{ start: 0, text, quote: false, match: null }]);
    expect(pieces("", null, [])).toEqual([]);
  });
});
