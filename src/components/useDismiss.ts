/**
 * For a popover that does not trap the keyboard: it closes on a click elsewhere and when the focus
 * moves out of it. `anchor` is the button it opens from, which counts as part of it.
 */
import { useEffect, useRef, type RefObject } from "react";

export function useDismiss(box: RefObject<HTMLElement | null>, anchor: RefObject<HTMLElement | null>, onClose: () => void): void {
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const inside = (t: Node | null) => !!t && (el.contains(t) || !!anchor.current?.contains(t));
    const away = (e: MouseEvent) => {
      if (!inside(e.target as Node)) close.current();
    };
    let timer: number | undefined;
    const left = (e: FocusEvent) => {
      if (inside(e.relatedTarget as Node | null)) return;
      window.clearTimeout(timer);
      // Where the focus ends up: a row that was replaced under it, or a window that went to the
      // back, is no leaving.
      timer = window.setTimeout(() => {
        const now = document.activeElement;
        if (now && now !== document.body && !inside(now)) close.current();
      }, 0);
    };
    window.addEventListener("mousedown", away, true);
    el.addEventListener("focusout", left);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("mousedown", away, true);
      el.removeEventListener("focusout", left);
    };
  }, [box, anchor]);
}
