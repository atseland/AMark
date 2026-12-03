import { useLayoutEffect, useRef } from "react";
import { focusPanel, type Region } from "./focusCycle";

/**
 * For a region that can go away with the keyboard in it (the margin's lane, the pane): when it does,
 * the keyboard goes on to `to` instead of falling to the window. `ref` is the region's element.
 */
export function useHandOn<T extends HTMLElement>(to: Region) {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    return () => {
      if (!el?.contains(document.activeElement)) return;
      setTimeout(() => {
        if (document.activeElement === document.body) focusPanel(to);
      }, 0);
    };
  }, [to]);
  return ref;
}
