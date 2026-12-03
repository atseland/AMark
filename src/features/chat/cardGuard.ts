/**
 * When what is on screen around the request cards last changed (security review M2, M3). A card can
 * be moved without being drawn anew: the lane slides when the agent calls `set_panels`, a row
 * above the page pushes the cards under it down, a tab switch changes what the pane shows. A click
 * or a key that was on its way to what stood there before is not an answer, so every such change
 * starts the cards' guard window again. A card also watches its own rectangle (`useCardRect`).
 */
import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";
import { fitOf, useLayout } from "../../stores/layout";
import { useBrowser } from "../browser/store";

let changedAt = 0;

/** The layout changed (or an agent's tool asked it to): answers wait a moment. */
export function layoutChanged(): void {
  changedAt = Date.now();
}

export const layoutChangedAt = (): number => changedAt;

const fitKey = (s: Parameters<typeof fitOf>[0]) => JSON.stringify(fitOf(s));
useLayout.subscribe((s, prev) => {
  if (s !== prev && fitKey(s) !== fitKey(prev)) layoutChanged();
});
useBrowser.subscribe((s, prev) => {
  if (s.nav.activeTab !== prev.nav.activeTab) layoutChanged();
});

const rectKey = (el: Element): string => {
  const r = el.getBoundingClientRect();
  return [r.left, r.top, r.width, r.height].map(Math.round).join(",");
};

export interface CardRect {
  /** When the element's rectangle last changed, read anew now (a move since the last frame counts). */
  movedAt: () => number;
  /** The element changed size by the card's own doing: take the rectangle as it is, not as a move. */
  settle: () => void;
}

/**
 * Follows an element's rectangle in the window, frame by frame, for as long as it is mounted. Its
 * position is what a click is aimed at; no observer reports a change of position, hence the frames.
 */
export function useCardRect(el: RefObject<Element | null>): CardRect {
  const key = useRef("");
  const at = useRef(0);
  const read = useCallback(() => {
    if (!el.current) return;
    const now = rectKey(el.current);
    if (now === key.current) return;
    key.current = now;
    at.current = Date.now();
  }, [el]);
  useLayoutEffect(() => {
    read();
    let frame = requestAnimationFrame(function next() {
      read();
      frame = requestAnimationFrame(next);
    });
    return () => cancelAnimationFrame(frame);
  }, [read]);
  const movedAt = useCallback(() => {
    read();
    return at.current;
  }, [read]);
  const settle = useCallback(() => {
    if (el.current) key.current = rectKey(el.current);
  }, [el]);
  return { movedAt, settle };
}
