/**
 * Drag a tab to reorder it. Pointer events, not HTML drag and drop: the web view's native drag
 * handling belongs to Tauri (files dropped from Finder). The order follows the pointer; Escape puts
 * the tab back. The new order is part of the saved workspace.
 */
import { useCallback, useEffect, useRef, useState, type PointerEvent, type RefObject } from "react";
import { useDocuments } from "../../stores/documents";
import { DRAG_THRESHOLD, dragTarget } from "./reorder";

const EDGE = 28;
const SCROLL_STEP = 12;

export function useTabDrag(list: RefObject<HTMLDivElement | null>) {
  const [dragging, setDragging] = useState<string | null>(null);
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);

  const start = useCallback(
    (id: string, down: PointerEvent) => {
      if (down.button !== 0) return;
      stop.current?.();
      const startX = down.clientX;
      const indexOf = () => useDocuments.getState().docs.findIndex((d) => d.id === id);
      const origin = indexOf();
      let moved = false;
      const onMove = (e: globalThis.PointerEvent) => {
        // The button was released somewhere that never told us (another window): the drag is over.
        if (e.buttons === 0) return end();
        if (!moved && Math.abs(e.clientX - startX) < DRAG_THRESHOLD) return;
        if (!moved) {
          moved = true;
          setDragging(id);
        }
        const el = list.current;
        const from = indexOf();
        if (!el || from < 0) return end();
        const box = el.getBoundingClientRect();
        if (e.clientX < box.left + EDGE) el.scrollLeft -= SCROLL_STEP;
        else if (e.clientX > box.right - EDGE) el.scrollLeft += SCROLL_STEP;
        const spans = Array.from(el.querySelectorAll<HTMLElement>("[data-tab]"), (t) => t.getBoundingClientRect());
        const to = dragTarget(spans, from, e.clientX);
        if (to !== from) useDocuments.getState().move(from, to);
      };
      const onKey = (e: KeyboardEvent) => {
        if (e.key !== "Escape" || !moved) return;
        e.preventDefault();
        e.stopPropagation();
        const from = indexOf();
        if (from >= 0) useDocuments.getState().move(from, origin);
        end();
      };
      const end = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", end);
        window.removeEventListener("pointercancel", end);
        window.removeEventListener("blur", end);
        window.removeEventListener("keydown", onKey, true);
        stop.current = null;
        setDragging(null);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", end);
      window.addEventListener("pointercancel", end);
      window.addEventListener("blur", end);
      window.addEventListener("keydown", onKey, true);
      stop.current = end;
    },
    [list],
  );

  return { dragging, start };
}
