/**
 * What the user wants on screen (saved) and what the window has room for (computed by
 * `layoutFit.ts`). The shell, the title bar, the menu and the agent's `set_panels` all go through
 * here.
 */
import { create } from "zustand";
import { fitShell, PANE, SIDEBAR, type Fit, type FitInput, type FitSlot, type PaneTenant } from "./layoutFit";

export type { PaneTenant };
export type SideView = "files" | "search" | "outline" | "versions";
export const SIDE_VIEWS: readonly SideView[] = ["files", "search", "outline", "versions"];
export const TENANTS: readonly PaneTenant[] = ["chat", "web", "sources"];

/** What can be shown or hidden: the side panel, the margin lane, and the three tenants of the pane. */
export type PanelId = "sidebar" | "margin" | "browser" | "chat" | "sources";
export const PANEL_IDS: readonly PanelId[] = ["sidebar", "margin", "browser", "chat", "sources"];

const TENANT: Partial<Record<PanelId, PaneTenant>> = { browser: "web", chat: "chat", sources: "sources" };
export const PANEL_OF: Record<PaneTenant, PanelId> = { web: "browser", chat: "chat", sources: "sources" };
const slotOfPanel = (id: PanelId): FitSlot => (id === "sidebar" || id === "margin" ? id : "pane");

/** `auto`: a lane while the document has something for it, the strip otherwise. */
export type MarginPref = "auto" | "lane" | "strip";

export interface LayoutState {
  sidebar: { visible: boolean; width: number | null };
  margin: MarginPref;
  pane: { open: boolean; tenant: PaneTenant; width: number | null };
  /** The user's choices while the pane is open: opening it closes the tree and makes the margin a strip. */
  besidePane: { sidebar: boolean; margin: boolean };
  sidebarTab: SideView;
}

/** Not saved: what this window looks like right now. */
interface Runtime {
  /** Width of the row under the title bar in CSS px (window and zoom); 0 until measured. */
  viewport: number;
  /** Width of the reading column in CSS px. */
  reading: number;
  /** The active document has something for the margin (a change, a comment, a proposal …). */
  content: boolean;
  /** What the user last asked for, while the window cannot fit everything. */
  keep: FitSlot | null;
  /** Bumped when a request could not be honoured, so the notice speaks up again. */
  refused: number;
  /** Focus mode (F8): only the document is on screen. What is wanted is kept for when it ends. */
  focus: boolean;
}

export const DEFAULT_READING = 640;

export const DEFAULT_LAYOUT: LayoutState = {
  sidebar: { visible: true, width: null },
  margin: "auto",
  pane: { open: false, tenant: "chat", width: null },
  besidePane: { sidebar: false, margin: false },
  sidebarTab: "files",
};

/** For tests: the saved state of a fresh install with nothing measured yet. */
export const FRESH_RUNTIME: Runtime = { viewport: 0, reading: DEFAULT_READING, content: false, keep: null, refused: 0, focus: false };

interface LayoutActions {
  /** Shows what is closed or hidden for room; closes what is on screen. */
  toggle: (id: PanelId) => void;
  setVisible: (id: PanelId, visible: boolean) => void;
  /** An explicit width (a divider, or the agent's `set_panels`); null: back to the default. */
  setWidth: (id: PanelId, width: number | null) => void;
  setViewport: (width: number) => void;
  setReading: (width: number) => void;
  setContent: (content: boolean) => void;
  setFocus: (focus: boolean) => void;
  setSidebarTab: (tab: SideView) => void;
  /** Opens the side panel on a view. */
  showSide: (view: SideView) => void;
  hydrate: (saved: unknown) => void;
}

export type Layout = LayoutState & Runtime & LayoutActions;
type Fittable = LayoutState & Runtime;

/** What the user wants on screen, whether or not there is room for it. */
export function isWanted(s: Fittable, id: PanelId): boolean {
  if (id === "sidebar") return s.pane.open ? s.besidePane.sidebar : s.sidebar.visible;
  if (id === "margin") return s.pane.open ? s.besidePane.margin : s.margin === "lane" || (s.margin === "auto" && s.content);
  return s.pane.open && s.pane.tenant === TENANT[id];
}

/** The Versions view has more to say per row than the tree (board A10). */
export const VERSIONS_WIDTH = 264;

export function fitInput(s: Fittable): FitInput {
  return {
    width: s.viewport,
    reading: s.reading,
    sidebar: isWanted(s, "sidebar"),
    sidebarWidth: s.sidebar.width ?? (s.sidebarTab === "versions" ? VERSIONS_WIDTH : null),
    margin: isWanted(s, "margin"),
    pane: s.pane.open ? s.pane.tenant : null,
    paneWidth: s.pane.width,
    keep: s.keep,
  };
}

const cache = new WeakMap<object, Fit>();
/** What is on screen. Stable for one state object, so it works as a store selector. */
export function fitOf(s: Fittable): Fit {
  let f = cache.get(s);
  if (!f) {
    f = s.focus ? { sidebar: 0, lane: false, margin: 0, pane: 0, tenant: null, document: Math.max(0, s.viewport), hidden: [] } : fitShell(fitInput(s));
    cache.set(s, f);
  }
  return f;
}

/** On screen: wanted, and not hidden because the window is too narrow. */
export function shownIn(s: Fittable, id: PanelId): boolean {
  const f = fitOf(s);
  if (id === "sidebar") return f.sidebar > 0;
  if (id === "margin") return f.lane;
  return f.tenant === TENANT[id];
}

/**
 * The margin is the 56 px strip of markers on screen: not the lane, and not focus mode (where the
 * margin is hidden altogether, and `fitOf` reports no lane either).
 */
export const stripShown = (s: Fittable): boolean => !s.focus && !fitOf(s).lane;

/** Wanted, but the window has no room for it. */
export const hiddenForRoom = (s: Fittable, id: PanelId): boolean => isWanted(s, id) && !shownIn(s, id);

/** `keep` only matters while something would be hidden without it. */
function settle(s: Fittable): FitSlot | null {
  return fitShell(fitInput({ ...s, keep: null })).hidden.length ? s.keep : null;
}

/** The saved state with `id` wanted or not. */
function wish(s: Fittable, id: PanelId, visible: boolean): Partial<LayoutState> {
  if (id === "sidebar") return s.pane.open ? { besidePane: { ...s.besidePane, sidebar: visible } } : { sidebar: { ...s.sidebar, visible } };
  if (id === "margin") return s.pane.open ? { besidePane: { ...s.besidePane, margin: visible } } : { margin: visible ? "lane" : "strip" };
  const tenant = TENANT[id]!;
  if (!visible) return s.pane.open && s.pane.tenant === tenant ? { pane: { ...s.pane, open: false } } : {};
  // Opening the pane closes the tree and makes the margin a strip; another tenant leaves them be.
  return { pane: { ...s.pane, open: true, tenant }, ...(s.pane.open ? {} : { besidePane: { sidebar: false, margin: false } }) };
}

function show(s: Layout, id: PanelId): Partial<Layout> {
  if (isWanted(s, id) && shownIn(s, id)) return s;
  const slot = slotOfPanel(id);
  const patch = wish(s, id, true);
  // Another tenant in a pane that is on screen asks for no new room: what was asked for before stands.
  const keep = slot === "pane" && fitOf(s).tenant !== null ? s.keep : slot;
  const next: Layout = { ...s, ...patch, keep };
  const refused = next.focus || shownIn(next, id) || next.viewport <= 0 ? s.refused : s.refused + 1;
  return { ...patch, keep: settle(next), refused };
}

function hide(s: Layout, id: PanelId): Partial<Layout> {
  const patch = wish(s, id, false);
  const keep = s.keep === slotOfPanel(id) ? null : s.keep;
  return { ...patch, keep };
}

const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);
const widthIn = (v: unknown, min: number, max: number): number | null => (typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? Math.round(v) : null);
const record = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
const sideView = (v: unknown): SideView => (SIDE_VIEWS.includes(v as SideView) ? (v as SideView) : "files");

/**
 * The layout saved before M9 (sidebar, drawer, browser and chat side by side) as today's. One pane
 * is left of the browser, the chat and the drawer's sources; the browser comes first, since a chat
 * has its line under the document anyway.
 */
export function migrateLayout(saved: Record<string, unknown>): LayoutState {
  const old = (id: string) => record(saved[id]);
  const sidebar = old("sidebar");
  const drawer = old("drawer");
  const open = bool(drawer.visible, false);
  const tab = saved.drawerTab;
  const tenant: PaneTenant | null = bool(old("browser").visible, false) ? "web" : bool(old("chat").visible, false) ? "chat" : open && tab === "sources" ? "sources" : null;
  // Widths the user dragged are kept; the old defaults make way for the new ones.
  const dragged = (v: unknown, was: number, min: number, max: number) => (v === was ? null : widthIn(v, min, max));
  const versions = open && tab !== "review" && tab !== "sources";
  return {
    sidebar: { visible: versions || bool(sidebar.visible, true), width: dragged(sidebar.width, 260, SIDEBAR.min, SIDEBAR.max) },
    margin: open && tab === "review" ? "lane" : "auto",
    pane: {
      open: tenant !== null,
      tenant: tenant ?? "chat",
      width: tenant === "web" ? dragged(old("browser").width, 420, PANE.min, PANE.max) : tenant === "chat" ? dragged(old("chat").width, 340, PANE.min, PANE.max) : null,
    },
    besidePane: { sidebar: versions, margin: open && tab === "review" },
    sidebarTab: versions ? "versions" : sideView(saved.sidebarTab),
  };
}

/** Whatever was saved, as a layout the app can start with. */
export function readLayout(saved: unknown): LayoutState {
  const o = record(saved);
  if (!o.pane && (o.drawer || o.browser || o.chat || o.drawerTab)) return migrateLayout(o);
  const sidebar = record(o.sidebar);
  const pane = record(o.pane);
  const beside = record(o.besidePane);
  return {
    sidebar: { visible: bool(sidebar.visible, DEFAULT_LAYOUT.sidebar.visible), width: widthIn(sidebar.width, SIDEBAR.min, SIDEBAR.max) },
    margin: o.margin === "lane" || o.margin === "strip" ? o.margin : "auto",
    pane: {
      open: bool(pane.open, false),
      tenant: TENANTS.includes(pane.tenant as PaneTenant) ? (pane.tenant as PaneTenant) : "chat",
      width: widthIn(pane.width, PANE.min, PANE.max),
    },
    besidePane: { sidebar: bool(beside.sidebar, false), margin: bool(beside.margin, false) },
    sidebarTab: sideView(o.sidebarTab),
  };
}

export const useLayout = create<Layout>((set) => ({
  ...DEFAULT_LAYOUT,
  ...FRESH_RUNTIME,
  toggle: (id) => set((s) => (isWanted(s, id) && shownIn(s, id) ? hide(s, id) : show(s, id))),
  setVisible: (id, visible) => set((s) => (visible ? show(s, id) : isWanted(s, id) ? hide(s, id) : s)),
  setWidth: (id, width) =>
    set((s) => {
      if (id === "margin") return s;
      const limits = id === "sidebar" ? SIDEBAR : PANE;
      const w = width === null ? null : Math.round(Math.min(Math.max(width, limits.min), limits.max));
      if (id === "sidebar") return s.sidebar.width === w ? s : { sidebar: { ...s.sidebar, width: w } };
      return s.pane.width === w ? s : { pane: { ...s.pane, width: w } };
    }),
  setViewport: (width) =>
    set((s) => {
      const viewport = Math.floor(width);
      if (viewport === s.viewport || viewport <= 0) return s;
      return { viewport, keep: settle({ ...s, viewport }) };
    }),
  setReading: (width) => set((s) => (s.reading === Math.round(width) ? s : { reading: Math.round(width) })),
  setContent: (content) => set((s) => (s.content === content ? s : { content })),
  setFocus: (focus) => set((s) => (s.focus === focus ? s : { focus })),
  setSidebarTab: (sidebarTab) => set({ sidebarTab }),
  showSide: (view) => set((s) => ({ ...show(s, "sidebar"), sidebarTab: view })),
  hydrate: (saved) => set({ ...readLayout(saved), keep: null }),
}));

/** Open and on screen: not closed, and not hidden because the window is too narrow. */
export function isPanelShown(id: PanelId): boolean {
  return shownIn(useLayout.getState(), id);
}

/** The part of the store that is saved. */
export function savedLayout(s: LayoutState): LayoutState {
  return { sidebar: s.sidebar, margin: s.margin, pane: s.pane, besidePane: s.besidePane, sidebarTab: s.sidebarTab };
}
