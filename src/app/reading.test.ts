import { describe, expect, it } from "vitest";
import { applyReading, readingValue, readingVars } from "./reading";

describe("reading settings", () => {
  it("falls back and clamps", () => {
    expect(readingValue("body_font_size", undefined)).toBe(17);
    expect(readingValue("body_font_size", "20")).toBe(17);
    expect(readingValue("body_font_size", 99)).toBe(20);
    expect(readingValue("line_height", 1)).toBe(1.5);
    expect(readingValue("line_height", 1.65)).toBe(1.65);
    expect(readingValue("column_width", 40)).toBe(60);
    expect(readingValue("column_width", Number.NaN)).toBe(70);
  });

  it("derives the CSS variables, with whole-pixel line heights", () => {
    expect(readingVars({})).toEqual({
      "--measure": "70ch",
      "--text-body": "17px",
      "--lh-body": "27px",
      "--text-source": "14px",
      "--lh-source": "22px",
      "--text-code": "14px",
      "--lh-code": "21px",
    });
    expect(readingVars({ body_font_size: 20, line_height: 1.8, column_width: 90 })).toMatchObject({ "--measure": "90ch", "--lh-body": "36px", "--text-source": "17px" });
  });

  it("applies them to the element", () => {
    const el = document.createElement("div");
    applyReading({ body_font_size: 15 }, el);
    expect(el.style.getPropertyValue("--text-body")).toBe("15px");
    expect(el.style.getPropertyValue("--measure")).toBe("70ch");
  });
});
