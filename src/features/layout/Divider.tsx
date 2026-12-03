import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";

const STEP = 16;
const BIG_STEP = 64;

/**
 * The line beside the side panel or the pane: drag it, or focus it and use the arrow keys (Shift for
 * bigger steps, Home and End for the limits). Enter or a double click puts the default width back.
 * Only what happens here is ever saved as a width.
 */
export function Divider({
  name,
  label,
  grows,
  width,
  saved,
  min,
  max,
  onWidth,
}: {
  name: "sidebar" | "pane";
  label: string;
  /** The direction a drag widens the panel: 1 to the right, -1 to the left. */
  grows: 1 | -1;
  width: number;
  /** The width the user chose before; null: the default. Escape goes back to it. */
  saved: number | null;
  min: number;
  max: number;
  onWidth: (width: number | null) => void;
}) {
  const [active, setActive] = useState(false);
  const drag = useRef<{ x: number; width: number; saved: number | null } | null>(null);
  const stop = useRef<() => void>(() => undefined);
  useEffect(() => () => stop.current(), []);
  const clamp = (w: number) => Math.round(Math.min(Math.max(w, min), max));

  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // A synthetic event without a real pointer.
    }
    drag.current = { x: e.clientX, width, saved };
    setActive(true);
    document.body.style.cursor = "col-resize";
    const onKey = (k: globalThis.KeyboardEvent) => {
      if (k.key !== "Escape") return;
      k.preventDefault();
      k.stopPropagation();
      end(false);
    };
    window.addEventListener("keydown", onKey, true);
    stop.current = () => {
      window.removeEventListener("keydown", onKey, true);
      document.body.style.cursor = "";
      drag.current = null;
      stop.current = () => undefined;
    };
  };
  const end = (keep: boolean) => {
    const d = drag.current;
    if (!d) return;
    stop.current();
    setActive(false);
    if (!keep) onWidth(d.saved);
  };
  const move = (e: PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    // The button was released somewhere that never told us (another window): the drag is over.
    if (e.buttons === 0) return end(true);
    const delta = (e.clientX - d.x) * grows;
    if (delta) onWidth(clamp(d.width + delta));
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "Enter") {
      e.preventDefault();
      return onWidth(null);
    }
    const step = e.shiftKey ? BIG_STEP : STEP;
    const to = e.key === "ArrowLeft" ? width - step * grows : e.key === "ArrowRight" ? width + step * grows : e.key === "Home" ? min : e.key === "End" ? max : null;
    if (to === null) return;
    e.preventDefault();
    onWidth(clamp(to));
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={width}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      title={`${label}: drag, or use the arrow keys. Enter resets it.`}
      data-separator={active ? "active" : ""}
      data-divider={name}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={() => end(true)}
      onPointerCancel={() => end(false)}
      onLostPointerCapture={() => end(true)}
      onKeyDown={onKeyDown}
      onDoubleClick={() => onWidth(null)}
      // Takes no room: it lies over the edge of its neighbour.
      style={{ [grows === 1 ? "marginLeft" : "marginRight"]: -1, zIndex: 10, cursor: "col-resize", touchAction: "none" }}
    />
  );
}
