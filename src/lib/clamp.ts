/** Where a floating box (a menu) goes: at `x`,`y` unless that would put part of it outside the viewport. */
export function clampToViewport(
  x: number,
  y: number,
  width: number,
  height: number,
  viewportWidth: number,
  viewportHeight: number,
  margin = 6,
): { x: number; y: number } {
  const fit = (at: number, size: number, space: number) => Math.max(margin, Math.min(at, space - size - margin));
  return { x: fit(x, width, viewportWidth), y: fit(y, height, viewportHeight) };
}
