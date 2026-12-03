/** Shared behaviour of tab rows: which tab an arrow key goes to, keeping a tab on screen, long names. */

/** The tab an arrow / Home / End key moves to (wrapping), or null for other keys. */
export function rovingTarget(key: string, index: number, count: number): number | null {
  if (count <= 0) return null;
  if (key === "ArrowRight") return (index + 1) % count;
  if (key === "ArrowLeft") return (index - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}

/**
 * The scroll position that shows an item of a horizontal strip, moving as little as possible and
 * leaving `margin` px beside it (for the edge fade) where there is room.
 */
export function revealScroll(scroll: number, view: number, start: number, width: number, margin = 24): number {
  const m = Math.max(0, Math.min(margin, (view - width) / 2));
  if (width >= view || start - m < scroll) return Math.max(0, start - m);
  if (start + width + m > scroll + view) return start + width + m - view;
  return scroll;
}

/** A name split so the middle can be cut: the end (number, extension) stays readable. */
export function splitName(name: string, tail = 8): [string, string] {
  const chars = Array.from(name);
  if (chars.length <= tail + 4) return [name, ""];
  return [chars.slice(0, -tail).join(""), chars.slice(-tail).join("")];
}
