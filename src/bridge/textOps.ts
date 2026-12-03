/** Pure text operations behind edit_document / insert_text / read_document. */

export type OpResult = { ok: true; text: string; count?: number } | { ok: false; error: string };

export function splitLines(text: string): string[] {
  return text.split("\n");
}

/** Number of lines as an editor shows it (a trailing newline does not add a line). */
export function lineCount(text: string): number {
  if (text === "") return 0;
  const n = splitLines(text).length;
  return text.endsWith("\n") ? n - 1 : n;
}

export function numbered(lines: string[], firstNumber: number): string {
  const width = String(firstNumber + lines.length - 1).length;
  return lines.map((l, i) => `${String(firstNumber + i).padStart(width, " ")}\t${l}`).join("\n");
}

export interface Slice {
  body: string;
  total: number;
  from: number;
  to: number;
}

export function sliceDocument(text: string, opts: { lineNumbers?: boolean; startLine?: number; endLine?: number }): Slice {
  const total = lineCount(text);
  const all = text === "" ? [] : splitLines(text).slice(0, total);
  const from = Math.max(1, opts.startLine ?? 1);
  const to = Math.min(total, opts.endLine ?? total);
  const lines = all.slice(from - 1, Math.max(from - 1, to));
  const body = opts.lineNumbers ? numbered(lines, from) : lines.join("\n");
  return { body, total, from, to: Math.max(to, from - 1) };
}

function lineOfOffset(text: string, offset: number): number {
  let n = 1;
  for (let i = 0; i < offset; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

export function replaceString(text: string, oldString: string, newString: string, replaceAll: boolean): OpResult {
  if (oldString === "") return { ok: false, error: "old_string must not be empty (use insert_text to add text)." };
  if (oldString === newString) return { ok: false, error: "old_string and new_string are identical; nothing to change." };
  const positions: number[] = [];
  for (let i = text.indexOf(oldString); i !== -1; i = text.indexOf(oldString, i + oldString.length)) positions.push(i);
  if (positions.length === 0) {
    return {
      ok: false,
      error:
        "old_string was not found in the document. It must match exactly, including whitespace and Markdown characters. " +
        "Read the document again (read_document) and copy the text from there.",
    };
  }
  if (positions.length > 1 && !replaceAll) {
    const lines = positions.slice(0, 6).map((p) => lineOfOffset(text, p));
    return {
      ok: false,
      error:
        `old_string occurs ${positions.length} times (lines ${lines.join(", ")}${positions.length > 6 ? ", …" : ""}). ` +
        "Include more surrounding text to make it unique, or set replace_all to true.",
    };
  }
  const out = replaceAll ? text.split(oldString).join(newString) : text.slice(0, positions[0]) + newString + text.slice(positions[0]! + oldString.length);
  return { ok: true, text: out, count: positions.length };
}

export function replaceLines(text: string, startLine: number, endLine: number, newText: string): OpResult {
  const total = lineCount(text);
  if (!Number.isInteger(startLine) || !Number.isInteger(endLine)) return { ok: false, error: "start_line and end_line must be integers." };
  if (startLine < 1 || startLine > total + 1) return { ok: false, error: `start_line ${startLine} is outside the document (1..${total + 1}).` };
  if (endLine < startLine - 1 || endLine > total) return { ok: false, error: `end_line ${endLine} must be between ${startLine - 1} and ${total}.` };
  const trailing = text.endsWith("\n") || text === "";
  const lines = text === "" ? [] : splitLines(text).slice(0, total);
  const replacement = newText === "" ? [] : splitLines(newText.endsWith("\n") ? newText.slice(0, -1) : newText);
  lines.splice(startLine - 1, endLine - startLine + 1, ...replacement);
  const joined = lines.join("\n");
  return { ok: true, text: joined + (trailing && lines.length > 0 ? "\n" : "") };
}

export type InsertPosition = "end" | "start" | "after_line";

/** `end` appends a new block (blank line before it); `start` prepends one; `after_line` is exact. */
export function insertText(text: string, insert: string, position: InsertPosition, line?: number): OpResult {
  const body = insert.endsWith("\n") ? insert.slice(0, -1) : insert;
  if (position === "end") {
    if (text.trim() === "") return { ok: true, text: body + "\n" };
    const base = text.endsWith("\n") ? text : text + "\n";
    const gap = base.endsWith("\n\n") ? "" : "\n";
    return { ok: true, text: base + gap + body + "\n" };
  }
  if (position === "start") {
    return { ok: true, text: text.trim() === "" ? body + "\n" : body + "\n\n" + text };
  }
  const total = lineCount(text);
  const at = line ?? NaN;
  if (!Number.isInteger(at) || at < 0 || at > total) return { ok: false, error: `line must be an integer between 0 and ${total}.` };
  const lines = text === "" ? [] : splitLines(text).slice(0, total);
  lines.splice(at, 0, ...splitLines(body));
  return { ok: true, text: lines.join("\n") + "\n" };
}

/** 1-based line of the first ATX heading whose text equals `heading` (case-insensitive). */
export function findHeadingLine(text: string, heading: string): number | null {
  const want = heading.trim().replace(/^#+\s*/, "").toLowerCase();
  const lines = splitLines(text);
  for (let i = 0; i < lines.length; i++) {
    const m = /^ {0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(lines[i]!);
    if (m && m[1]!.trim().toLowerCase() === want) return i + 1;
  }
  return null;
}
