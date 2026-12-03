import { describe, expect, it } from "vitest";
import { commentMode, NARROW_PANE } from "./CommentGutter";

const base = { view: "formatted" as const, showCards: true, hasComments: true, composing: false, width: 1000 };

describe("commentMode", () => {
  it("reserves a column only for a wide Formatted view with threads and cards shown", () => {
    expect(commentMode(base)).toBe("rail");
    expect(commentMode({ ...base, hasComments: false })).toBe("none");
    expect(commentMode({ ...base, showCards: false })).toBe("none");
  });
  it("opens a thread as a popover in Source view", () => {
    expect(commentMode({ ...base, view: "source" })).toBe("popover");
    expect(commentMode({ ...base, view: "source", hasComments: false })).toBe("none");
    expect(commentMode({ ...base, view: "source", showCards: false })).toBe("none");
  });
  it("uses popovers in a narrow pane", () => {
    expect(commentMode({ ...base, width: NARROW_PANE - 1 })).toBe("popover");
    expect(commentMode({ ...base, width: NARROW_PANE })).toBe("rail");
    expect(commentMode({ ...base, width: 500, hasComments: false })).toBe("none");
  });
  it("shows the composer without a column in Source view and with cards hidden", () => {
    expect(commentMode({ ...base, view: "source", composing: true })).toBe("popover");
    expect(commentMode({ ...base, showCards: false, composing: true })).toBe("popover");
    expect(commentMode({ ...base, hasComments: false, composing: true })).toBe("rail");
  });
});
