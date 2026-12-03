/** Which formatting buttons fit in the toolbar (the rest go into its menu). Widths in CSS px. */
const BUTTON = 30; // a 28 px button and the gap after it
const SEPARATOR = 11;
const MENU = 30;

/**
 * How many of `count` buttons to show in `width` px, with a separator before each button listed in
 * `separators`. Fewer than all leaves room for the menu button.
 */
export function formatFit(width: number, count: number, separators: readonly number[]): number {
  const needed = (n: number) => n * BUTTON + separators.filter((at) => n > at).length * SEPARATOR;
  if (needed(count) <= width) return count;
  let n = count - 1;
  while (n > 0 && needed(n) + MENU > width) n--;
  return n;
}
