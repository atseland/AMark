import { describe, expect, it } from "vitest";
import { detectEol, fromEditor, toEditor } from "./eol";

describe("line endings at the Source boundary", () => {
  it("round trips CRLF with and without a final newline", () => {
    for (const t of ["a\r\nb\r\n", "a\r\nb", "a\r\n\r\nb\r\n", "\r\n"]) {
      const eol = detectEol(t)!;
      expect(eol).toBe("\r\n");
      expect(fromEditor(toEditor(t), eol)).toBe(t);
    }
  });
  it("leaves LF text alone and detects no line break", () => {
    expect(detectEol("a\nb\n")).toBe("\n");
    expect(toEditor("a\nb\n")).toBe("a\nb\n");
    expect(detectEol("single line")).toBeNull();
    expect(fromEditor("a\nb", "\n")).toBe("a\nb");
  });
  it("the editor-space comparison is what decides whether to dispatch", () => {
    const value = "x\r\ny\r\n";
    expect(toEditor(value)).toBe("x\ny\n"); // equals CodeMirror's doc.toString(): no transaction on open
  });
});
