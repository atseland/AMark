import { describe, expect, it } from "vitest";
import { findHeadingLine, insertText, lineCount, replaceLines, replaceString, sliceDocument } from "./textOps";

describe("lineCount", () => {
  it("ignores the trailing newline", () => {
    expect(lineCount("")).toBe(0);
    expect(lineCount("a")).toBe(1);
    expect(lineCount("a\n")).toBe(1);
    expect(lineCount("a\nb")).toBe(2);
    expect(lineCount("a\n\n")).toBe(2);
  });
});

describe("sliceDocument", () => {
  const t = "one\ntwo\nthree\n";
  it("returns everything by default", () => {
    expect(sliceDocument(t, {})).toEqual({ body: "one\ntwo\nthree", total: 3, from: 1, to: 3 });
  });
  it("numbers lines and honours ranges", () => {
    const s = sliceDocument(t, { lineNumbers: true, startLine: 2, endLine: 3 });
    expect(s.body).toBe("2\ttwo\n3\tthree");
    expect(s.from).toBe(2);
  });
  it("clamps out-of-range ends", () => {
    expect(sliceDocument(t, { endLine: 99 }).to).toBe(3);
  });
});

describe("replaceString", () => {
  it("replaces a unique string", () => {
    const r = replaceString("Hello world", "world", "there", false);
    expect(r).toEqual({ ok: true, text: "Hello there", count: 1 });
  });
  it("rejects a missing string", () => {
    const r = replaceString("abc", "x", "y", false);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("not found");
  });
  it("rejects an ambiguous string and names the lines", () => {
    const r = replaceString("a\nfoo\nb\nfoo\n", "foo", "bar", false);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/2 times \(lines 2, 4\)/);
  });
  it("replace_all replaces every occurrence", () => {
    expect(replaceString("foo foo", "foo", "x", true)).toEqual({ ok: true, text: "x x", count: 2 });
  });
  it("deletes with an empty new_string and rejects no-ops", () => {
    expect(replaceString("a b", " b", "", false)).toEqual({ ok: true, text: "a", count: 1 });
    expect(replaceString("a", "a", "a", false).ok).toBe(false);
    expect(replaceString("a", "", "b", false).ok).toBe(false);
  });
  it("treats $ patterns literally", () => {
    expect(replaceString("cost", "cost", "$& $1", false)).toEqual({ ok: true, text: "$& $1", count: 1 });
  });
});

describe("replaceLines", () => {
  const t = "a\nb\nc\n";
  it("replaces a range and keeps the trailing newline", () => {
    expect(replaceLines(t, 2, 2, "B")).toEqual({ ok: true, text: "a\nB\nc\n" });
    expect(replaceLines(t, 2, 3, "x\ny")).toEqual({ ok: true, text: "a\nx\ny\n" });
  });
  it("inserts with end = start - 1 and deletes with empty text", () => {
    expect(replaceLines(t, 2, 1, "new")).toEqual({ ok: true, text: "a\nnew\nb\nc\n" });
    expect(replaceLines(t, 2, 2, "")).toEqual({ ok: true, text: "a\nc\n" });
  });
  it("can append after the last line", () => {
    expect(replaceLines(t, 4, 3, "d")).toEqual({ ok: true, text: "a\nb\nc\nd\n" });
  });
  it("validates ranges", () => {
    expect(replaceLines(t, 0, 1, "x").ok).toBe(false);
    expect(replaceLines(t, 2, 9, "x").ok).toBe(false);
    expect(replaceLines(t, 3, 1, "x").ok).toBe(false);
  });
});

describe("insertText", () => {
  it("appends a new block at the end", () => {
    expect(insertText("# T\n\nBody\n", "Hello", "end")).toEqual({ ok: true, text: "# T\n\nBody\n\nHello\n" });
    expect(insertText("# T\nBody", "Hello", "end")).toEqual({ ok: true, text: "# T\nBody\n\nHello\n" });
  });
  it("handles an empty document", () => {
    expect(insertText("", "Hello", "end")).toEqual({ ok: true, text: "Hello\n" });
  });
  it("prepends at the start", () => {
    expect(insertText("Body\n", "Top", "start")).toEqual({ ok: true, text: "Top\n\nBody\n" });
  });
  it("inserts after a line, exactly", () => {
    expect(insertText("a\nb\n", "x", "after_line", 1)).toEqual({ ok: true, text: "a\nx\nb\n" });
    expect(insertText("a\nb\n", "x", "after_line", 0)).toEqual({ ok: true, text: "x\na\nb\n" });
    expect(insertText("a\nb\n", "x", "after_line", 3).ok).toBe(false);
    expect(insertText("a\nb\n", "x", "after_line").ok).toBe(false);
  });
});

describe("findHeadingLine", () => {
  const t = "# Title\n\ntext\n\n## Second part ##\n";
  it("finds headings case-insensitively", () => {
    expect(findHeadingLine(t, "title")).toBe(1);
    expect(findHeadingLine(t, "## Second Part")).toBe(5);
    expect(findHeadingLine(t, "missing")).toBeNull();
  });
});
