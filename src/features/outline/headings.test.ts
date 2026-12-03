import { describe, expect, it } from "vitest";
import { buildTree, extractHeadings, headingAtLine } from "./headings";

describe("extractHeadings", () => {
  it("handles setext headings, headings in quotes and lists, and skips code and front matter", () => {
    const md = "---\ntitle: x\n---\n\nSetext\n======\n\n> ## Quoted\n\n- ### In list\n\n```\n# code\n```\n\nSub\n---\n";
    expect(extractHeadings(md)).toEqual([
      { level: 1, text: "Setext", line: 5, slug: "setext" },
      { level: 2, text: "Quoted", line: 8, slug: "quoted" },
      { level: 3, text: "In list", line: 10, slug: "in-list" },
      { level: 2, text: "Sub", line: 16, slug: "sub" },
    ]);
  });
  it("returns plain text of inline formatting", () => {
    expect(extractHeadings("# A *b* `c` [d](http://x)\n")[0]?.text).toBe("A b c d");
  });
});

describe("extractHeadings and anchors", () => {
  it("leaves comment markers and tags out of the text and the slug", () => {
    const md = '## <!--amark: {"author":"A","time":"t"}@@why-->Plan<!--amark-end--> B <br>\n';
    expect(extractHeadings(md)[0]).toMatchObject({ text: "Plan B", slug: "plan-b" });
  });
  it("treats a line break inside a setext heading as a space", () => {
    expect(extractHeadings("One\\\ntwo\n===\n")[0]).toMatchObject({ text: "One two", slug: "one-two" });
    expect(extractHeadings("One\ntwo\n===\n")[0]).toMatchObject({ text: "One two", slug: "one-two" });
  });
  it("numbers repeated headings in document order", () => {
    expect(extractHeadings("# Use\n## Use\n## Use\n").map((h) => h.slug)).toEqual(["use", "use-1", "use-2"]);
  });
  it("keeps an image's alternative text in the outline but not in the anchor", () => {
    expect(extractHeadings("# ![logo](a.png) Home\n")[0]).toMatchObject({ text: "logo Home", slug: "home" });
  });
});

describe("buildTree", () => {
  const hs = extractHeadings("# A\n## B\n### C\n## D\n# E\n");
  it("nests by level and honours depth", () => {
    const t = buildTree(hs, 6);
    expect(t.map((n) => n.heading.text)).toEqual(["A", "E"]);
    expect(t[0]!.children.map((n) => n.heading.text)).toEqual(["B", "D"]);
    expect(t[0]!.children[0]!.children[0]!.heading.text).toBe("C");
    const shallow = buildTree(hs, 2);
    expect(shallow[0]!.children[0]!.children).toEqual([]);
  });
  it("finds the heading at a line", () => {
    expect(headingAtLine(hs, 1)).toBe(0);
    expect(headingAtLine(hs, 3)).toBe(2);
    expect(headingAtLine(hs, 99)).toBe(4);
    expect(headingAtLine([], 3)).toBe(-1);
  });
});
