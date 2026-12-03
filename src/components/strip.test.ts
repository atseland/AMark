import { describe, expect, it } from "vitest";
import { clampToViewport } from "../lib/clamp";
import { formatFit, TOOL_WIDTHS } from "../features/workspace/formatFit";
import { TOOLS } from "../features/workspace/formatTools";
import { revealScroll, rovingTarget, splitName } from "./strip";

describe("tab rows", () => {
  it("moves with the arrows, wrapping, and with Home / End", () => {
    expect(rovingTarget("ArrowRight", 2, 3)).toBe(0);
    expect(rovingTarget("ArrowLeft", 0, 3)).toBe(2);
    expect(rovingTarget("Home", 2, 3)).toBe(0);
    expect(rovingTarget("End", 0, 3)).toBe(2);
    expect(rovingTarget("a", 0, 3)).toBeNull();
    expect(rovingTarget("ArrowRight", 0, 0)).toBeNull();
  });

  it("scrolls as little as possible to show a tab, clear of the fade", () => {
    expect(revealScroll(0, 400, 100, 140)).toBe(0);
    expect(revealScroll(0, 400, 1000, 140)).toBe(1000 + 140 + 24 - 400);
    expect(revealScroll(900, 400, 100, 140)).toBe(76);
    expect(revealScroll(900, 400, 0, 140)).toBe(0);
    // Narrower than the tab: its start.
    expect(revealScroll(0, 90, 280, 140)).toBe(280);
    expect(revealScroll(0, 150, 280, 140)).toBe(280 + 140 + 5 - 150);
  });

  it("keeps the end of a long name", () => {
    expect(splitName("notes.md")).toEqual(["notes.md", ""]);
    expect(splitName("chapter-introduction-07.md")).toEqual(["chapter-introducti", "on-07.md"]);
    expect(splitName("a-very-long-name-😀😀.md").join("")).toBe("a-very-long-name-😀😀.md");
  });
});

describe("toolbar and menus", () => {
  it("shows the formatting buttons that fit; the rest go into More", () => {
    const ids = TOOLS.map((t) => t.id);
    const all = ids.reduce((n, id) => n + TOOL_WIDTHS[id]!, 0);
    expect(formatFit(all, ids)).toBe(ids.length);
    expect(formatFit(all - 1, ids)).toBe(ids.length - 1);
    // The four letters first; Link, Image and Comment give way before them.
    expect(formatFit(140, ids)).toBe(4);
    expect(formatFit(0, ids)).toBe(0);
    expect(formatFit(-50, ids)).toBe(0);
  });

  it("keeps a menu inside the window", () => {
    expect(clampToViewport(100, 100, 170, 150, 900, 620)).toEqual({ x: 100, y: 100 });
    expect(clampToViewport(880, 600, 170, 150, 900, 620)).toEqual({ x: 724, y: 464 });
    expect(clampToViewport(-20, -5, 170, 150, 900, 620)).toEqual({ x: 6, y: 6 });
    // Taller than the window: at the top.
    expect(clampToViewport(10, 300, 100, 900, 900, 620).y).toBe(6);
  });
});
