import { describe, expect, it } from "vitest";
import { extractHeadings } from "./outline";

describe("extractHeadings", () => {
  it("finds ATX headings and ignores code fences and front matter", () => {
    const md = "---\ntitle: x\n# not a heading\n---\n# One\ntext\n```\n# in code\n```\n## Two *em* ##\n";
    expect(extractHeadings(md)).toEqual([
      { level: 1, text: "One", line: 5, slug: "one" },
      { level: 2, text: "Two em", line: 10, slug: "two-em" },
    ]);
  });
});
