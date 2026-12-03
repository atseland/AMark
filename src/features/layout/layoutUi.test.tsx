// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({ invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(async () => null) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));

import { runCommand } from "../../app/commands";
import { useDocuments, type Doc } from "../../stores/documents";
import { DEFAULT_LAYOUT, useLayout } from "../../stores/layout";
import { usePanelBadges } from "../../stores/panelBadges";
import { BrowserTabStrip } from "../browser/TabStrip";
import { TabStrip } from "../workspace/TabStrip";
import { PanelRow } from "./PanelRow";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s)!;
const all = (s: string) => [...document.querySelectorAll<HTMLElement>(s)];
const key = (el: Element, k: string, extra: KeyboardEventInit = {}) =>
  act(async () => void el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...extra })));
const tick = () => act(() => new Promise<void>((r) => setTimeout(r, 5)));
const render = (el: React.ReactNode) => act(async () => root.render(el));

const doc = (n: number): Doc => ({ id: `d${n}`, kind: "file", path: `/w/chapter-${n}.md`, text: "a", savedText: "a", view: "formatted", status: "ready", saveError: null });

beforeEach(() => {
  document.body.innerHTML = "<div id=app></div>";
  root = createRoot($("#app"));
  useLayout.setState({ ...DEFAULT_LAYOUT, viewport: 0, keep: null, refused: 0 });
  usePanelBadges.setState({ badges: {} });
});
afterEach(async () => {
  await act(async () => root.unmount());
});

describe("the panel row", () => {
  function Chat() {
    const [text, setText] = useState("");
    return <input aria-label="draft" value={text} onChange={(e) => setText(e.target.value)} onFocus={() => setText("half a message")} />;
  }
  const panels = {
    sidebar: () => <div>side</div>,
    editor: () => <div>edit</div>,
    drawer: () => <div>drawer</div>,
    browser: () => <div data-testid="browser">browser</div>,
    chat: () => <Chat />,
  };

  it("keeps a panel hidden for room mounted (its state survives); the browser is taken down", async () => {
    useLayout.getState().setVisible("browser", true);
    useLayout.getState().setVisible("chat", true);
    await render(<PanelRow panels={panels} />);
    await act(async () => useLayout.getState().setViewport(1200));
    await act(async () => $<HTMLInputElement>('[aria-label="draft"]').focus());
    await act(async () => useLayout.getState().setViewport(380));
    expect($("#chat").dataset.hiddenForRoom).toBe("true");
    expect($("#chat").style.display).toBe("none");
    expect(document.querySelector('[data-testid="browser"]')).toBeNull();
    expect($('[data-testid="hidden-notice"]').textContent).toContain("sidebar, browser and agent chat are hidden");
    expect(all('[role="separator"]')).toHaveLength(0);
    await act(async () => useLayout.getState().setViewport(1200));
    expect($<HTMLInputElement>('[aria-label="draft"]').value).toBe("half a message");
    expect(document.querySelector('[data-testid="browser"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="hidden-notice"]')).toBeNull();
  });

  it("saves a width only when a divider is moved, from the keyboard too", async () => {
    useLayout.getState().setVisible("chat", true);
    await render(<PanelRow panels={panels} />);
    await act(async () => useLayout.getState().setViewport(1400));
    const divider = $('[data-divider="editor:chat"]');
    expect(divider.getAttribute("aria-valuenow")).toBe("800");
    await key(divider, "ArrowLeft");
    expect(useLayout.getState().chat.width).toBe(356);
    expect(useLayout.getState().sidebar.width).toBe(260);
    expect($("#chat").style.width).toBe("356px");
    await act(async () => useLayout.getState().setViewport(800));
    expect(useLayout.getState().chat.width).toBe(356);
  });

  it("drags a divider with the pointer and gives up on Escape", async () => {
    await render(<PanelRow panels={panels} />);
    await act(async () => useLayout.getState().setViewport(1400));
    const divider = () => $('[data-divider="sidebar:editor"]');
    const pointer = (type: string, x: number, buttons = 1) =>
      act(async () => void divider().dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, button: 0, buttons })));
    await pointer("pointerdown", 260);
    await pointer("pointermove", 320);
    expect($("#sidebar").style.width).toBe("320px");
    expect(useLayout.getState().sidebar.width).toBe(260);
    await pointer("pointerup", 320, 0);
    expect(useLayout.getState().sidebar.width).toBe(320);
    await pointer("pointerdown", 320);
    await pointer("pointermove", 400);
    await key(document.body, "Escape");
    expect($("#sidebar").style.width).toBe("320px");
    await pointer("pointerup", 400, 0);
    expect(useLayout.getState().sidebar.width).toBe(320);
  });
});

describe("document tabs", () => {
  beforeEach(async () => {
    useDocuments.setState({
      docs: [doc(1), doc(2), doc(3)],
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

  it("has a close button on every tab that the keyboard can reach", async () => {
    const buttons = all('button[aria-label^="Close chapter"]');
    expect(buttons).toHaveLength(3);
    for (const b of buttons) expect(b.className).not.toMatch(/(^| )hidden( |$)/);
    expect(buttons.map((b) => b.tabIndex)).toEqual([-1, 0, -1]);
  });

  it("toggles panels, shows their badges and marks one hidden for room", async () => {
    const toggle = (p: string) => $(`[data-panel-toggle="${p}"]`);
    expect(all("[data-panel-toggle]").map((e) => e.dataset.panelToggle)).toEqual(["drawer", "browser", "chat"]);
    expect(toggle("chat").getAttribute("aria-pressed")).toBe("false");
    expect(toggle("chat").title).toBe("Show agent chat (⌥⌘J)");
    await act(async () => toggle("chat").click());
    expect(toggle("chat").getAttribute("aria-pressed")).toBe("true");
    await act(async () => usePanelBadges.getState().set("drawer", { count: 3 }));
    await act(async () => usePanelBadges.getState().set("drawer", { waiting: true }));
    expect(toggle("drawer").querySelector("[data-badge]")!.textContent).toBe("3");
    expect(toggle("drawer").getAttribute("aria-label")).toBe("Versions, review and sources, 3 waiting for you");
    await act(async () => usePanelBadges.getState().clear("drawer"));
    expect(toggle("drawer").querySelector("[data-badge]")).toBeNull();
    await act(async () => useLayout.getState().setViewport(400));
    expect(toggle("chat").getAttribute("aria-pressed")).toBe("false");
    expect(toggle("chat").dataset.hiddenForRoom).toBe("true");
    // The sidebar is not on screen: its button sits by the traffic lights, first in the row.
    expect(all("[data-panel-toggle]")[0]!.dataset.panelToggle).toBe("sidebar");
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
