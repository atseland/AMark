/**
 * Review items by place: how many sit under each heading (the outline), and which one a folder
 * search hit is inside (the search results). Pure.
 */
import { findAll, type FindFlags } from "../find/model";
import type { ReviewItem } from "./items";
import { lineOf } from "./blocks";

/** How many items stand under each heading (up to the next one), for headings given by their line (1-based, in order). */
export function countsByHeading(text: string, headingLines: readonly number[], items: readonly Pick<ReviewItem, "from">[]): number[] {
  const out = headingLines.map(() => 0);
  for (const item of items) {
    const line = lineOf(text, item.from);
    let at = -1;
    while (at + 1 < headingLines.length && headingLines[at + 1]! <= line) at++;
    if (at >= 0) out[at]!++;
  }
  return out;
}

export interface HitTag {
  tag: string;
  letter: string;
  name: string;
}

/**
 * The pending change or comment a match on line `line` (1-based) of `text` is inside. `ranges`: the
 * matches within the line as the search showed it; used when it is the whole line.
 */
export function tagOfHit(text: string, items: readonly ReviewItem[], line: number, shown: string, ranges: ReadonlyArray<readonly [number, number]>): HitTag | null {
  let start = 0;
  for (let n = 1; n < line; n++) {
    const next = text.indexOf("\n", start);
    if (next < 0) return null;
    start = next + 1;
  }
  const end = text.indexOf("\n", start);
  const full = text.slice(start, end < 0 ? text.length : end).replace(/\r$/, "");
  const spans: Array<[number, number]> = full === shown.replace(/\r$/, "") && ranges.length ? ranges.map(([a, b]) => [start + a, start + b]) : [[start, start + full.length]];
  const hits = (from: number, to: number) => spans.some(([a, b]) => a < to && b > from);
  for (const i of items) {
    if (i.kind === "change" && i.change.curTo > i.change.curFrom && hits(i.change.curFrom, i.change.curTo)) return { tag: i.tag, letter: i.entry.letter, name: "inside a pending change" };
  }
  for (const i of items) {
    if (i.kind !== "comment") continue;
    if (hits(i.comment.open.from, i.comment.end.to)) return { tag: i.tag, letter: "C", name: "inside a comment" };
  }
  return null;
}

export interface ProposedHit {
  tag: string;
  line: string;
  ranges: Array<[number, number]>;
}

/** Matches in text that is only proposed (it is not in the file, so the folder search cannot see it). */
export function proposedHits(items: readonly ReviewItem[], query: string, flags: FindFlags): ProposedHit[] {
  const out: ProposedHit[] = [];
  for (const i of items) {
    if (i.kind !== "proposal") continue;
    for (const part of i.parts) {
      for (const line of part.newText.split("\n")) {
        const { matches } = findAll(line, query, flags);
        if (matches.length) out.push({ tag: i.tag, line, ranges: matches.map((m) => [m.from, m.to] as [number, number]) });
      }
    }
  }
  return out.slice(0, 20);
}
