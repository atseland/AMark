import { useEffect, useState } from "react";

/**
 * The width of an element in CSS px, or null until it can be measured. Used instead of CSS
 * container queries for the panel chrome: in the real app at 150 % and 200 % zoom those matched
 * as if the toolbar were wider than it was (an isolated test element did not show it).
 */
export function useElementWidth<T extends HTMLElement>(): [(el: T | null) => void, number | null] {
  const [el, setEl] = useState<T | null>(null);
  const [width, setWidth] = useState<number | null>(null);
  useEffect(() => {
    if (!el) return;
    let later: ReturnType<typeof setTimeout> | undefined;
    const measure = () => setWidth(el.clientWidth || null);
    // A window resize is seen before the panels have been refitted: measure again after a pause.
    const resized = () => {
      clearTimeout(later);
      later = setTimeout(measure, 40);
    };
    measure();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    ro?.observe(el);
    window.addEventListener("resize", resized);
    return () => {
      clearTimeout(later);
      ro?.disconnect();
      window.removeEventListener("resize", resized);
    };
  }, [el]);
  return [setEl, width];
}

/** True when the measured width is known and below `limit`. */
export const below = (width: number | null, limit: number) => width !== null && width < limit;
