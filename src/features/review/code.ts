/**
 * Where a Markdown text holds code: fenced blocks, indented blocks and inline code spans. Nothing in
 * code is formatting (a space or a `*` there is part of a command), and a `[^x]` there is no
 * footnote (round 5).
 */

const FENCE = /^([ \t]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^\1?\2[^\n]*$|(?![\s\S]))/gm;
const SPAN = /(`+)[^`\n](?:[\s\S]*?[^`])?\1(?!`)/g;
const LIST_ITEM = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]/;

/** The [from, to) ranges of `text` that are code, in order (they may touch). */
export function codeRanges(text: string): Array<[number, number]> {
  if (!text.includes("`") && !text.includes("~~~") && !/(?:^|\n)(?: {4}|\t)/.test(text)) return [];
  const out: Array<[number, number]> = [];
  for (const m of text.matchAll(FENCE)) out.push([m.index!, m.index! + m[0].length]);
  const inFence = (at: number) => out.some(([f, t]) => at >= f && at < t);
  // Indented blocks: a line indented by four spaces or a tab after a blank line (not inside a list,
  // where it continues the item), and the lines that follow it.
  let pos = 0;
  let prevBlank = true;
  let prevCode = false;
  let inList = false;
  for (const line of text.split("\n")) {
    const end = pos + line.length;
    const blank = line.trim() === "";
    if (inFence(pos)) {
      prevBlank = false;
      prevCode = false;
      inList = false;
    } else if (!blank && /^(?: {4}|\t)/.test(line) && ((prevBlank && !inList) || prevCode)) {
      out.push([pos, end]);
      prevCode = true;
      prevBlank = false;
    } else {
      if (!blank) {
        if (LIST_ITEM.test(line)) inList = true;
        // A paragraph that starts at the margin after a blank line ends the list.
        else if (!/^[ \t]/.test(line) && prevBlank) inList = false;
      }
      // A blank line inside an indented block keeps it going.
      prevCode = prevCode && blank;
      prevBlank = blank;
    }
    pos = end + 1;
  }
  const blanked = blank(text, out);
  for (const m of blanked.matchAll(SPAN)) out.push([m.index!, m.index! + m[0].length]);
  return out.sort((x, y) => x[0] - y[0]);
}

/** `text` with `ranges` blanked out (line breaks kept, so places stay the same). */
function blank(text: string, ranges: ReadonlyArray<[number, number]>): string {
  if (!ranges.length) return text;
  const chars = text.split("");
  for (const [f, t] of ranges) for (let i = f; i < t; i++) if (chars[i] !== "\n") chars[i] = " ";
  return chars.join("");
}

/** `text` with its code blanked out, places kept. */
export function withoutCode(text: string): string {
  return blank(text, codeRanges(text));
}

/** Whether [from, to) of a text with code `ranges` touches code. */
export function touchesCode(ranges: ReadonlyArray<[number, number]>, from: number, to: number): boolean {
  return ranges.some(([f, t]) => f < Math.max(to, from + 1) && t > from);
}
