// @vitest-environment jsdom
/**
 * Where a waiting request stands (M9 phase 3): one place at a time, chosen by what is on screen;
 * its keys only reach a card that is on screen; the countdown; focus mode.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({ invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(async () => null) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke, convertFileSrc: (p: string) => p }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));

import { runCommand } from "../../app/commands";
import type { BrowserNavState, BrowserTab } from "../../lib/ipc";
import { useDocuments, type Doc } from "../../stores/documents";
import { DEFAULT_LAYOUT, FRESH_RUNTIME, useLayout } from "../../stores/layout";
import { DEFAULT_PREFS, useSettings } from "../../stores/settings";
import { useOverlays } from "../browser/overlay";
import { EMPTY_NAV, useBrowser } from "../browser/store";
import { useReview } from "../review/store";
import { Shell } from "../shell/Shell";
import { useSourceViewer } from "../sources/viewerStore";
import { KEY_GUARD_MS } from "./ApprovalCard";
import { useComposer } from "./composerStore";
import { COUNTDOWN_FROM_MS, countdown, placeOf, type PlaceView } from "./placement";
import { useRequestPopover } from "./requests";
import { useChat } from "./store";
import type { ChatItem, SessionRow } from "./types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const tab = { id: 1, title: "Retrieval suite", url: "https://evals.test/suite" };
const request = (name: string, extra: Partial<ChatItem> = {}, card: ChatItem["card"] = { tab }): ChatItem => ({ id: 3, kind: "approval", name, status: "pending", approvalId: "a1", input: { ref: "a-e1" }, card, ...extra });
const click = request("mcp__amark__browser_click", {}, { tab, element: { role: "button", name: "Export results", kind: "", state: "found" } });

describe("the placement rule", () => {
  const view: PlaceView = { focus: false, lane: true, tenant: "web", activeTab: 1, copy: false };

  it("puts a call that acts in the page shown under that page", () => {
    for (const name of ["browser_click", "browser_type", "browser_select", "browser_press", "browser_evaluate"]) {
      expect(placeOf(request(`mcp__amark__${name}`), view), name).toBe("web");
    }
  });

  it("puts everything else in the margin: its lane, or a marker on its strip", () => {
    for (const lane of [true, false]) {
      const there = lane ? "margin" : "marker";
      const v = { ...view, lane };
      // Another tab, another tenant of the pane, no pane, the captured copy over the page.
      expect(placeOf(click, { ...v, activeTab: 2 })).toBe(there);
      expect(placeOf(click, { ...v, tenant: "chat" })).toBe(there);
      expect(placeOf(click, { ...v, tenant: null })).toBe(there);
      expect(placeOf(click, { ...v, copy: true })).toBe(there);
      // Opening and reading are not acts in the page, whatever the pane shows.
      expect(placeOf(request("mcp__amark__browser_open", {}, { tab, url: "https://github.com/acme" }), v)).toBe(there);
      expect(placeOf(request("mcp__amark__browser_snapshot", {}, { tab, site: "https://evals.test" }), v)).toBe(there);
      expect(placeOf(request("Bash", {}, {}), v)).toBe(there);
    }
  });

  it("leaves only the chip's popover in focus mode", () => {
    expect(placeOf(click, { ...view, focus: true })).toBe("focus");
  });

  it("counts down only a request that ends within 15 minutes", () => {
    const now = 1_000_000;
    expect(countdown(undefined, now)).toBeNull();
    expect(countdown(now + 12 * 3600_000, now)).toBeNull();
    expect(countdown(now + COUNTDOWN_FROM_MS + 1, now)).toBeNull();
    expect(countdown(now + COUNTDOWN_FROM_MS, now)!.text).toBe("15:00");
    expect(countdown(now + 492_000, now)!.text).toBe("8:12");
    expect(countdown(now - 5, now)!.text).toBe("0:00");
  });
});

let root: Root;
const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s)!;
const maybe = (s: string) => document.querySelector<HTMLElement>(s);
const all = (s: string) => [...document.querySelectorAll<HTMLElement>(s)];
const id = (s: string) => $(`[data-testid="${s}"]`);
const cards = () => all('[data-testid="chat-approval"][data-status="pending"]');
const pause = (ms = 60) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
const press = (el: Element) => act(async () => void (el as HTMLElement).click());
const key = (el: Element, k: string, extra: KeyboardEventInit = {}) =>
  act(async () => void el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...extra })));
const answers = () => tauri.invoke.mock.calls.filter(([c]) => c === "agent_approval_respond").map(([, a]) => a);

const doc: Doc = { id: "d", kind: "file", path: "/w/retrieval.md", text: "# Retrieval spec\n", savedText: "# Retrieval spec\n", view: "formatted", status: "ready", saveError: null };
const row: SessionRow = { id: "s", claudeSessionId: null, title: "Tighten Requirements", cwd: "/w", model: null, totalCostUsd: 0, lastUsage: null, createdAt: "2026-12-01T10:00:00Z", updatedAt: "2026-12-01T10:00:00Z" };
const browserTab = (n: number): BrowserTab => ({ id: n, url: `https://site${n}.test/`, title: `Page ${n}`, loading: false, favicon: null, needsAuth: false });
const nav = (activeTab: number): BrowserNavState => ({ ...EMPTY_NAV, created: true, visible: true, url: `https://site${activeTab}.test/`, tabs: [browserTab(1), browserTab(2)], activeTab });

const ask = (item: ChatItem) => act(async () => useChat.setState({ items: { s: [{ id: 1, kind: "user", text: "Check the suite." }, item] }, statuses: { s: "running" }, pending: { s: [item.approvalId!] } }));

/** Which places hold a card. */
const places = () => cards().map((c) => (c.closest('[data-testid="web-requests"]') ? "web" : c.closest('[data-testid="margin-requests"]') ? "margin" : c.closest('[data-testid="request-popover"]') ? "popover" : "elsewhere"));

describe("the requests in the window", () => {
  beforeEach(async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    // The editor's drawn cursor measures ranges, which jsdom does not lay out.
    Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
    Range.prototype.getBoundingClientRect = () => new DOMRect();
    tauri.invoke.mockClear();
    document.body.innerHTML = "<div id=app></div>";
    root = createRoot($("#app"));
    useLayout.setState({ ...DEFAULT_LAYOUT, ...FRESH_RUNTIME });
    useSettings.setState({ prefs: { ...DEFAULT_PREFS } });
    useReview.setState({ byDoc: {} });
    useDocuments.setState({ docs: [doc], activeId: "d" });
    useComposer.setState({ draft: "", images: [], attachments: [], focusWanted: false });
    useRequestPopover.setState({ open: false });
    useSourceViewer.getState().close();
    useBrowser.setState({ nav: nav(1) });
    useChat.setState({ sessions: [row], activeId: "s", items: { s: [] }, statuses: {}, pending: {}, queues: {}, cli: null, ready: true });
    await act(async () => root.render(<Shell />));
    await act(async () => useLayout.getState().setViewport(1440));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
  });

  it("shows each request in exactly one place, and moves it with what is on screen", async () => {
    await act(async () => useLayout.getState().setVisible("margin", true));
    await ask(click);
    expect(places()).toEqual(["margin"]);
    expect(id("agent-line").querySelector('[data-testid="chat-approval"]')).toBeNull();

    // The page it is about comes on screen: it goes under that page.
    await act(async () => useLayout.getState().setVisible("browser", true));
    expect(places()).toEqual(["web"]);
    expect(maybe('[data-testid="request-marker"]')).toBeNull();

    // Another tab: the pane keeps the margin a strip, so a marker, and no card until it is opened.
    await act(async () => useBrowser.getState().setNav(nav(2)));
    expect(places()).toEqual([]);
    expect(id("request-marker").getAttribute("aria-expanded")).toBe("false");
    await press(id("request-marker"));
    await pause();
    expect(places()).toEqual(["popover"]);
    expect(document.activeElement).toBe(cards()[0]);

    // The chat in the pane shows no card of its own: a way to the one there is.
    await act(async () => useLayout.getState().setVisible("chat", true));
    await pause();
    expect(places().filter((p) => p === "elsewhere")).toEqual([]);
    expect(id("chat-request-stub").textContent).toContain("Click the button Export results in tab 1");
    expect(cards().length).toBeLessThanOrEqual(1);
    await press(id("chat-request-stub"));
    await pause();
    expect(places()).toEqual(["popover"]);

    // Back to the page, with the margin asked for beside it: still one card, under the page.
    await act(async () => {
      useBrowser.getState().setNav(nav(1));
      useLayout.getState().setVisible("browser", true);
    });
    expect(places()).toEqual(["web"]);
  });

  it("answers from its place with the buttons, which say their keys", async () => {
    await act(async () => useLayout.getState().setVisible("browser", true));
    await ask(click);
    expect(id("approve-once").getAttribute("aria-keyshortcuts")).toBe("Meta+Enter");
    expect(id("approve-deny").getAttribute("aria-keyshortcuts")).toBe("Escape");
    expect([...id("approve-once").querySelectorAll("kbd")].map((k) => k.textContent)).toEqual(["⌘↩"]);
    await act(async () => cards()[0]!.focus());
    expect(id("approval-guard").textContent).toBe("Keys work in a moment.");
    // A mouse click aimed at what stood here a moment ago is no answer either.
    await act(async () => void id("approve-once").dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })));
    expect(answers()).toEqual([]);
    // Nor is a button pressed from the keyboard at once (round 2, 4); a moment later it is.
    await press(id("approve-once"));
    expect(answers()).toEqual([]);
    const later = Date.now() + 1000;
    vi.spyOn(Date, "now").mockImplementation(() => later);
    await press(id("approve-once"));
    expect(answers()).toEqual([expect.objectContaining({ approvalId: "a1", choice: "once" })]);
  });

  it("lets no key reach a request that is not on screen", async () => {
    await act(async () => useLayout.getState().setVisible("chat", true));
    await ask(click);
    expect(cards()).toHaveLength(0);
    const box = $<HTMLTextAreaElement>('[data-testid="chat-input"]');
    await act(async () => box.focus());
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    await key(box, "Enter", { metaKey: true });
    await key(document.body, "Escape");
    // The first Escape in the chat brings the card into sight instead of declining it unseen.
    await key(box, "Escape");
    expect(answers()).toEqual([]);
    await pause();
    expect(places()).toEqual(["popover"]);
    // Now it is on screen: Escape in the chat declines it, as before.
    now += KEY_GUARD_MS + 1;
    await key($('[data-testid="chat-input"]'), "Escape");
    expect(answers()).toEqual([expect.objectContaining({ approvalId: "a1", choice: "deny" })]);
  });

  it("opens the margin's lane by itself for a request, unless the margin was set to a strip", async () => {
    expect($('[data-panel="margin"]').dataset.margin).toBe("strip");
    await ask(click);
    expect(places()).toEqual(["margin"]);
  });

  it("closes the popover without answering when the keyboard or a click goes elsewhere", async () => {
    await act(async () => useLayout.setState({ margin: "strip" }));
    await ask(click);
    expect($('[data-panel="margin"]').dataset.margin).toBe("strip");
    await press(id("request-marker"));
    await pause();
    expect(places()).toEqual(["popover"]);
    await act(async () => void $('[data-panel="editor"]').dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expect(places()).toEqual([]);
    expect(answers()).toEqual([]);
  });

  // Security review M3: an open popover must never stand under the native page and take keys.
  it("hides the native page while the popover is open, follows its anchor, and starts the guard again when it moves", async () => {
    let left = 1000;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.matches('[data-testid="request-marker"]')) return new DOMRect(left, 120, 40, 40);
      const pop = this.closest('[data-testid="request-popover"]') as HTMLElement | null;
      // A card in the popover stands where the popover was put.
      return pop ? new DOMRect(0, parseFloat(pop.style.top), 340 - parseFloat(pop.style.right), 100) : new DOMRect();
    });
    Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true });
    await act(async () => useLayout.getState().setVisible("browser", true));
    await act(async () => useBrowser.getState().setNav(nav(2)));
    await ask(click);
    expect(useOverlays.getState().keys.size).toBe(0);
    await press(id("request-marker"));
    await pause();
    expect(places()).toEqual(["popover"]);
    // The browser panel swaps the page for its still image while any overlay is registered.
    expect(useOverlays.getState().keys.size).toBe(1);
    expect(id("request-popover").style.right).toBe("448px");

    let now = Date.now() + 10 * KEY_GUARD_MS;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    // The divider is dragged, or an agent resizes the pane: the anchor moves, the popover with it.
    left = 700;
    await pause();
    expect(id("request-popover").style.right).toBe("748px");
    await key(cards()[0]!, "Enter", { metaKey: true });
    expect(answers()).toEqual([]);
    now += KEY_GUARD_MS + 1;
    await key(cards()[0]!, "Enter", { metaKey: true });
    expect(answers()).toEqual([expect.objectContaining({ approvalId: "a1", choice: "once" })]);
  });

  it("closes the popover when its anchor is gone, and gives the page back", async () => {
    await act(async () => useLayout.getState().setVisible("browser", true));
    await act(async () => useBrowser.getState().setNav(nav(2)));
    await ask(click);
    await press(id("request-marker"));
    await pause();
    expect(places()).toEqual(["popover"]);
    // Focus mode takes the strip away (the chip's own popover is opened by the chip).
    await act(async () => runCommand("toggle_focus"));
    await pause();
    expect(maybe('[data-testid="request-popover"]')).toBeNull();
    expect(useOverlays.getState().keys.size).toBe(0);
    expect(answers()).toEqual([]);
  });

  it("counts down on the chip and the card only when the request ends soon", async () => {
    await act(async () => useLayout.getState().setVisible("margin", true));
    await ask(request("Bash", { approvalId: "long", input: { command: "ls" }, expiresAt: Date.now() + 12 * 3600_000 }, {}));
    expect(id("waiting-chip").textContent).toBe("Waiting for you");
    expect(maybe('[data-testid="approval-countdown"]')).toBeNull();
    expect(id("approval-expires").textContent).toContain("If nobody answers by");
    await ask(request("Bash", { approvalId: "soon", input: { command: "ls" }, expiresAt: Date.now() + 492_000 }, {}));
    expect(id("waiting-countdown").textContent).toBe("8:12");
    expect(id("approval-countdown").textContent).toBe("8:12");
    expect(id("approval-meter").querySelector("i")!.style.width).toBe("100%");
  });

  it("keeps only the document, the title line, a request's chip and the way out in focus mode (F8)", async () => {
    await act(async () => useLayout.getState().setVisible("browser", true));
    await ask(click);
    const editor = $('[data-panel="editor"]');
    // The keyboard was on the agent line, which goes: it must not fall to nothing.
    await act(async () => $<HTMLTextAreaElement>('[data-testid="chat-input"]').focus());
    await act(async () => runCommand("toggle_focus"));
    expect($('[data-panel="editor"]')).toBe(editor);
    expect(document.activeElement?.closest("[data-panel]")?.getAttribute("data-panel")).toBe("editor");
    for (const gone of ['[data-panel="rail"]', '[data-panel="sidebar"]', '[data-panel="margin"]', '[data-panel="pane"]', '[data-panel="agent"]', '[data-testid="formatting-bar"]', '[data-testid="doc-bars"]']) {
      expect(maybe(gone), gone).toBeNull();
    }
    expect(id("focus-title").textContent).toContain("retrieval.md · saved");
    expect(id("focus-leave").textContent).toBe("Leave focus F8");
    expect(id("focus-status").textContent).toBe("Focus mode (F8) · typewriter off (F9)");
    expect(cards()).toHaveLength(0);
    await press(id("waiting-chip"));
    await pause();
    expect(places()).toEqual(["popover"]);
    await act(async () => useSettings.getState().update({ typewriter_mode: true }));
    expect(id("focus-status").textContent).toContain("typewriter on (F9): the line you write stays in the middle");
    await press(id("focus-leave"));
    expect(maybe('[data-testid="focus-title"]')).toBeNull();
    // What was on screen before comes back, and the card with it.
    expect(places()).toEqual(["web"]);
  });

  it("opens a panel asked for from focus mode, and ends focus mode", async () => {
    await act(async () => runCommand("toggle_focus"));
    await act(async () => runCommand("toggle_chat"));
    expect(maybe('[data-testid="focus-title"]')).toBeNull();
    expect($('[data-panel="pane"]').dataset.tenant).toBe("chat");
  });
});
