/** Which writing buttons fit on the formatting bar; the rest go into "More". Widths in CSS px, with the gap. */
export const TOOL_WIDTHS: Record<string, number> = {
  bold: 34,
  italic: 34,
  strikethrough: 34,
  inline_code: 36,
  insert_link: 48,
  insert_image: 58,
  comment_new: 78,
};

/** How many of `ids`, from the front, fit in `width` px. */
export function formatFit(width: number, ids: readonly string[]): number {
  let used = 0;
  let n = 0;
  for (const id of ids) {
    used += TOOL_WIDTHS[id] ?? 34;
    if (used > width) break;
    n++;
  }
  return n;
}
