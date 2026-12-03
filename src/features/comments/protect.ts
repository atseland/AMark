import { hasMarker, MARKER_START } from "./markerGrammar";

/**
 * CommonMark starts an HTML block at any line that begins with `<!--` and keeps the whole line as
 * raw HTML, so a comment anchored at the start of a paragraph (or list item) would show up as one
 * opaque node in the Formatted view. A zero-width space in front of the marker makes the line an
 * ordinary paragraph with inline HTML; it is stripped again before the text reaches the document.
 */
const ZWSP = "\u200b";
// Line start, optional quote / list markers, then a comment or change marker.
const LINE_START = String.raw`^((?: {0,3}>[ \t]?)*(?: {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+)*[ \t]{0,3})`;
const BEFORE_MARKER = `(?=${ZWSP}*${MARKER_START})`;
const START = new RegExp(LINE_START + BEFORE_MARKER, "gm");

const START_PADDED = new RegExp(LINE_START + ZWSP + BEFORE_MARKER, "gm");

export function protectMarkers(md: string): string {
  if (!hasMarker(md)) return md;
  return md.replace(START, `$1${ZWSP}`);
}

/**
 * Removes exactly the padding {@link protectMarkers} added: ONE zero-width space, only where a
 * marker starts a block. A zero-width space the author put in the file (before a marker mid-line,
 * or a second one at block start) is kept.
 */
export function unprotectMarkers(md: string): string {
  if (!md.includes(ZWSP)) return md;
  return md.replace(START_PADDED, "$1");
}
