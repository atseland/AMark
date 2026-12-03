import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

/** A scrolling pane that fades at the bottom while there is more below. */
export function ScrollArea({ children, resetKey, className = "" }: { children: ReactNode; resetKey: string; className?: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  const measure = useCallback(() => {
    const el = box.current;
    if (el) setMore(el.scrollTop + el.clientHeight < el.scrollHeight - 4);
  }, []);
  useEffect(() => {
    if (box.current) box.current.scrollTop = 0;
  }, [resetKey]);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    measure();
    if (typeof ResizeObserver === "undefined") return;
    // The pane, and what is in it (it fills in after loading, and sections differ in height).
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => ro.disconnect();
  }, [measure, resetKey]);
  return (
    <div className="relative min-h-0 flex-1">
      <div ref={box} onScroll={measure} className={`h-full overflow-y-auto ${className}`}>
        <div>{children}</div>
      </div>
      {more && <div aria-hidden data-testid="more-below" className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-bg to-transparent" />}
    </div>
  );
}
