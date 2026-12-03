import { create } from "zustand";
import { browserEvents, browserIpc, errorMessage, type BrowserFindResult, type BrowserNavState } from "../../lib/ipc";
import { isPanelShown, useLayout } from "../../stores/layout";
import { useUi } from "../../stores/ui";
import { leaveFocusMode } from "../writing/modes";
import { slotSeen } from "./useSlotBounds";

export const EMPTY_NAV: BrowserNavState = {
  url: "",
  title: "",
  loading: false,
  progress: 0,
  canGoBack: false,
  canGoForward: false,
  created: false,
  visible: false,
  activeTab: 1,
  tabs: [{ id: 1, url: "", title: "", loading: false, favicon: null, needsAuth: false }],
  downloads: [],
  notices: [],
  auth: null,
};

interface BrowserStore {
  nav: BrowserNavState;
  setNav: (nav: BrowserNavState) => void;
}

export const useBrowser = create<BrowserStore>((set) => ({ nav: EMPTY_NAV, setNav: (nav) => set({ nav }) }));

export function isBlankUrl(url: string): boolean {
  return url === "" || url === "about:blank";
}

function hostOr(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

/** The address a tab is about: the one that failed to load, else the page's. */
export function shownUrl(tab: { url: string; failure?: { url: string } | null }): string {
  return tab.failure?.url ?? tab.url;
}

/** What a tab is called in the strip. */
export function tabLabel(tab: { title: string; url: string; failure?: { url: string } | null }): string {
  if (tab.failure) return hostOr(tab.failure.url);
  if (tab.title.trim()) return tab.title;
  if (isBlankUrl(tab.url)) return "New tab";
  return hostOr(tab.url);
}

/** The active tab of a state. */
export function activeTabOf(nav: BrowserNavState) {
  return nav.tabs.find((t) => t.id === nav.activeTab);
}

// ---- find in page ----

interface FindStore {
  open: boolean;
  query: string;
  result: BrowserFindResult | null;
  /** Bumped to move keyboard focus into the find field. */
  focusToken: number;
  /** `from`: where the keyboard was, `"page"` when the web page had it. */
  show: (from?: "page") => void;
  /** `restoreFocus`: the user closed the bar, so the keyboard goes back where it came from. */
  close: (opts?: { restoreFocus?: boolean }) => void;
  setQuery: (query: string) => void;
  step: (backwards: boolean) => Promise<void>;
}

let findRun = 0;
let findOrigin: HTMLElement | "page" | null = null;

/** The keyboard goes back to the element or page it came from; the address bar when that is gone. */
async function giveKeyboardBack(to: HTMLElement | "page" | null): Promise<void> {
  if (to instanceof HTMLElement && to.isConnected) {
    to.focus();
    return;
  }
  if (!(await browserIpc.focusPage().catch(() => false))) focusAddress();
}

async function runFind(query: string, backwards: boolean, fresh: boolean): Promise<void> {
  const mine = ++findRun;
  const result = await browserIpc.find(query, backwards, fresh).catch(() => null);
  if (mine === findRun) useBrowserFind.setState({ result: query ? result : null });
}

export const useBrowserFind = create<FindStore>((set, get) => ({
  open: false,
  query: "",
  result: null,
  focusToken: 0,
  show: (from) => {
    const reopened = !get().open;
    const active = document.activeElement;
    if (from === "page") findOrigin = "page";
    else if (reopened) findOrigin = active instanceof HTMLElement && active !== document.body ? active : null;
    set((s) => ({ open: true, focusToken: s.focusToken + 1 }));
    if (reopened && get().query) void runFind(get().query, false, true);
  },
  close: (opts) => {
    if (!get().open) return;
    set({ open: false, result: null });
    void runFind("", false, true);
    if (opts?.restoreFocus) void giveKeyboardBack(findOrigin);
    findOrigin = null;
  },
  setQuery: (query) => {
    set({ query });
    void runFind(query, false, true);
  },
  step: async (backwards) => {
    const { query } = get();
    if (query) await runFind(query, backwards, false);
  },
}));

export function findStatus(query: string, result: BrowserFindResult | null): string {
  if (!query || !result) return "";
  if (!result.found) return "No matches";
  if (result.count === null) return "Found";
  return result.current === null ? `${result.count} matches` : `${result.current} of ${result.count}`;
}

/** Something drawn in the place of the page (the source viewer). While it is there the panel's find
 * is its own, and reaching for the address bar puts it away. */
export interface PanelCover {
  active: () => boolean;
  find: (action: "show" | "next" | "prev") => void;
  dismiss: () => void;
}

let cover: PanelCover | null = null;
export function setPanelCover(next: PanelCover | null): void {
  cover = next;
}

/** Back to the page (the user clicked a tab, for example). */
export function dismissPanelCover(): void {
  if (cover?.active()) cover.dismiss();
}

/**
 * Does the browser panel (its chrome, or the page itself) have the keyboard? The page is asked
 * first: while it has the keyboard the app's document still names the element that had it before.
 */
async function browserFocus(): Promise<"chrome" | "page" | null> {
  if (!isPanelShown("browser")) return null;
  if (await browserIpc.hasFocus().catch(() => false)) return "page";
  const active = document.activeElement as HTMLElement | null;
  return active?.closest('[aria-label="Browser"]') ? "chrome" : null;
}

/**
 * Mod-F / Mod-G / Mod-Shift-G. Handles them for the page when the browser has the keyboard;
 * resolves to false when they belong to the editor.
 */
export async function routeBrowserFind(action: "show" | "next" | "prev"): Promise<boolean> {
  const where = await browserFocus();
  if (!where) return false;
  if (cover?.active()) {
    if (where === "page") await browserIpc.focusMain().catch(() => undefined);
    cover.find(action);
    return true;
  }
  const find = useBrowserFind.getState();
  if (action === "show" || !find.open) {
    const { nav } = useBrowser.getState();
    // No page to search: none yet, or the page that failed to load.
    if (!nav.created || activeTabOf(nav)?.failure) return true;
    if (where === "page") await browserIpc.focusMain().catch(() => undefined);
    find.show(where === "page" ? "page" : undefined);
  } else await find.step(action === "prev");
  return true;
}

// ---- tabs from the keyboard and from elsewhere in the app ----

/** ⌘T: a new tab, with the cursor in the address bar. */
export async function newBrowserTab(): Promise<void> {
  useLayout.getState().setVisible("browser", true);
  dismissPanelCover();
  await browserIpc.focusMain().catch(() => undefined);
  try {
    await browserIpc.tabNew();
  } catch (e) {
    useUi.getState().notify(errorMessage(e), "error");
    return;
  }
  // After the strip and the (new) address bar have rendered.
  setTimeout(focusAddress, 60);
}

/**
 * ⌘W with the keyboard in the browser (its controls or the page): closes the active tab, or the
 * source viewer when that is in front of it. Resolves false when the key is not the browser's.
 */
export async function closeBrowserTabByKey(): Promise<boolean> {
  const where = await browserFocus();
  if (!where) return false;
  if (cover?.active()) {
    cover.dismiss();
    setTimeout(focusAddress, 60);
    return true;
  }
  try {
    await browserIpc.tabClose(useBrowser.getState().nav.activeTab);
  } catch (e) {
    useUi.getState().notify(errorMessage(e), "error");
    return true;
  }
  // The keyboard stays in the browser: the next ⌘W is the next tab's, never the document's.
  setTimeout(() => {
    void (async () => {
      if (!(await browserIpc.focusPage().catch(() => false))) focusAddress();
    })();
  }, 60);
  return true;
}

/** The tab being pointed out in the strip (after `focusBrowserTab`). */
export const useTabSpotlight = create<{ tab: number | null; seq: number }>(() => ({ tab: null, seq: 0 }));

const SPOTLIGHT_MS = 1800;

/**
 * Shows tab `n` (the number the strip, the agent and its approval cards use): opens the browser
 * panel, makes the tab the active one, moves the keyboard to it in the strip and marks it for a
 * moment. Resolves false when there is no such tab (any more).
 */
export async function focusBrowserTab(n: number): Promise<boolean> {
  if (!useBrowser.getState().nav.tabs.some((t) => t.id === n)) return false;
  useLayout.getState().setVisible("browser", true);
  dismissPanelCover();
  try {
    await browserIpc.focusMain();
    await browserIpc.tabActivate(n);
  } catch (e) {
    useUi.getState().notify(errorMessage(e), "error");
    return false;
  }
  const seq = useTabSpotlight.getState().seq + 1;
  useTabSpotlight.setState({ tab: n, seq });
  setTimeout(() => useTabSpotlight.setState((s) => (s.seq === seq ? { tab: null } : s)), SPOTLIGHT_MS);
  return true;
}

/** Subscribes to native browser events for the app's lifetime (call once from App). */
export async function startBrowserBridge(): Promise<() => void> {
  const un1 = await browserEvents.onState((s) => {
    // A search belongs to the page it was made on.
    if (s.activeTab !== useBrowser.getState().nav.activeTab) useBrowserFind.setState({ open: false, result: null });
    useBrowser.getState().setNav(s);
  });
  const un2 = await browserEvents.onShow(() => {
    // Focus mode stands, unless the page has never had a place on screen: then none can be made.
    if (!slotSeen()) leaveFocusMode();
    useLayout.getState().setVisible("browser", true);
  });
  const stopQuestions = announceQuestions();
  // Debugging/verification handle, like `__amark` (see docs/DEVLOG.md).
  (window as unknown as { __amarkBrowser?: object }).__amarkBrowser = { useBrowser, useBrowserFind, useTabSpotlight, focusBrowserTab };
  void browserIpc
    .state()
    .then((s) => useBrowser.getState().setNav(s))
    .catch(() => undefined);
  return () => {
    stopQuestions();
    un1();
    un2();
  };
}

let addressInput: HTMLInputElement | null = null;
export function registerAddressInput(el: HTMLInputElement | null): void {
  addressInput = el;
}

export function focusAddress(): void {
  addressInput?.focus();
  addressInput?.select();
}

/**
 * Mod-L (native menu accelerator). Focuses the address bar when the browser panel has focus
 * (its chrome row or the page itself); otherwise replays the key so editors keep their own Mod-L.
 */
export async function handleModL(): Promise<void> {
  const where = await browserFocus();
  if (where) {
    if (where === "page") await browserIpc.focusMain().catch(() => undefined);
    if (cover?.active()) {
      cover.dismiss();
      // The address bar comes back with the next render.
      await new Promise((r) => setTimeout(r, 30));
    }
    focusAddress();
    return;
  }
  const active = document.activeElement as HTMLElement | null;
  active?.dispatchEvent(new KeyboardEvent("keydown", { key: "l", code: "KeyL", metaKey: true, bubbles: true, cancelable: true }));
}

const questionOf = (nav: BrowserNavState): Array<[string, string]> => [
  ...(nav.auth ? [[`auth:${nav.auth.id}`, `${nav.auth.host} asks you to sign in. Type in the browser yourself; the agent never sees it.`] as [string, string]] : []),
  ...nav.downloads
    .filter((d) => d.status === "waiting")
    .map((d): [string, string] => [`download:${d.id}`, `Download ${d.fileName}? ${d.byAgent ? "Started by the agent" : "From your tab"}. The browser pane asks whether to save it.`]),
];

/**
 * Says sign-in and download questions to screen readers when they appear, from a region outside the
 * panels, so that one is heard while the browser is not on screen.
 */
export function announceQuestions(): () => void {
  const region = document.createElement("div");
  region.setAttribute("role", "status");
  region.setAttribute("aria-live", "polite");
  region.dataset.testid = "browser-announcer";
  region.className = "sr-only";
  document.body.appendChild(region);
  const heard = new Set<string>();
  const apply = (nav: BrowserNavState) => {
    const fresh = questionOf(nav).filter(([id]) => !heard.has(id));
    fresh.forEach(([id]) => heard.add(id));
    if (fresh.length) region.textContent = fresh.map(([, words]) => words).join(" ");
    else if (!questionOf(nav).length) region.textContent = "";
  };
  apply(useBrowser.getState().nav);
  const un = useBrowser.subscribe((s) => apply(s.nav));
  return () => {
    un();
    region.remove();
  };
}
