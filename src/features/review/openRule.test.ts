/** When a review is open (M9). */
import { describe, expect, it } from "vitest";
import { reviewIsOpen, undecided } from "./openRule";

const mine = [{ origin: "in-app" as const }];
const base = { changes: [], proposals: 0, conflict: false, entered: false };

describe("a review is open", () => {
  it("never without something to decide", () => {
    expect(reviewIsOpen(base)).toBe(false);
    expect(reviewIsOpen({ ...base, entered: true })).toBe(false);
  });

  it("by itself for what others did: an agent's or outside change, a proposal, a conflict", () => {
    for (const origin of ["agent", "incoming", "mixed"] as const) expect(reviewIsOpen({ ...base, changes: [{ origin }] })).toBe(true);
    expect(reviewIsOpen({ ...base, proposals: 1 })).toBe(true);
    expect(reviewIsOpen({ ...base, conflict: true })).toBe(true);
  });

  it("for the user's own changes only once they go to one, and then while any is left", () => {
    expect(reviewIsOpen({ ...base, changes: mine })).toBe(false);
    expect(reviewIsOpen({ ...base, changes: mine, entered: true })).toBe(true);
  });

  it("counts changes, proposals and the conflict as what is undecided", () => {
    expect(undecided({ changes: mine, proposals: 2, conflict: true })).toBe(4);
  });
});
