import { useEffect, useId } from "react";
import { create } from "zustand";

/**
 * The browser is a native view and always paints above HTML. Anything that draws HTML over the
 * browser panel (dialogs, menus, popovers, toasts) must call `useOverlayGuard(open)` while it is
 * visible: the browser then swaps itself for a static screenshot and hides the native view.
 */
interface OverlayState {
  keys: ReadonlySet<string>;
  add: (key: string) => void;
  remove: (key: string) => void;
}

export const useOverlays = create<OverlayState>((set) => ({
  keys: new Set(),
  add: (key) => set((s) => (s.keys.has(key) ? s : { keys: new Set(s.keys).add(key) })),
  remove: (key) =>
    set((s) => {
      if (!s.keys.has(key)) return s;
      const next = new Set(s.keys);
      next.delete(key);
      return { keys: next };
    }),
}));

/** True while at least one overlay is registered. */
export function useOverlayActive(): boolean {
  return useOverlays((s) => s.keys.size > 0);
}

/** Register an overlay for as long as `active` is true. */
export function useOverlayGuard(active: boolean): void {
  const id = useId();
  useEffect(() => {
    if (!active) return;
    useOverlays.getState().add(id);
    return () => useOverlays.getState().remove(id);
  }, [active, id]);
}
