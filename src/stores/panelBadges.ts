/**
 * Badges on the panel toggle buttons (sidebar, drawer, browser, chat). Features fill them:
 *
 *   usePanelBadges.getState().set("drawer", { count: 3, label: "3 changes to review" });
 *   usePanelBadges.getState().set("chat", { waiting: true });
 *   usePanelBadges.getState().set("chat", { waiting: false });   // only that field
 *   usePanelBadges.getState().clear("drawer");
 *
 * `set` merges into the panel's badge, so independent sources can own `count` and `waiting`.
 * `waiting` shows the "Waiting for you" mark (with the count, if any); a count alone shows a number.
 * `label` is what the tooltip and screen readers say; without it a sentence is made up.
 */
import { create } from "zustand";
import type { PanelId } from "./panelFit";

export interface PanelBadge {
  count?: number;
  waiting?: boolean;
  label?: string;
}

interface PanelBadges {
  badges: Partial<Record<PanelId, PanelBadge>>;
  set: (panel: PanelId, badge: PanelBadge) => void;
  clear: (panel: PanelId) => void;
}

const empty = (b: PanelBadge) => !b.count && !b.waiting;

export const usePanelBadges = create<PanelBadges>((set) => ({
  badges: {},
  set: (panel, badge) =>
    set((s) => {
      const next: PanelBadge = { ...s.badges[panel], ...badge };
      const before = s.badges[panel];
      if (empty(next)) return before ? { badges: without(s.badges, panel) } : s;
      if (before && before.count === next.count && before.waiting === next.waiting && before.label === next.label) return s;
      return { badges: { ...s.badges, [panel]: next } };
    }),
  clear: (panel) => set((s) => (s.badges[panel] ? { badges: without(s.badges, panel) } : s)),
}));

function without(badges: Partial<Record<PanelId, PanelBadge>>, panel: PanelId) {
  const next = { ...badges };
  delete next[panel];
  return next;
}

/** The badge in words, or "" without one. */
export function badgeText(b: PanelBadge | undefined): string {
  if (!b || empty(b)) return "";
  if (b.label) return b.label;
  const n = b.count ?? 0;
  if (b.waiting) return n > 1 ? `${n} waiting for you` : "Waiting for you";
  return `${n} new`;
}
