import { describe, expect, it } from "vitest";
import { frontParts, frontSummary, joinFront, stripFrontMatter, validateYaml } from "./yaml";

describe("front matter text", () => {
  const front = "---\ntitle: Hello\ntags: [a, b]\n---\n";
  it("splits and rejoins byte for byte", () => {
    const p = frontParts(front)!;
    expect(p.yaml).toBe("title: Hello\ntags: [a, b]");
    expect(joinFront(p, p.yaml)).toBe(front);
    expect(joinFront(p, "title: X")).toBe("---\ntitle: X\n---\n");
    expect(joinFront(p, "")).toBe("---\n---\n");
  });
  it("keeps CRLF, BOM and a '...' terminator", () => {
    const crlf = "\uFEFF---\r\na: 1\r\nb: 2\r\n...\r\n";
    const p = frontParts(crlf)!;
    expect(p.yaml).toBe("a: 1\nb: 2");
    expect(joinFront(p, p.yaml)).toBe(crlf);
    expect(joinFront(p, "a: 3\nb: 4")).toBe("\uFEFF---\r\na: 3\r\nb: 4\r\n...\r\n");
  });
  it("keeps the trailing newlines of a final `|+` block scalar", () => {
    const keep = "---\ntitle: T\nnotes: |+\n  line\n\n\n---\n# Doc\n";
    const front = keep.slice(0, keep.indexOf("# Doc"));
    const p = frontParts(front)!;
    expect(p.yaml).toBe("title: T\nnotes: |+\n  line\n\n");
    expect(joinFront(p, p.yaml)).toBe(front);
    // an edit elsewhere in the text leaves the kept blank lines alone
    expect(joinFront(p, p.yaml.replace("title: T", "title: U"))).toBe(front.replace("title: T", "title: U"));
    const crlf = frontParts(front.replace(/\n/g, "\r\n"))!;
    expect(joinFront(crlf, crlf.yaml)).toBe(front.replace(/\n/g, "\r\n"));
  });
  it("validates YAML", () => {
    expect(validateYaml("title: ok\nlist:\n  - a\n  - b")).toBeNull();
    expect(validateYaml("")).toBeNull();
    expect(validateYaml("a: [1, 2")).toMatch(/line|bracket|flow|\]/i);
    expect(validateYaml("a: 1\n  b: 2\nc")).not.toBeNull();
  });
  it("strips a leading block only", () => {
    expect(stripFrontMatter("---\na: 1\n---\n\n# T\n")).toBe("# T\n");
    expect(stripFrontMatter("# T\n\n---\nx\n---\n")).toBe("# T\n\n---\nx\n---\n");
  });
  it("summarises", () => {
    expect(frontSummary("title: \"My Doc\"\nx: 1")).toBe("My Doc");
    expect(frontSummary("a: 1\nb: 2")).toBe("a, b");
  });
});
