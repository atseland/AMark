import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { dragDivider, slotMin, type Slot } from "../../stores/panelFit";
import { PANEL_INFO } from "./panels";

const STEP = 16;
const BIG_STEP = 64;

/**
 * The line between `slots[index]` and `slots[index + 1]`: drag it, or focus it and use the arrow
 * keys (Shift for bigger steps). Only what happens here is ever saved as a panel's width.
 */
export function Divider({
  slots,
  index,
  onDraft,
  onCommit,
  onReset,
}: {
  slots: Slot[];
  index: number;
  onDraft: (slots: Slot[] | null) => void;
  onCommit: (slots: Slot[]) => void;
  onReset: () => void;
}) {
  const left = slots[index]!;
  const right = slots[index + 1]!;
  const [active, setActive] = useState(false);
  const drag = useRef<{ x: number; base: Slot[]; now: Slot[] } | null>(null);
  const stop = useRef<() => void>(() => undefined);
  useEffect(() => () => stop.current(), []);

  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      // A synthetic event without a real pointer.
    }
    drag.current = { x: e.clientX, base: slots, now: slots };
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
    onDraft(null);
    if (keep) onCommit(d.now);
  };
  const move = (e: PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    // The button was released somewhere that never told us (another window): the drag is over.
    if (e.buttons === 0) return end(true);
    d.now = dragDivider(d.base, index, e.clientX - d.x);
    onDraft(d.now);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const step = e.shiftKey ? BIG_STEP : STEP;
    const delta = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : e.key === "Home" ? -1e6 : e.key === "End" ? 1e6 : 0;
    if (!delta) return;
    e.preventDefault();
    onCommit(dragDivider(slots, index, delta));
  };

  const panels = [left.id, right.id].flatMap((id) => (id === "editor" ? [] : [PANEL_INFO[id].short]));
  const furthest = dragDivider(slots, index, 1e6)[index]!.width;

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={`Resize ${panels.join(" and ")}`}
      aria-valuenow={left.width}
      aria-valuemin={slotMin(left.id)}
      aria-valuemax={furthest}
      tabIndex={0}
      data-separator={active ? "active" : ""}
      data-divider={`${left.id}:${right.id}`}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={() => end(true)}
      onPointerCancel={() => end(false)}
      onLostPointerCapture={() => end(true)}
      onKeyDown={onKeyDown}
      onDoubleClick={onReset}
      // Takes no room: it lies over the edge of a neighbour, never over the browser's page.
      style={{ [left.id === "browser" ? "marginRight" : "marginLeft"]: -1, zIndex: 10, cursor: "col-resize", touchAction: "none" }}
    />
  );
}
