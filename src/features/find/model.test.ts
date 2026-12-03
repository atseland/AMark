import { describe, expect, it } from "vitest";
import { compile, DEFAULT_FLAGS, expandReplacement, findAll, forEachMatch, lineContext, replaceAllIn } from "./model";

const f = (o: Partial<typeof DEFAULT_FLAGS> = {}) => ({ ...DEFAULT_FLAGS, ...o });

describe("findAll", () => {
  it("finds literal matches case-insensitively with lines and columns", () => {
    const r = findAll("Hello hello\nsecond HELLO", "hello", f());
    expect(r.matches.map((m) => [m.line, m.col, m.from])).toEqual([
      [1, 0, 0],
      [1, 6, 6],
      [2, 7, 19],
    ]);
  });
  it("honours case and whole word flags", () => {
    expect(findAll("Cat cat concat", "cat", f({ caseSensitive: true })).matches).toHaveLength(2);
    expect(findAll("cat concat cat.", "cat", f({ wholeWord: true })).matches).toHaveLength(2);
    expect(findAll("été été2", "été", f({ wholeWord: true })).matches).toHaveLength(1);
  });
  it("treats metacharacters literally unless regex is on", () => {
    expect(findAll("a.b axb", "a.b", f()).matches).toHaveLength(1);
    expect(findAll("a.b axb", "a.b", f({ regex: true })).matches).toHaveLength(2);
    expect(findAll("a/b (c)", "(c)", f()).matches).toHaveLength(1);
  });
  it("reports invalid regexes and skips empty matches", () => {
    const r = findAll("abc", "(", f({ regex: true }));
    expect(r.matches).toEqual([]);
    expect(r.error).toBeTruthy();
    expect(findAll("abc", "x*", f({ regex: true })).matches).toEqual([]);
    expect(compile("", f()).re).toBeNull();
  });
  it("caps the number of matches", () => {
    const r = findAll("a".repeat(50), "a", f(), 10);
    expect(r.matches).toHaveLength(10);
    expect(r.truncated).toBe(true);
  });
});

describe("replacement", () => {
  it("expands capture groups in regex mode only", () => {
    const re = f({ regex: true });
    expect(replaceAllIn("john smith", "(\\w+) (\\w+)", re, "$2, $1")).toEqual({ text: "smith, john", count: 1 });
    expect(replaceAllIn("a1 b2", "[a-z](\\d)", re, "<$&:$1:$$>")).toEqual({ text: "<a1:1:$> <b2:2:$>", count: 2 });
    expect(replaceAllIn("a b", "a", f(), "$1 $&")).toEqual({ text: "$1 $& b", count: 1 });
    expect(expandReplacement(Object.assign(["x", "y"], { groups: { n: "Z" } }), "$<n>", re)).toBe("Z");
  });
  it("replaces all matches case-insensitively", () => {
    expect(replaceAllIn("Foo foo FOO", "foo", f(), "bar")).toEqual({ text: "bar bar bar", count: 3 });
  });
});

describe("lineContext", () => {
  it("returns the line and shortens long ones", () => {
    expect(lineContext("one\ntwo three\nfour", 4, 7)).toBe("two three");
    const long = "x".repeat(300) + "NEEDLE" + "y".repeat(300);
    const c = lineContext(long, 300, 306, 20);
    expect(c.startsWith("…") && c.endsWith("…") && c.includes("NEEDLE")).toBe(true);
  });
});

describe("zero-width regexes", () => {
  const flags = { caseSensitive: false, wholeWord: false, regex: true };
  it("terminate on text with surrogate pairs (an emoji is stepped over as one code point)", () => {
    for (const q of ["^", "$", "(?=a)", "x*", "\\b", "(?:)"]) {
      const r = findAll("a😀b😀😀\n😀", q, flags);
      expect(r.matches.every((m) => m.text !== "")).toBe(true);
    }
    expect(findAll("😀😀😀", "x*", flags).matches).toEqual([]);
    expect(findAll("a😀a", "a|x*", flags).matches.map((m) => m.from)).toEqual([0, 3]);
  });
  it("replaceAllIn skips empty matches and still replaces real ones", () => {
    expect(replaceAllIn("a😀a", "a|x*", flags, "Z")).toEqual({ text: "Z😀Z", count: 2 });
    expect(replaceAllIn("😀", "^", flags, "Z")).toEqual({ text: "😀", count: 0 });
  });
  it("forEachMatch is bounded", () => {
    // a pathological callback-free scan over many empty matches must still return
    expect(forEachMatch(/(?:)/gu, "a".repeat(5000), () => true)).toBe(true);
  });
});
