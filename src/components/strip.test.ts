import { describe, expect, it } from "vitest";
import { clampToViewport } from "../lib/clamp";
import { formatFit } from "../features/workspace/formatFit";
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
  it("shows the formatting buttons that fit, leaving room for the menu", () => {
    expect(formatFit(400, 7, [3])).toBe(7);
    expect(formatFit(221, 7, [3])).toBe(7);
    expect(formatFit(220, 7, [3])).toBe(5);
    expect(formatFit(120, 7, [3])).toBe(3);
    expect(formatFit(40, 7, [3])).toBe(0);
    expect(formatFit(0, 7, [3])).toBe(0);
  });

  it("counts every separator that comes before a shown button", () => {
    expect(formatFit(322, 10, [4, 7])).toBe(10);
    expect(formatFit(321, 10, [4, 7])).toBe(8);
    expect(formatFit(165, 10, [4, 7])).toBe(4);
  });

  it("keeps a menu inside the window", () => {
    expect(clampToViewport(100, 100, 170, 150, 900, 620)).toEqual({ x: 100, y: 100 });
    expect(clampToViewport(880, 600, 170, 150, 900, 620)).toEqual({ x: 724, y: 464 });
    expect(clampToViewport(-20, -5, 170, 150, 900, 620)).toEqual({ x: 6, y: 6 });
    // Taller than the window: at the top.
    expect(clampToViewport(10, 300, 100, 900, 900, 620).y).toBe(6);
  });
});
