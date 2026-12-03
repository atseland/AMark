// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({ invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));

import { runCommand } from "../../app/commands";
import type { BrowserNavState, BrowserTab } from "../../lib/ipc";
import { useDocuments, type Doc } from "../../stores/documents";
import { DEFAULT_LAYOUT, FRESH_RUNTIME, isPanelShown, useLayout } from "../../stores/layout";
import { useCapture } from "../sources/captureStore";
import { BrowserPanel } from "./BrowserPanel";
import { useOverlays } from "./overlay";
import { EMPTY_NAV, focusBrowserTab, routeBrowserFind, tabLabel, useBrowser, useBrowserFind, useTabSpotlight } from "./store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
/** What the native side answers. */
let pageHasFocus = false;
let pageShown = true;
const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s)!;
const maybe = (s: string) => document.querySelector<HTMLElement>(s);
const all = (s: string) => [...document.querySelectorAll<HTMLElement>(s)];
const calls = (name: string) => tauri.invoke.mock.calls.filter(([c]) => c === name).map(([, a]) => a);
const pause = (ms = 120) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
const click = (el: Element) => act(async () => void (el as HTMLElement).click());
const key = (el: Element, k: string, extra: KeyboardEventInit = {}) =>
  act(async () => void el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...extra })));

const tab = (id: number, extra: Partial<BrowserTab> = {}): BrowserTab => ({ id, url: `https://site${id}.test/page`, title: `Page ${id}`, loading: false, favicon: null, needsAuth: false, ...extra });
function nav(tabs: BrowserTab[], extra: Partial<BrowserNavState> = {}): BrowserNavState {
  const activeTab = extra.activeTab ?? tabs[0]!.id;
  const active = tabs.find((t) => t.id === activeTab)!;
  return { ...EMPTY_NAV, created: true, visible: true, url: active.url, title: active.title, tabs, activeTab, ...extra };
}
const set = (...a: Parameters<typeof nav>) => act(async () => useBrowser.getState().setNav(nav(...a)));

const doc: Doc = { id: "d", kind: "file", path: "/w/a.md", text: "a", savedText: "a", view: "formatted", status: "ready", saveError: null };
const closedDocs: string[] = [];

beforeEach(async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  pageHasFocus = false;
  pageShown = true;
  closedDocs.length = 0;
  tauri.invoke.mockReset();
  tauri.invoke.mockImplementation(async (cmd) => {
    if (cmd === "browser_has_focus") return pageHasFocus;
    if (cmd === "browser_focus_page") return pageShown;
    if (cmd === "browser_tab_new") return 9;
    if (cmd === "browser_find") return { found: true, count: 1, current: 1 };
    return undefined;
  });
  useLayout.setState({ ...DEFAULT_LAYOUT, ...FRESH_RUNTIME });
  useLayout.getState().setVisible("browser", true);
  useOverlays.setState({ keys: new Set() });
  useCapture.setState({ captured: {}, busy: {}, notice: null, revealed: null });
  useBrowserFind.setState({ open: false, query: "", result: null });
  useTabSpotlight.setState({ tab: null });
  useDocuments.setState({
    docs: [doc],
    activeId: "d",
    close: async (id) => {
      closedDocs.push(id);
      return true;
    },
  });
  useBrowser.setState({ nav: nav([tab(1), tab(2)]) });
  document.body.innerHTML = "<div id=app></div>";
  root = createRoot($("#app"));
  await act(async () => root.render(<BrowserPanel />));
  await pause(20);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

const failed = () => tab(1, { url: "https://before.test/", title: "Before", failure: { url: "http://127.0.0.1:1/report", reason: "Could not connect to the server." } });

describe("a page that failed to load", () => {
  it("is named in the slot with the reason, and keeps its address on the bar and the tab", async () => {
    await set([failed(), tab(2)], { canGoBack: true, url: "https://before.test/" });
    const page = $('[data-testid="load-failure"]');
    expect(page.textContent).toContain("This page could not be loaded");
    expect(page.textContent).toContain("Could not connect to the server.");
    expect($('[data-testid="load-failure-url"]').textContent).toBe("http://127.0.0.1:1/report");
    expect($<HTMLInputElement>('[aria-label="Address"]').value).toBe("http://127.0.0.1:1/report");
    expect($("#browser-tab-1").textContent).toContain("127.0.0.1:1");
    expect($("#browser-tab-1").getAttribute("aria-label")).toContain("could not be loaded");
    expect(tabLabel(failed())).toBe("127.0.0.1:1");
    // The page that is still in the view is not offered as this one.
    expect($<HTMLButtonElement>('[data-testid="capture"]').disabled).toBe(true);
    expect(maybe('[data-testid="not-secure"]')).toBeNull();
    await click($('[aria-label="Open in default browser"]'));
    expect(calls("browser_open_external").at(-1)).toEqual({ url: "http://127.0.0.1:1/report" });
  });

  it("is tried again from the page and from Reload, and Back goes back", async () => {
    await set([failed()], { canGoBack: true });
    const button = (label: string) => all('[data-testid="load-failure"] button').find((b) => b.textContent === label)!;
    await click(button("Try again"));
    await click($('[aria-label="Reload"]'));
    expect(calls("browser_reload")).toHaveLength(2);
    await click(button("Back"));
    expect(calls("browser_back")).toHaveLength(1);
  });

  it("has no page to search", async () => {
    await set([failed()]);
    $<HTMLInputElement>('[aria-label="Address"]').focus();
    expect(await routeBrowserFind("show")).toBe(true);
    expect(useBrowserFind.getState().open).toBe(false);
  });
});

describe("the address", () => {
  it("shows the host in full strength until it is edited", async () => {
    expect($('[data-testid="address-host"]').textContent).toBe("site1.test");
    expect($('[data-testid="address-rest"]').textContent).toBe("/page");
    expect(maybe('[data-testid="not-secure"]')).toBeNull();
    await act(async () => $<HTMLInputElement>('[aria-label="Address"]').focus());
    expect(maybe('[data-testid="address-shown"]')).toBeNull();
    expect($<HTMLInputElement>('[aria-label="Address"]').value).toBe("https://site1.test/page");
  });

  it("says that an http page is not secure", async () => {
    await set([tab(1, { url: "http://plain.test/" })]);
    expect($('[data-testid="not-secure"]').textContent).toBe("Not secure");
    expect($('[aria-label="Address"]').getAttribute("aria-describedby")).toBe("address-insecure");
  });
});

describe("notices", () => {
  const notices = [
    { id: 3, tab: 1, message: "Blocked site1.test from using the camera.", at: 0 },
    { id: 4, tab: 2, message: "Could not download x.", at: 0 },
  ];

  it("count on the toolbar and mark their tab, without a row until asked for", async () => {
    await set([tab(1), tab(2)], { notices });
    const button = $('[data-testid="notice-button"]');
    expect(button.textContent).toBe("1");
    expect(maybe('[aria-label="Notices for this tab"]')).toBeNull();
    expect(all('[data-testid="tab-notice"]')).toHaveLength(2);
    await click(button);
    const list = $('[aria-label="Notices for this tab"]');
    expect(list.textContent).toContain("camera");
    expect(list.textContent).not.toContain("download");
    await click(list.querySelector('[aria-label="Dismiss"]')!);
    expect(calls("browser_notice_dismiss")).toEqual([{ id: 3 }]);
  });

  it("closes the list with the tab, and does not open it again by itself", async () => {
    await set([tab(1), tab(2)], { notices });
    await click($('[data-testid="notice-button"]'));
    await set([tab(1), tab(2)], { notices: [notices[1]!] });
    expect(maybe('[data-testid="notice-button"]')).toBeNull();
    await set([tab(1), tab(2)], { notices });
    expect(maybe('[aria-label="Notices for this tab"]')).toBeNull();
  });
});

describe("downloads and sign-in", () => {
  const download = { id: 1, tab: 1, fileName: "report.csv", path: "/d/report.csv", host: "127.0.0.1:49695", detail: "", byAgent: true };

  it("names the host and who started the download", async () => {
    await set([tab(1)], { downloads: [{ ...download, status: "done" }, { ...download, id: 2, status: "waiting", byAgent: false, host: "data:" }] });
    const origins = () => all('[data-testid="download-origin"]').map((e) => e.textContent);
    expect(origins()).toEqual(["from a data: address · in your tab"]);
    // The question comes first; the others are counted, and shown on request.
    expect($('[data-testid="downloads-earlier"]').textContent).toBe("1 earlier download");
    await click($('[data-testid="downloads-earlier"]'));
    expect(origins()).toEqual(["from a data: address · in your tab", "from 127.0.0.1:49695 · started by the agent"]);
  });

  it("keeps finished downloads to one line each and clears them together", async () => {
    const done = { ...download, status: "done" as const };
    await set([tab(1)], { downloads: [done, { ...done, id: 2, fileName: "b.csv" }, { ...done, id: 3, status: "failed" as const, detail: "refused" }, { ...done, id: 4, status: "downloading" as const }] });
    expect(all('[data-testid="download-row"]')).toHaveLength(4);
    expect($('[data-testid="download-row"][data-status="failed"]').textContent).toContain("Download failed: refused");
    await click($('[data-testid="downloads-clear"]'));
    // What is still on its way stays.
    expect(calls("browser_download_dismiss")).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
  });

  it("makes Sign in the primary button", async () => {
    await set([tab(1)], { auth: { id: 1, tab: 1, host: "x.test", port: 80, realm: "", insecure: true, failed: false } });
    const [signIn, cancel] = all('form[aria-label="Sign in"] button');
    expect(signIn!.className).toContain("bg-primary");
    expect(cancel!.className).not.toContain("bg-primary");
  });
});

describe("the agent in a tab", () => {
  it("is marked on that tab, in words too", async () => {
    await set([tab(1), tab(2, { agent: "acting" })]);
    expect($("#browser-tab-2").querySelector('[data-testid="agent-mark"]')!.getAttribute("data-use")).toBe("acting");
    expect($("#browser-tab-2").getAttribute("aria-label")).toContain("the agent is acting in this tab");
    expect($("#browser-tab-1").querySelector('[data-testid="agent-mark"]')).toBeNull();
    await set([tab(1), tab(2, { agent: "waiting" })]);
    expect($("#browser-tab-2").getAttribute("title")).toContain("waiting for your answer");
  });

  it("is scrolled into view in a strip too narrow for it, until the user picks a tab", async () => {
    // A strip 150 px wide of tabs 132 px apiece (jsdom lays nothing out).
    const define = (name: string, get: (el: HTMLElement) => number) => Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get() { return get(this as HTMLElement); } });
    const tabsList = (el: HTMLElement) => el.getAttribute("aria-label") === "Browser tabs";
    const key = (el: HTMLElement) => Number(el.dataset.stripKey ?? 0);
    define("clientWidth", (el) => (tabsList(el) ? 150 : 0));
    define("offsetLeft", (el) => (key(el) ? (key(el) - 1) * 132 : 0));
    define("offsetWidth", (el) => (key(el) ? 132 : 0));
    try {
      const list = () => $('[aria-label="Browser tabs"]');
      const inView = (id: number) => list().scrollLeft <= (id - 1) * 132 && id * 132 <= list().scrollLeft + 150;
      await set([tab(1), tab(2), tab(3), tab(4)]);
      expect(inView(1)).toBe(true);
      await set([tab(1), tab(2), tab(3, { agent: "waiting" }), tab(4)]);
      expect(inView(3)).toBe(true);
      // The user goes to another tab: that one is shown.
      await set([tab(1), tab(2), tab(3, { agent: "waiting" }), tab(4)], { activeTab: 4 });
      expect(inView(4)).toBe(true);
      await set([tab(1), tab(2, { agent: "acting" }), tab(3), tab(4)], { activeTab: 4 });
      expect(inView(2)).toBe(true);
      await set([tab(1), tab(2), tab(3), tab(4)], { activeTab: 4 });
      expect(inView(4)).toBe(true);
    } finally {
      for (const name of ["clientWidth", "offsetLeft", "offsetWidth"]) delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
    }
  });

  it("focusBrowserTab shows the panel, activates the tab and points it out", async () => {
    useLayout.getState().setVisible("browser", false);
    let ok = false;
    await act(async () => {
      ok = await focusBrowserTab(2);
    });
    expect(ok).toBe(true);
    expect(isPanelShown("browser")).toBe(true);
    expect(calls("browser_tab_activate")).toEqual([{ tab: 2 }]);
    expect(document.activeElement).toBe($("#browser-tab-2"));
    expect($('[data-strip-key="2"]').dataset.spotlight).toBe("true");
    expect(await focusBrowserTab(77)).toBe(false);
    expect(calls("browser_tab_activate")).toHaveLength(1);
  });
});

describe("⌘T and ⌘W", () => {
  const run = async (id: string) => {
    await act(async () => runCommand(id));
    await pause();
  };

  it("⌘T in the panel's controls opens a tab with the cursor in the address", async () => {
    await act(async () => $('[aria-label="Reload"]').focus());
    await key($('[aria-label="Reload"]'), "t", { metaKey: true, code: "KeyT" });
    await pause();
    expect(calls("browser_tab_new")).toHaveLength(1);
    expect(document.activeElement).toBe($('[aria-label="Address"]'));
  });

  it("⌘T elsewhere is not the browser's", async () => {
    const outside = document.body.appendChild(document.createElement("textarea"));
    await key(outside, "t", { metaKey: true, code: "KeyT" });
    await pause(20);
    expect(calls("browser_tab_new")).toHaveLength(0);
  });

  it("⌘W with the keyboard in the panel closes the active browser tab, not the document", async () => {
    await act(async () => $('[role="tabpanel"]').focus());
    pageShown = false;
    await run("close_tab");
    expect(calls("browser_tab_close")).toEqual([{ tab: 1 }]);
    expect(closedDocs).toEqual([]);
    // The keyboard stays in the browser.
    expect(document.activeElement).toBe($('[aria-label="Address"]'));
  });

  it("⌘W with the keyboard in the page closes the browser tab, even with a document tab focused behind it", async () => {
    document.body.insertAdjacentHTML("beforeend", '<div data-strip-key="d" data-closable><div role="tab" tabindex="0" id="doctab">a.md</div></div>');
    $("#doctab").focus();
    pageHasFocus = true;
    await run("close_tab");
    expect(calls("browser_tab_close")).toEqual([{ tab: 1 }]);
    expect(closedDocs).toEqual([]);
    expect(calls("browser_focus_page")).toHaveLength(1);
    // The key as the page's keyboard sends it.
    await run("browser_close_tab");
    expect(calls("browser_tab_close")).toHaveLength(2);
    await run("browser_new_tab");
    expect(calls("browser_tab_new")).toHaveLength(1);
  });

  it("⌘W in the editor still closes the document", async () => {
    const editor = document.body.appendChild(document.createElement("textarea"));
    editor.focus();
    await run("close_tab");
    expect(closedDocs).toEqual(["d"]);
    expect(calls("browser_tab_close")).toEqual([]);
  });
});

describe("closing find", () => {
  const open = async () => {
    await act(async () => void (await routeBrowserFind("show")));
    await pause(60);
    return $<HTMLInputElement>('input[aria-label="Find in page"]');
  };

  it("gives the keyboard back to the page it came from", async () => {
    pageHasFocus = true;
    const field = await open();
    expect(document.activeElement).toBe(field);
    pageHasFocus = false;
    await key(field, "Escape");
    await pause(20);
    expect(calls("browser_focus_page")).toHaveLength(1);
  });

  it("gives it back to the page also when a panel control is still named as focused", async () => {
    await act(async () => $('[aria-label="Reload"]').focus());
    pageHasFocus = true;
    const field = await open();
    pageHasFocus = false;
    await key(field, "Escape");
    await pause(20);
    expect(calls("browser_focus_page")).toHaveLength(1);
  });

  it("gives it back to the control it came from", async () => {
    const reload = $('[aria-label="Reload"]');
    await act(async () => reload.focus());
    await key(await open(), "Escape");
    await pause(20);
    expect(document.activeElement).toBe(reload);
    expect(calls("browser_focus_page")).toHaveLength(0);
  });
});
