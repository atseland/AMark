/** Where in the open document a proposal wants to change something (to show it when its card is clicked). */
import { diffText } from "../review/diff";

export interface Range {
  from: number;
  to: number;
}

function lineAround(text: string, from: number, to: number): Range {
  let s = text.lastIndexOf("\n", from - 1) + 1;
  const nl = text.indexOf("\n", Math.max(s, to > from && text[to - 1] === "\n" ? to - 1 : to));
  let e = nl < 0 ? text.length : nl;
  // An insertion between blocks has no text of its own: the block above it is the place.
  while (text.slice(s, e).trim() === "" && s > 0) {
    e = s - 1;
    s = text.lastIndexOf("\n", e - 1) + 1;
  }
  return { from: s, to: e };
}

/** The offset in `next` of offset `at` of `prev`. */
export function moved(prev: string, next: string, at: number): number {
  let shift = 0;
  for (const h of diffText(prev, next)) {
    if (h.aTo <= at) shift = h.bTo - h.aTo;
    else if (h.aFrom <= at) return h.bFrom;
    else break;
  }
  return Math.max(0, Math.min(next.length, at + shift));
}

/** The passage of `current` that the first change from `base` to `proposed` is about; null when they do not differ. */
export function proposalPassage(base: string, proposed: string, current: string): Range | null {
  const first = diffText(base, proposed)[0];
  if (!first) return null;
  // Whole lines put in between two others belong after the block above them.
  const between = first.aTo === first.aFrom && first.aFrom > 0 && base[first.aFrom - 1] === "\n";
  const at = between ? lineAround(base, first.aFrom - 1, first.aFrom - 1) : lineAround(base, first.aFrom, first.aTo);
  const wanted = base.slice(at.from, at.to);
  if (wanted.trim() === "") return { from: 0, to: Math.max(0, current.indexOf("\n")) };
  // The same text, nearest to where it was.
  let best = -1;
  for (let i = current.indexOf(wanted); i >= 0; i = current.indexOf(wanted, i + 1)) {
    if (best < 0 || Math.abs(i - at.from) < Math.abs(best - at.from)) best = i;
  }
  if (best >= 0) return { from: best, to: best + wanted.length };
  const from = moved(base, current, at.from);
  return lineAround(current, from, Math.max(from, moved(base, current, at.to)));
}
