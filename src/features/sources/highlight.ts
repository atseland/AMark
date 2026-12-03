/** Marking ranges (UTF-16 code units) in the captured text: the quote and the viewer's search. */

export interface Range {
  start: number;
  end: number;
}

export interface Piece {
  start: number;
  text: string;
  quote: boolean;
  /** Index of the search match this piece belongs to. */
  match: number | null;
}

/** More matches than this are not marked (a one-letter search in a long page). */
export const MAX_MATCHES = 2000;

/** Case-insensitive matches of `query`, in order, without overlaps. */
export function findMatches(text: string, query: string, limit = MAX_MATCHES): Range[] {
  if (!query) return [];
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  const out: Range[] = [];
  for (const m of text.matchAll(pattern)) {
    out.push({ start: m.index, end: m.index + m[0].length });
    if (out.length >= limit) break;
  }
  return out;
}

/** A range inside the text, or null (a range that does not fit the text marks nothing). */
export function validRange(text: string, start: number | null, end: number | null): Range | null {
  if (start === null || end === null || !Number.isInteger(start) || !Number.isInteger(end)) return null;
  if (start < 0 || end <= start || end > text.length) return null;
  return { start, end };
}

/** Cuts the text wherever a mark begins or ends. `matches` are ordered and do not overlap. */
export function pieces(text: string, quote: Range | null, matches: readonly Range[]): Piece[] {
  const cuts = new Set([0, text.length]);
  if (quote) cuts.add(quote.start).add(quote.end);
  for (const m of matches) cuts.add(m.start).add(m.end);
  const points = [...cuts].sort((a, b) => a - b);
  const out: Piece[] = [];
  let m = 0;
  for (let i = 0; i + 1 < points.length; i++) {
    const start = points[i]!;
    const end = points[i + 1]!;
    while (m < matches.length && matches[m]!.end <= start) m++;
    const match = m < matches.length && matches[m]!.start <= start ? m : null;
    out.push({ start, text: text.slice(start, end), quote: quote !== null && start >= quote.start && end <= quote.end, match });
  }
  return out;
}
