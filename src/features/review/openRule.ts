/**
 * When is a review open for a file? (M9; the review bar takes the formatting bar's place, the tags
 * stand in the text, the cards in the margin.)
 *
 * A file has something to decide when it has at least one undecided item against its baseline: a
 * pending change, an open proposal, or a conflict with the file on disk. Comments are not decisions
 * and never open a review by themselves.
 *
 * The review opens by itself when any of that is somebody else's: a change by the agent or from
 * outside, a proposal, a conflict. Changes the user typed alone do not open it (the bar and the tags
 * would appear under the caret at the first keystroke); the user opens it by going to one of them
 * (⌥⌘→, a click on the change, its card). Once open it stays open while anything is undecided,
 * the user's own changes included, and closes with the last decision.
 */
import type { Change } from "./changes";

/** Changes somebody else made. What the user types does not count. */
export const fromOthers = (changes: readonly Pick<Change, "origin">[]): boolean => changes.some((c) => c.origin !== "in-app");

export interface OpenInput {
  changes: readonly Pick<Change, "origin">[];
  proposals: number;
  conflict: boolean;
  /** The user went to an item of this file, or the review was open a moment ago. */
  entered: boolean;
}

export function undecided(o: Pick<OpenInput, "changes" | "proposals" | "conflict">): number {
  return o.changes.length + o.proposals + (o.conflict ? 1 : 0);
}

export function reviewIsOpen(o: OpenInput): boolean {
  if (!undecided(o)) return false;
  return o.entered || o.proposals > 0 || o.conflict || fromOthers(o.changes);
}
