import { describe, expect, it } from "vitest";
import { align, posEnd, posStart } from "./align";

function positions(P: string): number[] {
  return Array.from(P, (_c, i) => i + 1);
}

describe("align", () => {
  it("maps rendered text onto Markdown source", () => {
    const M = "# Title\n\nSome **bold** and [a link](http://x.y/z) here.\n";
    const P = "Title\nSome bold and a link here.";
    const al = align(P, positions(P), M);
    const at = (needle: string, from = 0) => M.indexOf(needle, from);
    // 'bold' starts at its source offset
    const b = at("bold");
    expect(posStart(al, b, -1)).toBe(P.indexOf("bold") + 1);
    expect(posEnd(al, b + 4, -1)).toBe(P.indexOf("bold") + 4 + 1);
    // 'here' after the link target is found despite the long URL
    expect(posStart(al, at("here"), -1)).toBe(P.indexOf("here") + 1);
  });

  it("skips zero-width helpers and tolerates unmatched characters", () => {
    const M = "AT&amp;T rocks";
    const P = "​AT&T rocks";
    const al = align(P, positions(P), M);
    expect(posStart(al, M.indexOf("rocks"), -1)).toBe(P.indexOf("rocks") + 1);
  });
});

describe("align drift", () => {
  it("does not jump to a distant copy of a missing character", () => {
    const M = "Fish &copy; chips are fine.\n\nLater a © sign and more words here.";
    const P = "Fish © chips are fine.\nLater a © sign";
    const pPos = [...P].map((_, i) => i + 1);
    const al = align(P, pPos, M);
    const k = M.indexOf("chips");
    expect(M.slice(al.mm[al.mm.findIndex((m) => m >= k)]!, k + 5)).toBe("chips");
    expect(al.pp[al.mm.findIndex((m) => m >= k)]).toBe(P.indexOf("chips") + 1);
  });
});
