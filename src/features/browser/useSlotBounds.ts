import { useEffect, useRef, type RefObject } from "react";
import { browserIpc } from "../../lib/ipc";
import { useLayout } from "../../stores/layout";

let reported = false;
/** Has the page been given a place on screen in this window? Without one, no page can be made. */
export const slotSeen = (): boolean => reported;

/**
 * Keeps the native browser view glued to `ref`'s rectangle. Reports in logical window px
 * (CSS px x webview zoom). Changes are detected on animation frames for as long as anything is
 * moving (a divider drag moves the slot without resizing it, which ResizeObserver misses), then
 * the loop goes idle until the next trigger.
 */
export function useSlotBounds(ref: RefObject<HTMLElement | null>, zoom: number): void {
  const zoomRef = useRef(zoom);
  const kickRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    zoomRef.current = zoom;
    kickRef.current();
  }, [zoom]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let raf = 0;
    let idle = 0;
    let last = "";
    let alive = true;

    const send = (): boolean => {
      const r = el.getBoundingClientRect();
      const z = zoomRef.current || 1;
      const x = Math.round(r.left * z * 2) / 2;
      const y = Math.round(r.top * z * 2) / 2;
      const w = Math.round(r.width * z * 2) / 2;
      const h = Math.round(r.height * z * 2) / 2;
      const key = `${x},${y},${w},${h}`;
      if (key === last || w < 1 || h < 1) return false;
      last = key;
      reported = true;
      void browserIpc.setBounds(x, y, w, h).catch(() => undefined);
      return true;
    };
    const tick = () => {
      raf = 0;
      if (!alive) return;
      idle = send() ? 0 : idle + 1;
      if (idle < 12) raf = requestAnimationFrame(tick);
    };
    const kick = () => {
      idle = 0;
      if (!raf && alive) raf = requestAnimationFrame(tick);
    };
    kickRef.current = kick;

    const ro = new ResizeObserver(kick);
    ro.observe(el);
    ro.observe(document.documentElement);
    window.addEventListener("resize", kick);
    // A panel opening, closing or being refitted moves the slot without resizing it.
    const unsubscribe = useLayout.subscribe(kick);
    window.addEventListener("pointermove", kick, { passive: true });
    window.addEventListener("pointerup", kick, { passive: true });
    document.addEventListener("transitionend", kick);
    // Safety net for layout changes nothing above sees; also runs when rAF is paused (occluded window).
    const timer = window.setInterval(() => {
      send();
      kick();
    }, 400);
    kick();

    return () => {
      alive = false;
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
      unsubscribe();
      window.removeEventListener("resize", kick);
      window.removeEventListener("pointermove", kick);
      window.removeEventListener("pointerup", kick);
      document.removeEventListener("transitionend", kick);
      window.clearInterval(timer);
      kickRef.current = () => undefined;
    };
  }, [ref]);
}
