import { Fragment, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { fitOf, useLayout } from "../../stores/layout";
import { SLOT_ORDER, slotsOf, type PanelId, type Slot, type SlotId } from "../../stores/panelFit";
import { Divider } from "./Divider";
import { HiddenNotice } from "./HiddenNotice";
import { Notices } from "../notices/Notices";

/**
 * The window's columns. Widths come from the sizing policy (`stores/panelFit.ts`), which is
 * recomputed whenever the row changes width (window, zoom) or panels open and close.
 *
 * A sidebar, drawer or chat hidden for lack of room stays mounted, so a half-written message or an
 * unfolded tree is still there when the window grows. The browser is unmounted like a closed one:
 * that is what takes its native view off the screen.
 */
export function PanelRow({ panels }: { panels: Record<SlotId, () => ReactNode> }) {
  const row = useRef<HTMLDivElement>(null);
  const fit = useLayout(fitOf);
  const sidebar = useLayout((s) => s.sidebar.visible);
  const drawer = useLayout((s) => s.drawer.visible);
  const chat = useLayout((s) => s.chat.visible);
  const [measured, setMeasured] = useState(false);
  const [draft, setDraft] = useState<{ slots: Slot[]; for: string } | null>(null);

  useLayoutEffect(() => {
    const el = row.current;
    if (!el) return;
    const measure = () => useLayout.getState().setViewport(el.clientWidth);
    measure();
    setMeasured(true);
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    ro?.observe(el);
    window.addEventListener("resize", measure);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);

  // A drag belongs to the row it started on: a window resize or a panel opening ends it.
  const key = `${fit.editor + fit.shown.reduce((n, p) => n + fit.widths[p], 0)}:${fit.shown.join()}`;
  const slots = draft && draft.for === key ? draft.slots : slotsOf(fit);
  const widthOf = (id: SlotId) => slots.find((s) => s.id === id)?.width ?? 0;
  const open: Record<PanelId, boolean> = { sidebar, drawer, chat, browser: fit.shown.includes("browser") };
  const mounted = SLOT_ORDER.filter((id) => id === "editor" || (measured && open[id]));

  return (
    <div ref={row} className="flex h-full w-full min-w-0 overflow-hidden">
      {mounted.map((id) => {
        const at = slots.findIndex((s) => s.id === id);
        const shown = id === "editor" || fit.shown.includes(id);
        return (
          <Fragment key={id}>
            {shown && at > 0 && (
              <Divider
                key={`${slots[at - 1]!.id}:${id}`}
                slots={slots}
                index={at - 1}
                onDraft={(next) => setDraft(next ? { slots: next, for: key } : null)}
                onCommit={(next) => useLayout.getState().commit(next)}
                onReset={() => useLayout.getState().resetWidths([slots[at - 1]!.id, id].filter((x): x is PanelId => x !== "editor"))}
              />
            )}
            <div
              id={id}
              data-panel={id}
              data-hidden-for-room={!shown || undefined}
              className="relative h-full min-w-0 overflow-hidden"
              style={!shown ? { display: "none" } : id === "editor" ? { flex: "1 1 0px" } : { flex: "none", width: widthOf(id) }}
            >
              {panels[id]()}
              {id === "editor" && (
                // Everything the app has to say sits in the editor column, never over the browser's page.
                <div className="pointer-events-none absolute inset-x-3 bottom-3 z-[60] flex max-h-[calc(100%-24px)] flex-col items-end justify-end gap-2">
                  <HiddenNotice />
                  <Notices />
                </div>
              )}
            </div>
          </Fragment>
        );
      })}
    </div>
  );
}
