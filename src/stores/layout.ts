import { create } from "zustand";
import {
  commitDrag,
  DEFAULT_EDITOR_PREF,
  EDITOR_MIN,
  EDITOR_PREFERRED,
  fitPanels,
  LIMITS,
  PANEL_IDS,
  type EditorPref,
  type Fit,
  type FitInput,
  type PanelId,
  type Slot,
} from "./panelFit";

export type SidebarTab = "files" | "search" | "outline";
export type DrawerTab = "versions" | "review" | "sources";
export type { PanelId };

export interface PanelState {
  /** The user's choice. A visible panel can still be hidden while the window is too narrow (`fitOf`). */
  visible: boolean;
  /** Saved width in CSS px: changed by the user dragging a divider (or an explicit width request). */
  width: number;
}

export interface LayoutState {
  sidebar: PanelState;
  browser: PanelState;
  chat: PanelState;
  drawer: PanelState;
  sidebarTab: SidebarTab;
  drawerTab: DrawerTab;
  editor: EditorPref;
  /** Panels the user has dragged, the latest last: the others give up width first. */
  held: PanelId[];
}

/** Not saved: what this window looks like right now. */
interface Runtime {
  /** Width of the panel row in CSS px (window and zoom); 0 until measured. */
  viewport: number;
  /** The panel the user last asked for, while the window cannot fit everything. */
  keep: PanelId | null;
  /** Bumped when a request could not be honoured, so the notice speaks up again. */
  refused: number;
}

const panel = (id: PanelId, visible: boolean): PanelState => ({ visible, width: LIMITS[id].initial });

export const DEFAULT_LAYOUT: LayoutState = {
  sidebar: panel("sidebar", true),
  browser: panel("browser", false),
  chat: panel("chat", false),
  drawer: panel("drawer", false),
  sidebarTab: "files",
  drawerTab: "versions",
  editor: DEFAULT_EDITOR_PREF,
  held: [],
};

interface LayoutActions {
  /** Shows a panel that is closed or hidden for room; closes one that is on screen. */
  toggle: (id: PanelId) => void;
  setVisible: (id: PanelId, visible: boolean) => void;
  /** An explicit width request (the agent's `set_panels`). Resizing the window never calls this. */
  setWidth: (id: PanelId, width: number) => void;
  /** The user let go of a divider (or moved it from the keyboard) with the row looking like `slots`. */
  commit: (slots: readonly Slot[]) => void;
  /** Double-click on a divider: back to the default width. */
  resetWidths: (ids: readonly PanelId[]) => void;
  setViewport: (width: number) => void;
  setSidebarTab: (tab: SidebarTab) => void;
  setDrawerTab: (tab: DrawerTab) => void;
  hydrate: (saved: Partial<LayoutState> | undefined) => void;
}

export type Layout = LayoutState & Runtime & LayoutActions;

type Fittable = LayoutState & Pick<Runtime, "viewport" | "keep">;

export function fitInput(s: Fittable): FitInput {
  return {
    width: s.viewport,
    visible: { sidebar: s.sidebar.visible, drawer: s.drawer.visible, browser: s.browser.visible, chat: s.chat.visible },
    widths: { sidebar: s.sidebar.width, drawer: s.drawer.width, browser: s.browser.width, chat: s.chat.width },
    editor: s.editor,
    held: s.held,
    keep: s.keep,
  };
}

const cache = new WeakMap<object, Fit>();
/** What is on screen. Stable for one state object, so it works as a store selector. */
export function fitOf(s: Fittable): Fit {
  let f = cache.get(s);
  if (!f) cache.set(s, (f = fitPanels(fitInput(s))));
  return f;
}

/** `keep` only matters while something would be hidden without it. */
function settle(s: Fittable): PanelId | null {
  return fitPanels(fitInput({ ...s, keep: null })).hidden.length ? s.keep : null;
}

function show(s: Layout, id: PanelId): Partial<Layout> {
  if (s[id].visible && !fitOf(s).hidden.includes(id)) return s;
  const next = { ...s, [id]: { ...s[id], visible: true }, keep: id };
  const refused = fitPanels(fitInput(next)).hidden.includes(id) ? s.refused + 1 : s.refused;
  return { [id]: next[id], keep: settle(next), refused };
}

function sanitizePanel(saved: Partial<PanelState> | undefined, fallback: PanelState): PanelState {
  return {
    visible: typeof saved?.visible === "boolean" ? saved.visible : fallback.visible,
    width: typeof saved?.width === "number" && saved.width >= 120 && saved.width <= 2000 ? saved.width : fallback.width,
  };
}

const px = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 20000;

function sanitizeEditor(saved: Partial<EditorPref> | undefined): EditorPref {
  const floor = px(saved?.floor) ? Math.min(Math.max(saved.floor, EDITOR_MIN), EDITOR_PREFERRED) : EDITOR_PREFERRED;
  const e = saved?.exact;
  return { floor, exact: e && px(e.width) && px(e.at) && typeof e.panels === "string" ? { width: e.width, at: e.at, panels: e.panels } : null };
}

/** Panel ids, each at most once. */
function sanitizeHeld(saved: unknown): PanelId[] {
  return Array.isArray(saved) ? [...new Set(saved as PanelId[])].filter((p) => PANEL_IDS.includes(p)) : [];
}

export const useLayout = create<Layout>((set) => ({
  ...DEFAULT_LAYOUT,
  viewport: 0,
  keep: null,
  refused: 0,
  toggle: (id) =>
    set((s) => {
      if (s[id].visible && !fitOf(s).hidden.includes(id)) return { [id]: { ...s[id], visible: false }, keep: s.keep === id ? null : s.keep };
      return show(s, id);
    }),
  setVisible: (id, visible) =>
    set((s) => {
      if (visible) return show(s, id);
      return s[id].visible ? { [id]: { ...s[id], visible }, keep: s.keep === id ? null : s.keep } : s;
    }),
  setWidth: (id, width) =>
    set((s) =>
      Math.abs(s[id].width - width) < 1 ? s : { [id]: { ...s[id], width: Math.round(width) }, editor: { ...s.editor, exact: null } },
    ),
  commit: (slots) =>
    set((s) => {
      const c = commitDrag(fitInput(s), slots);
      if (!c) return s;
      const patch: Partial<Layout> = { editor: c.editor, held: c.held };
      for (const p of PANEL_IDS) if (c.widths[p] !== s[p].width) patch[p] = { ...s[p], width: c.widths[p] };
      return patch;
    }),
  resetWidths: (ids) =>
    set((s) => {
      const patch: Partial<Layout> = { editor: DEFAULT_EDITOR_PREF };
      for (const p of ids) patch[p] = { ...s[p], width: LIMITS[p].initial };
      return patch;
    }),
  setViewport: (width) =>
    set((s) => {
      const viewport = Math.floor(width);
      if (viewport === s.viewport || viewport <= 0) return s;
      return { viewport, keep: settle({ ...s, viewport }) };
    }),
  setSidebarTab: (sidebarTab) => set({ sidebarTab }),
  setDrawerTab: (drawerTab) => set({ drawerTab }),
  hydrate: (saved) =>
    set({
      sidebar: sanitizePanel(saved?.sidebar, DEFAULT_LAYOUT.sidebar),
      browser: sanitizePanel(saved?.browser, DEFAULT_LAYOUT.browser),
      chat: sanitizePanel(saved?.chat, DEFAULT_LAYOUT.chat),
      drawer: sanitizePanel(saved?.drawer, DEFAULT_LAYOUT.drawer),
      sidebarTab: saved?.sidebarTab === "search" || saved?.sidebarTab === "outline" ? saved.sidebarTab : "files",
      drawerTab: saved?.drawerTab === "review" || saved?.drawerTab === "sources" ? saved.drawerTab : "versions",
      editor: sanitizeEditor(saved?.editor),
      held: sanitizeHeld(saved?.held),
      keep: null,
    }),
}));

/** Open and on screen: not closed, and not hidden because the window is too narrow. */
export function isPanelShown(id: PanelId): boolean {
  return fitOf(useLayout.getState()).shown.includes(id);
}
