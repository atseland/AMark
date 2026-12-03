/** Reordering tabs by dragging (pure part). */

export interface Span {
  left: number;
  width: number;
}

/**
 * Where the tab at `from` belongs while the pointer is at `x`: before every other tab whose middle
 * is right of the pointer. `spans` are the tabs as they are laid out now. Moving it there never
 * makes the same pointer position ask for the way back, so a wide tab cannot flicker past a narrow one.
 */
export function dragTarget(spans: Span[], from: number, x: number): number {
  let to = from;
  for (let i = from + 1; i < spans.length && x > spans[i]!.left + spans[i]!.width / 2; i++) to = i;
  for (let i = from - 1; i >= 0 && x < spans[i]!.left + spans[i]!.width / 2; i--) to = i;
  return to;
}

/** A press becomes a drag once the pointer has travelled this far (CSS px). */
export const DRAG_THRESHOLD = 5;
