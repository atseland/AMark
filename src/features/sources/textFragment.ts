/**
 * "Open live page": the address of a captured page with a text fragment (`#:~:text=…`) that makes
 * the browser scroll to the quote and mark it. Only `text=quote` and `text=start,end` are built (no
 * prefix or suffix terms).
 */

/** A quote longer than this is named by its first and last words (`text=start,end`). */
const LONG_WORDS = 12;
const LONG_CHARS = 100;
const EDGE_WORDS = 5;

interface Word {
  start: number;
  end: number;
}

function words(line: string): Word[] {
  const spaced = [...line.matchAll(/\S+/g)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
  if (spaced.length >= 4) return spaced;
  // Text without spaces between words (Chinese, Japanese, Thai).
  return [...new Intl.Segmenter(undefined, { granularity: "word" }).segment(line)]
    .filter((s) => s.isWordLike)
    .map((s) => ({ start: s.index, end: s.index + s.segment.length }));
}

/** A term of a text directive: `-`, `,` and `&` are syntax there and must be percent-encoded. */
function term(s: string): string {
  // A lone surrogate cannot be encoded (a quote cut in the middle of a character).
  return encodeURIComponent(s.replace(/\p{Surrogate}/gu, "\ufffd")).replace(/-/g, "%2D");
}

/** `text=…` for `quote`, or null when there is nothing to search for. */
export function textDirective(quote: string): string | null {
  // A term cannot cross a block boundary; captured text separates blocks by lines (table cells by tabs).
  const lines = quote
    .split(/[\n\r\t\u2028\u2029]+/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const first = lines[0];
  const last = lines[lines.length - 1];
  if (first === undefined || last === undefined) return null;
  const firstWords = words(first);
  if (lines.length === 1) {
    if (first.length <= LONG_CHARS && firstWords.length <= LONG_WORDS) return `text=${term(first)}`;
    // Start and end must not overlap.
    const n = Math.min(EDGE_WORDS, Math.floor(firstWords.length / 2));
    if (n < 1) return `text=${term(first)}`;
    return `text=${term(first.slice(0, firstWords[n - 1]!.end))},${term(first.slice(firstWords[firstWords.length - n]!.start))}`;
  }
  const lastWords = words(last);
  const head = firstWords.length > EDGE_WORDS ? first.slice(0, firstWords[EDGE_WORDS - 1]!.end) : first;
  const tail = lastWords.length > EDGE_WORDS ? last.slice(lastWords[lastWords.length - EDGE_WORDS]!.start) : last;
  return `text=${term(head)},${term(tail)}`;
}

/** Widens a range so that it starts and ends on word boundaries (a text fragment matches whole words only). */
export function expandToWords(text: string, start: number, end: number): [number, number] {
  const segments = new Intl.Segmenter(undefined, { granularity: "word" }).segment(text);
  const head = segments.containing(start);
  const tail = end > start ? segments.containing(end - 1) : undefined;
  const from = head?.isWordLike ? head.index : start;
  const to = tail?.isWordLike ? tail.index + tail.segment.length : end;
  return [Math.min(from, start), Math.max(to, end)];
}

const OPENABLE = new Set(["http:", "https:", "file:"]);

/** The page's address with a text fragment for `quote`; null when the browser panel cannot open it. */
export function liveUrl(url: string, quote: string | null): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!OPENABLE.has(parsed.protocol)) return null;
  const directive = quote ? textDirective(quote) : null;
  if (!directive) return parsed.href;
  const hash = parsed.href.indexOf("#");
  const base = hash < 0 ? parsed.href : parsed.href.slice(0, hash);
  // An element id stays; a directive the address already had is replaced.
  const anchor = hash < 0 ? "" : parsed.href.slice(hash + 1).split(":~:")[0]!;
  return `${base}#${anchor}:~:${directive}`;
}
