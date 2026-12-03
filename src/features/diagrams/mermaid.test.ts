import { describe, expect, it } from "vitest";
import { findMermaidFences, previewHtml } from "./mermaid";

describe("mermaid fences", () => {
  it("finds fenced diagrams with their offsets", () => {
    const md = "text\n\n```mermaid\ngraph TD\n  A-->B\n```\n\nmore\n\n~~~ mermaid\nsequenceDiagram\n~~~\n\n```js\nlet x\n```\n";
    const f = findMermaidFences(md);
    expect(f.map((x) => x.source)).toEqual(["graph TD\n  A-->B", "sequenceDiagram"]);
    expect(md.slice(f[0]!.from, f[0]!.to)).toBe("```mermaid\ngraph TD\n  A-->B\n```");
  });
  it("does not treat other languages or nested text as diagrams", () => {
    expect(findMermaidFences("```js\nmermaid\n```\n")).toEqual([]);
    expect(findMermaidFences("```mermaidx\na\n```\n").length).toBe(0);
  });
  it("shows errors inline, escaped", () => {
    expect(previewHtml({ ok: false, error: "<b>bad</b>" })).toContain("&#60;b&#62;bad");
  });
});
