import { describe, expect, it } from "vitest";
import { commentMode } from "./CommentGutter";

const base = { showCards: true, hasComments: true, composing: false, lane: true };

describe("commentMode", () => {
  it("uses the margin's lane for a document with threads and cards shown, in both views", () => {
    expect(commentMode(base)).toBe("lane");
    expect(commentMode({ ...base, hasComments: false })).toBe("none");
    expect(commentMode({ ...base, showCards: false })).toBe("none");
  });
  it("uses popovers while the margin is a strip", () => {
    expect(commentMode({ ...base, lane: false })).toBe("popover");
    expect(commentMode({ ...base, lane: false, hasComments: false })).toBe("none");
  });
  it("shows the composer as a popover without a lane", () => {
    expect(commentMode({ ...base, composing: true })).toBe("lane");
    expect(commentMode({ ...base, showCards: false, composing: true })).toBe("popover");
    expect(commentMode({ ...base, lane: false, hasComments: false, composing: true })).toBe("popover");
    expect(commentMode({ ...base, hasComments: false, composing: true })).toBe("lane");
  });
});
