/** Line-ending handling at the CodeMirror boundary (the editor itself only ever holds "\n"). */
export type Eol = "\n" | "\r\n";

/** The dominant line ending of `text`, or null when it has no line break. CRLF wins ties. */
export function detectEol(text: string): Eol | null {
  let crlf = 0;
  let lf = 0;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) {
    if (i > 0 && text.charCodeAt(i - 1) === 13) crlf++;
    else lf++;
  }
  if (crlf === 0 && lf === 0) return null;
  return crlf >= lf ? "\r\n" : "\n";
}

/** Document text -> what CodeMirror holds (CRLF and lone CR become LF, as CodeMirror itself does). */
export function toEditor(text: string): string {
  return text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
}

/** What CodeMirror holds -> document text with the document's line ending. */
export function fromEditor(text: string, eol: Eol): string {
  return eol === "\r\n" ? text.replace(/\n/g, "\r\n") : text;
}
