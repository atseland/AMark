import { describe, expect, it } from "vitest";
import { protectMarkers, unprotectMarkers } from "./protect";

const M = '<!--amark: {"author":"A","time":"t"}@@c-->';

describe("protectMarkers", () => {
  it("prefixes markers that start a block and round-trips", () => {
    const md = `${M}Start<!--amark-end--> x\n\n- ${M}item<!--amark-end-->\n\n> ${M}quote<!--amark-end-->\n\n  1. ${M}n<!--amark-end-->\n\nmid ${M}z<!--amark-end-->\n`;
    const p = protectMarkers(md);
    expect(p).not.toBe(md);
    expect(p.match(/\u200b/g)).toHaveLength(4);
    expect(p).toContain(`mid ${M}`);
    expect(unprotectMarkers(p)).toBe(md);
  });
  it("leaves other text alone", () => {
    expect(protectMarkers("plain <!-- note --> text")).toBe("plain <!-- note --> text");
    expect(unprotectMarkers("a\u200bb")).toBe("a\u200bb");
  });
});

describe("zero-width space ownership", () => {
  const M = '<!--amark: x-->a<!--amark-end-->';
  it("strips only the padding it added", () => {
    // author's own ZWSP before a marker mid-line, and at block start, survive the round trip
    for (const md of [`text \u200b${M}\n`, `\u200b${M}\n`, `> \u200b${M}\n`, `- ${M}\n`, `${M}\n`, `a\u200bb\n`]) {
      expect(unprotectMarkers(protectMarkers(md))).toBe(md);
    }
    expect(protectMarkers(`${M}\n`)).toBe(`\u200b${M}\n`);
    expect(protectMarkers(`\u200b${M}\n`)).toBe(`\u200b\u200b${M}\n`);
  });
});
