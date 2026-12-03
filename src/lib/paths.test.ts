import { describe, expect, it } from "vitest";
import { basename, dirname, fileNameFromTitle, isInside, isMarkdownPath, join, remapPath, titleFromMarkdown } from "./paths";

describe("paths", () => {
  it("splits and joins", () => {
    expect(basename("/a/b/c.md")).toBe("c.md");
    expect(dirname("/a/b/c.md")).toBe("/a/b");
    expect(dirname("/c.md")).toBe("/");
    expect(join("/a/", "b")).toBe("/a/b");
    expect(join("/a", "b")).toBe("/a/b");
  });
  it("detects markdown", () => {
    expect(isMarkdownPath("x.MD")).toBe(true);
    expect(isMarkdownPath("x.markdown")).toBe(true);
    expect(isMarkdownPath("x.txt")).toBe(false);
  });
  it("checks containment without prefix confusion", () => {
    expect(isInside("/a/b", "/a/b/c")).toBe(true);
    expect(isInside("/a/b", "/a/bc")).toBe(false);
  });
  it("remaps paths on rename", () => {
    expect(remapPath("/a/b/c.md", "/a/b", "/a/z")).toBe("/a/z/c.md");
    expect(remapPath("/a/bc.md", "/a/b", "/a/z")).toBe("/a/bc.md");
  });
  it("derives titles", () => {
    expect(titleFromMarkdown("\n## Hello *world*\nmore")).toBe("Hello world");
    expect(titleFromMarkdown("   \n")).toBe("Untitled");
    expect(fileNameFromTitle("a/b: c")).toBe("a b c.md");
  });
});
