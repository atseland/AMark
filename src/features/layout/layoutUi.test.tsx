// @vitest-environment jsdom
/** The shell: pane switching, the margin's slots, the dividers, the title bar's tabs and switches. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({ invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(async () => null) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke, convertFileSrc: (p: string) => p }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));

import { runCommand } from "../../app/commands";
import { useDocuments, type Doc } from "../../stores/documents";
import { DEFAULT_LAYOUT, fitOf, FRESH_RUNTIME, isPanelShown, useLayout } from "../../stores/layout";
import { usePanelBadges } from "../../stores/panelBadges";
import { BrowserTabStrip } from "../browser/TabStrip";
import { useReview } from "../review/store";
import { Margin } from "../margin/Margin";
import { Pane } from "../pane/Pane";
import { Shell } from "../shell/Shell";
import { TitleBar } from "../shell/TitleBar";
import { TabStrip } from "../workspace/TabStrip";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s)!;
const maybe = (s: string) => document.querySelector<HTMLElement>(s);
const all = (s: string) => [...document.querySelectorAll<HTMLElement>(s)];
const key = (el: Element, k: string, extra: KeyboardEventInit = {}) =>
  act(async () => void el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...extra })));
const tick = () => act(() => new Promise<void>((r) => setTimeout(r, 5)));
const render = (el: React.ReactNode) => act(async () => root.render(el));
const click = (s: string) => act(async () => $(s).click());
const width = (px: number) => act(async () => useLayout.getState().setViewport(px));

const doc = (n: number): Doc => ({ id: `d${n}`, kind: "file", path: `/w/chapter-${n}.md`, text: "a", savedText: "a", view: "formatted", status: "ready", saveError: null });

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  document.body.innerHTML = "<div id=app></div>";
  root = createRoot($("#app"));
  useLayout.setState({ ...DEFAULT_LAYOUT, ...FRESH_RUNTIME });
  usePanelBadges.setState({ badges: {} });
  useDocuments.setState({ docs: [], activeId: null });
  useReview.setState({ byDoc: {} });
});
afterEach(async () => {
  await act(async () => root.unmount());
});

describe("the shell", () => {
  beforeEach(async () => {
    await render(<Shell />);
    await width(1440);
  });

  it("has the rail, the side panel, the document, the margin strip and the agent line as regions", () => {
    expect(all("[data-panel]").map((e) => e.dataset.panel)).toEqual(["rail", "sidebar", "editor", "agent", "margin"]);
    expect($('[data-panel="editor"]').tagName).toBe("MAIN");
    expect($('[data-panel="margin"]').dataset.margin).toBe("strip");
    expect($('[data-panel="margin"]').style.width).toBe("56px");
    expect($('[data-panel="sidebar"]').style.width).toBe("200px");
    expect(all('[data-testid="titlebar-export"]')).toHaveLength(1);
    expect(maybe('footer[aria-label="Status bar"]')).not.toBeNull();
  });

  it("shows one tenant in the pane; the switcher and the title bar change it", async () => {
    await click('[data-panel-toggle="chat"]');
    expect($('[data-panel="pane"]').dataset.tenant).toBe("chat");
    expect($('[data-panel="pane"]').style.width).toBe("600px");
    expect(maybe('[data-panel="sidebar"]')).toBeNull();
    expect($('[data-panel="margin"]').dataset.margin).toBe("strip");
    // The agent line only says where the chat went.
    expect($('[data-panel="agent"]').textContent).toBe("Chat is open in the side paneBack to one line");
    expect(all('[data-testid="chat-panel"]')).toHaveLength(1);
    expect(all('[data-testid="chat-input"]')).toHaveLength(1);

    await click("#pane-tab-sources");
    expect($('[data-panel="pane"]').dataset.tenant).toBe("sources");
    expect(all('[data-testid="chat-panel"]')).toHaveLength(0);
    expect(maybe('[aria-label="Browser"]')).toBeNull();
    // The chat is back on its line while something else is in the pane.
    expect(all('[data-panel="agent"] [data-testid="chat-input"]')).toHaveLength(1);

    await click('[data-panel-toggle="browser"]');
    expect(maybe('section[aria-label="Browser"]')).not.toBeNull();
    expect($('[data-panel-toggle="browser"]').getAttribute("aria-pressed")).toBe("true");
    expect($("#pane-tab-web").getAttribute("aria-selected")).toBe("true");

    await click('[aria-label="Close the side pane"]');
    expect(maybe('[data-panel="pane"]')).toBeNull();
    expect(maybe('[data-panel="sidebar"]')).not.toBeNull();
  });

  it("hands the keyboard on when the region that has it goes away", async () => {
    const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 30)));
    await act(async () => runCommand("toggle_browser"));
    await act(async () => $('[aria-label="Close the side pane"]').focus());
    await click('[aria-label="Close the side pane"]');
    await settle();
    expect(document.activeElement?.closest("[data-panel]")?.getAttribute("data-panel")).toBe("editor");
    await click('[data-testid="strip-comments"]');
    await act(async () => $('[data-panel="margin"]').focus());
    await act(async () => runCommand("toggle_margin"));
    await settle();
    expect(document.activeElement?.closest("[data-panel]")?.getAttribute("data-panel")).toBe("margin");
    // Back from the pane: to the message box on its line.
    await act(async () => runCommand("toggle_chat"));
    await click('[data-testid="agent-line-back"]');
    await settle();
    expect(document.activeElement?.closest("[data-panel]")?.getAttribute("data-panel")).toBe("agent");
  });

  it("moves between the pane's tenants with the arrow keys", async () => {
    await act(async () => runCommand("toggle_chat"));
    // Shown from the keyboard: the message box takes it first.
    await act(() => new Promise<void>((r) => setTimeout(r, 40)));
    expect(document.activeElement?.getAttribute("data-testid")).toBe("chat-input");
    await act(async () => $("#pane-tab-chat").focus());
    await key($("#pane-tab-chat"), "ArrowRight");
    await key(document.activeElement!, "Enter");
    expect($('[data-panel="pane"]').dataset.tenant).toBe("web");
  });

  it("keeps what is half written when the conversation moves between the line and the pane", async () => {
    const box = () => $<HTMLTextAreaElement>('[data-testid="chat-input"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(box(), "half a message");
      box().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => runCommand("toggle_chat"));
    expect(box().closest("[data-panel]")!.getAttribute("data-panel")).toBe("pane");
    expect(box().value).toBe("half a message");
    await click('[data-testid="agent-line-back"]');
    expect(box().closest("[data-panel]")!.getAttribute("data-panel")).toBe("agent");
    expect(box().value).toBe("half a message");
  });

  it("collapses the chat to its line in a narrow window and says so", async () => {
    await act(async () => runCommand("toggle_chat"));
    await width(1000);
    expect(maybe('[data-panel="pane"]')).toBeNull();
    expect(all('[data-panel="agent"] [data-testid="chat-input"]')).toHaveLength(1);
    expect($('[data-testid="hidden-notice"]').textContent).toContain("the chat pane is hidden");
    expect($('[data-panel-toggle="chat"]').dataset.hiddenForRoom).toBe("true");
    await width(1440);
    expect($('[data-panel="pane"]').dataset.tenant).toBe("chat");
    expect(maybe('[data-testid="hidden-notice"]')).toBeNull();
  });

  it("saves a width only when a divider is moved, from the keyboard too, and Enter resets it", async () => {
    const divider = () => $('[data-divider="sidebar"]');
    expect(divider().getAttribute("aria-valuenow")).toBe("200");
    await key(divider(), "ArrowRight");
    expect(useLayout.getState().sidebar.width).toBe(216);
    expect($('[data-panel="sidebar"]').style.width).toBe("216px");
    await key(divider(), "Enter");
    expect(useLayout.getState().sidebar.width).toBeNull();
    await act(async () => runCommand("toggle_browser"));
    await key($('[data-divider="pane"]'), "ArrowRight");
    expect(useLayout.getState().pane.width).toBe(584);
    expect($('[data-panel="pane"]').style.width).toBe("584px");
    await act(async () => void $('[data-divider="pane"]').dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    expect(useLayout.getState().pane.width).toBeNull();
  });

  it("drags a divider with the pointer and gives up on Escape", async () => {
    const divider = () => $('[data-divider="sidebar"]');
    const pointer = (type: string, x: number, buttons = 1) =>
      act(async () => void divider().dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, button: 0, buttons })));
    await pointer("pointerdown", 248);
    await pointer("pointermove", 308);
    await pointer("pointerup", 308, 0);
    expect(useLayout.getState().sidebar.width).toBe(260);
    await pointer("pointerdown", 308);
    await pointer("pointermove", 408);
    expect(useLayout.getState().sidebar.width).toBe(360);
    await key(document.body, "Escape");
    expect(useLayout.getState().sidebar.width).toBe(260);
  });

  it("the rail chooses the side panel's view, and closes it when pressed again", async () => {
    await click('[data-rail="versions"]');
    expect($('[data-panel="sidebar"]').dataset.view).toBe("versions");
    expect($('[data-rail="versions"]').getAttribute("aria-pressed")).toBe("true");
    expect($('[data-panel="sidebar"]').textContent).toContain("Open a document to see its versions.");
    await click('[data-rail="versions"]');
    expect(maybe('[data-panel="sidebar"]')).toBeNull();
    // Beside an open pane the tree is closed until the rail asks for it.
    await act(async () => runCommand("toggle_browser"));
    await click('[data-rail="outline"]');
    expect($('[data-panel="sidebar"]').dataset.view).toBe("outline");
  });
});

describe("the margin's slots", () => {
  it("puts a waiting request above the cards, and its marker on the strip", async () => {
    await act(async () => useLayout.getState().setViewport(1440));
    await render(<Margin waiting={<div data-testid="request">request</div>} waitingMarker={<div data-testid="marker">!</div>} />);
    expect($('[data-panel="margin"]').dataset.margin).toBe("strip");
    expect($('[data-slot="waiting"]').textContent).toBe("!");
    await click('[data-testid="strip-comments"]');
    const lane = $('[data-panel="margin"]');
    expect(lane.dataset.margin).toBe("lane");
    expect(lane.firstElementChild!.getAttribute("data-slot")).toBe("waiting");
    expect(lane.firstElementChild!.textContent).toBe("request");
    expect(lane.textContent).toContain("Open a document to review its changes.");
    expect(maybe('[data-testid="review-margin"]')).not.toBeNull();
    await act(async () => runCommand("toggle_margin"));
    expect($('[data-panel="margin"]').dataset.margin).toBe("strip");
  });

  it("is on screen only through its widths from the fit rules", async () => {
    await act(async () => {
      useLayout.getState().setViewport(1280);
      useLayout.getState().setContent(true);
    });
    await render(<Margin />);
    expect($('[data-panel="margin"]').style.width).toBe("264px");
    await width(1440);
    expect($('[data-panel="margin"]').style.width).toBe("300px");
    expect(fitOf(useLayout.getState()).lane).toBe(true);
  });
});

describe("document tabs", () => {
  beforeEach(async () => {
    useDocuments.setState({
      docs: [doc(1), { ...doc(2), text: "ab" }, { ...doc(3), kind: "draft", path: null }],
      activeId: "d2",
      activate: (id) => useDocuments.setState({ activeId: id }),
      close: async (id) => {
        useDocuments.setState((s) => ({ docs: s.docs.filter((d) => d.id !== id), activeId: s.activeId === id ? "d1" : s.activeId }));
        return true;
      },
    });
    await render(<TabStrip />);
  });
  const tabs = () => all('[role="tab"]');

  it("write each document's save state beside its name", async () => {
    expect(all('[data-testid="save-status"]').map((e) => e.textContent)).toEqual(["saved", "saving", "draft"]);
    expect(tabs()[1]!.getAttribute("aria-label")).toBe("chapter-2.md, saving");
    await act(async () => useReview.setState({ byDoc: { d1: { conflict: { theirs: "", at: "" }, changes: [] } as never } }));
    expect(all('[data-testid="save-status"]')[0]!.textContent).toBe("conflict");
    await act(async () => useDocuments.setState((s) => ({ docs: s.docs.map((d) => (d.id === "d2" ? { ...d, saveError: "disk full" } : d)) })));
    const failed = all('[data-testid="save-status"]')[1]!;
    expect([failed.textContent, failed.getAttribute("role")]).toEqual(["save failed", "alert"]);
  });

  it("is one tab stop; arrows move, Enter opens, Delete closes and hands the focus on", async () => {
    expect(tabs().map((t) => t.tabIndex)).toEqual([-1, 0, -1]);
    expect(tabs()[1]!.getAttribute("title")).toBe("/w/chapter-2.md");
    await act(async () => tabs()[1]!.focus());
    await key(tabs()[1]!, "ArrowRight");
    expect(document.activeElement).toBe(tabs()[2]);
    expect(useDocuments.getState().activeId).toBe("d2");
    await key(tabs()[2]!, "Enter");
    expect(useDocuments.getState().activeId).toBe("d3");
    await key(tabs()[2]!, "Delete");
    await tick();
    expect(useDocuments.getState().docs.map((d) => d.id)).toEqual(["d1", "d2"]);
    expect(document.activeElement).toBe(tabs()[1]);
  });

  it("lets ⌘W close the focused tab, and the active one otherwise", async () => {
    await act(async () => tabs()[1]!.focus());
    await key(tabs()[1]!, "ArrowLeft");
    await act(async () => runCommand("close_tab"));
    await tick();
    expect(useDocuments.getState().docs.map((d) => d.id)).toEqual(["d2", "d3"]);
    await act(async () => (document.activeElement as HTMLElement).blur());
    await act(async () => runCommand("close_tab"));
    await tick();
    expect(useDocuments.getState().docs.map((d) => d.id)).toEqual(["d3"]);
  });

  it("has a close button on every tab that the keyboard can reach", () => {
    const buttons = all('button[aria-label^="Close chapter"], button[aria-label^="Close Untitled"], button[aria-label^="Close a"]');
    expect(buttons).toHaveLength(3);
    for (const b of buttons) expect(b.className).not.toMatch(/(^| )hidden( |$)/);
    expect(buttons.map((b) => b.tabIndex)).toEqual([-1, 0, -1]);
  });
});

describe("the title bar", () => {
  it("has the panel switches with the open count, their badges and the mark for hidden ones", async () => {
    useDocuments.setState({ docs: [{ ...doc(1), text: '<!--amark: {"author":"A","time":""}@@why-->x<!--amark-end-->' }], activeId: "d1" });
    await render(<TitleBar />);
    const toggle = (p: string) => $(`[data-panel-toggle="${p}"]`);
    expect(all("[data-panel-toggle]").map((e) => e.dataset.panelToggle)).toEqual(["sidebar", "margin", "browser", "chat"]);
    expect(toggle("margin").textContent).toBe("Margin1");
    expect(toggle("margin").getAttribute("aria-label")).toBe("Margin, 1 open");
    expect(toggle("chat").getAttribute("aria-pressed")).toBe("false");
    expect(toggle("chat").title).toBe("Show the chat pane (⌥⌘J)");
    await act(async () => toggle("chat").click());
    expect(toggle("chat").getAttribute("aria-pressed")).toBe("true");
    await act(async () => usePanelBadges.getState().set("margin", { count: 3, waiting: true, label: "Waiting for you: 3 proposals" }));
    expect(toggle("margin").querySelector('[data-badge="waiting"]')).not.toBeNull();
    expect(toggle("margin").getAttribute("aria-label")).toBe("Margin, 1 open, Waiting for you: 3 proposals");
    await width(600);
    expect(toggle("chat").getAttribute("aria-pressed")).toBe("false");
    expect(toggle("chat").dataset.hiddenForRoom).toBe("true");
    expect(isPanelShown("chat")).toBe(false);
  });

  it("drags the window from its empty parts only", async () => {
    await render(<TitleBar />);
    expect($('header[aria-label="Title bar"]').hasAttribute("data-tauri-drag-region")).toBe(true);
    for (const el of all("[data-tauri-drag-region]")) expect(["BUTTON", "INPUT", "A"]).not.toContain(el.tagName);
  });
});

describe("browser tabs", () => {
  const tab = (id: number) => ({ id, url: `https://${id}.test/`, title: `Page ${id}`, loading: false, favicon: null, needsAuth: false });

  it("shows the number the agent uses and closes a background tab from the keyboard", async () => {
    await render(<BrowserTabStrip tabs={[tab(2), tab(5)]} activeTab={5} />);
    expect(all('[data-testid="tab-number"]').map((e) => e.textContent)).toEqual(["2", "5"]);
    const tabs = all('[role="tab"]');
    expect(tabs[0]!.title).toBe("Tab 2: Page 2\nhttps://2.test/");
    expect(tabs.map((t) => t.tabIndex)).toEqual([-1, 0]);
    await act(async () => tabs[1]!.focus());
    await key(tabs[1]!, "Home");
    await key(tabs[0]!, "Delete");
    expect(tauri.invoke).toHaveBeenCalledWith("browser_tab_close", { tab: 2 });
  });
});

describe("the pane alone", () => {
  it("draws nothing while it is closed", async () => {
    await render(<Pane />);
    expect(maybe('[data-panel="pane"]')).toBeNull();
  });
});
