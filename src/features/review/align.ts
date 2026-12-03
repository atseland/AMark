/**
 * Maps offsets of the Markdown source onto positions of the rendered (ProseMirror) document.
 *
 * The rendered text P is the Markdown M minus its syntax (`#`, `**`, link targets, list bullets...),
 * so P is, character for character, a subsequence of M. Walking both at once recovers which M offset
 * each P character came from. Characters of P that cannot be found nearby (entities, zero-width
 * helpers) are left unmapped.
 */
export interface Alignment {
  /** Source offsets of the mapped characters, ascending. */
  mm: number[];
  /** Document position of each mapped character. */
  pp: number[];
}

const WINDOW = 400;

export function align(P: string, pPos: number[], M: string): Alignment {
  const mm: number[] = [];
  const pp: number[] = [];
  let mi = 0;
  for (let i = 0; i < P.length; i++) {
    const c = P[i]!;
    if (c === "​") continue;
    const limit = Math.min(M.length, mi + WINDOW);
    let j = mi;
    while (j < limit && M[j] !== c) j++;
    // A character that is not where it should be (an entity such as `&copy;`, an escape) must not
    // pull the cursor far ahead to an unrelated copy of itself: past a small gap the characters
    // that follow in the same line have to continue the match.
    if (j < limit && j - mi > 8 && !continues(P, i, M, j)) continue;
    // A block that ends without a line end of its own (a table cell: the next one is on the same
    // source line) must not take the line's end, or its neighbours are looked for far below.
    if (c === "\n" && j < limit && nextComesFirst(P, i, M, mi, j)) continue;
    if (j < limit) {
      mm.push(j);
      pp.push(pPos[i]!);
      mi = j + 1;
    }
  }
  return { mm, pp };
}

function continues(P: string, i: number, M: string, j: number): boolean {
  for (let n = 1; n <= 3; n++) {
    const c = P[i + n];
    if (c === undefined || c === "\n" || c === "\u200b") return true;
    if (M[j + n] !== c) return false;
  }
  return true;
}

/** Is the text of the next block (its first characters) already there before the line end at `to`? */
function nextComesFirst(P: string, i: number, M: string, from: number, to: number): boolean {
  let next = "";
  for (let n = i + 1; n < P.length && next.length < 3; n++) {
    const c = P[n]!;
    if (c === "\n" || c === "\u200b") break;
    next += c;
  }
  return next !== "" && M.slice(from, to).includes(next);
}

function lowerBound(a: number[], x: number): number {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid]! < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Position for the start of source offset k (first mapped character at or after it). */
export function posStart(al: Alignment, k: number, fallback: number): number {
  const i = lowerBound(al.mm, k);
  return i < al.pp.length ? al.pp[i]! : fallback;
}

/** Position just after the last mapped character before source offset k. */
export function posEnd(al: Alignment, k: number, fallback: number): number {
  const i = lowerBound(al.mm, k) - 1;
  return i >= 0 ? al.pp[i]! + 1 : fallback;
}

/**
 * Position for a deletion widget at source offset k. When k closes a line of text and the next
 * mapped character only comes after a line break (end of a paragraph, heading, cell...), the
 * deleted text belongs to the end of the block before it: the next character may be the first cell
 * of a table or the start of a list item that has nothing to do with the deletion.
 */
export function posWidget(al: Alignment, M: string, k: number, fallback: number): number {
  const i = lowerBound(al.mm, k);
  if (i > 0 && i < al.mm.length && M.slice(k, al.mm[i]! + 1).includes("\n")) return al.pp[i - 1]! + 1;
  return posStart(al, k, fallback);
}
