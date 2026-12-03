import { describe, expect, it } from "vitest";
import { dragTarget, type Span } from "./reorder";

const spans = (...widths: number[]): Span[] => {
  let left = 0;
  return widths.map((width) => {
    const s = { left, width };
    left += width;
    return s;
  });
};

describe("dragTarget", () => {
  const tabs = spans(100, 100, 100, 100);
  it("moves only past the middle of a neighbour", () => {
    expect(dragTarget(tabs, 0, 149)).toBe(0);
    expect(dragTarget(tabs, 0, 151)).toBe(1);
    expect(dragTarget(tabs, 3, 251)).toBe(3);
    expect(dragTarget(tabs, 3, 249)).toBe(2);
  });
  it("jumps over several tabs and stops at the ends", () => {
    expect(dragTarget(tabs, 0, 9999)).toBe(3);
    expect(dragTarget(tabs, 3, -50)).toBe(0);
    expect(dragTarget(tabs, 1, 150)).toBe(1);
    expect(dragTarget([], 0, 10)).toBe(0);
  });
  it("does not flicker between tabs of different widths", () => {
    // A (60) dragged over B (200): after the move the same pointer position keeps it there.
    expect(dragTarget(spans(60, 200), 0, 161)).toBe(1);
    expect(dragTarget(spans(200, 60), 1, 161)).toBe(1);
    // B (200) dragged left over A (60).
    expect(dragTarget(spans(60, 200), 1, 29)).toBe(0);
    expect(dragTarget(spans(200, 60), 0, 29)).toBe(0);
  });
});
