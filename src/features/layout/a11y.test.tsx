// @vitest-environment jsdom
/** M9 phase 4: the accessibility list of the spec, checked where a component test can see it. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({ invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(async () => null) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke, convertFileSrc: (p: string) => p }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));

import { runCommand } from "../../app/commands";
import { useDocuments, type Doc } from "../../stores/documents";
import { DEFAULT_LAYOUT, FRESH_RUNTIME, useLayout } from "../../stores/layout";
import { useComments } from "../comments/store";
import { installSelectionMenuKeys } from "../editor/selectionToolbar";
import { FindPanel } from "../find/FindPanel";
import { useFind } from "../find/store";
import { announce, useAnnouncements } from "../review/announce";
import { searchSummaryWords } from "../search/SearchTab";
import { Shell } from "../shell/Shell";
import { TabStrip } from "../workspace/TabStrip";
import { regionsOnScreen } from "./focusCycle";
import { HiddenNotice, NOTICE_MS } from "./HiddenNotice";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s)!;
const render = (el: React.ReactNode) => act(async () => root.render(el));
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
  useDocuments.setState({ docs: [], activeId: null });
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
});

describe("reading order: landmarks", () => {
  it("the document is main; rail, side panel, margin and status bar are labelled", async () => {
    await render(<Shell />);
    await act(async () => useLayout.getState().setViewport(1440));
    expect($("main").getAttribute("aria-label")).toBe("Document");
    expect($('nav[data-panel="rail"]').getAttribute("aria-label")).toBeTruthy();
    expect($('aside[data-panel="sidebar"]').getAttribute("aria-label")).toBeTruthy();
    expect($('aside[data-panel="margin"]').getAttribute("aria-label")).toMatch(/Review margin/);
    expect($("footer").getAttribute("aria-label")).toBe("Status bar");
  });
});

describe("the window-too-narrow notice", () => {
  it("pauses while the pointer or the keyboard is on it", async () => {
    vi.useFakeTimers();
    await render(<HiddenNotice />);
    await act(async () => {
      useLayout.getState().setViewport(600);
      useLayout.getState().setVisible("chat", true);
    });
    const notice = () => document.querySelector<HTMLElement>('[data-testid="hidden-notice"]');
    expect(notice()).not.toBeNull();
    await act(async () => void notice()!.dispatchEvent(new FocusEvent("focusin", { bubbles: true })));
    await act(async () => void vi.advanceTimersByTime(NOTICE_MS * 2));
    expect(notice()).not.toBeNull();
    await act(async () => void notice()!.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
    await act(async () => void vi.advanceTimersByTime(NOTICE_MS + 10));
    expect(notice()).toBeNull();
  });
});

describe("document tabs move with ⌥⇧← and ⌥⇧→", () => {
  it("moves the focused tab and keeps the keyboard on it", async () => {
    useDocuments.setState({ docs: [doc(1), doc(2), doc(3)], activeId: "d1" });
    await render(<TabStrip />);
    const tab = (id: string) => $(`[data-strip-key="${id}"] [role="tab"]`);
    tab("d1").focus();
    await act(async () => void tab("d1").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", code: "ArrowRight", altKey: true, shiftKey: true, bubbles: true, cancelable: true })));
    await act(() => new Promise<void>((r) => setTimeout(r, 5)));
    expect(useDocuments.getState().docs.map((d) => d.id)).toEqual(["d2", "d1", "d3"]);
    expect(document.activeElement).toBe(tab("d1"));
    // At the end of the row it stays.
    await act(async () => void tab("d1").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", code: "ArrowLeft", altKey: true, shiftKey: true, bubbles: true, cancelable: true })));
    await act(async () => void tab("d1").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", code: "ArrowLeft", altKey: true, shiftKey: true, bubbles: true, cancelable: true })));
    expect(useDocuments.getState().docs.map((d) => d.id)).toEqual(["d1", "d2", "d3"]);
  });
});

describe("focus mode", () => {
  it("F6 goes round the title line (chip, open items, Leave focus) and the document", () => {
    useLayout.getState().setFocus(true);
    expect(regionsOnScreen()).toEqual(["title", "editor"]);
    useLayout.getState().setFocus(false);
    expect(regionsOnScreen()).not.toContain("title");
  });
});

describe("the selection menu from the keyboard", () => {
  it("⌥F10 enters it, arrows move, Enter presses, Escape goes back to the text", () => {
    document.body.innerHTML = `<div class="doc-root" data-doc="d1"><div id="root"><div class="ProseMirror" contenteditable="true"></div>
      <div class="milkdown-toolbar" data-show="true"><button class="toolbar-item" data-toolbar-item="bold">B</button><button class="toolbar-item" data-toolbar-item="italic">I</button><button class="toolbar-item" data-toolbar-item="ask">Ask agent</button></div></div></div>`;
    const root = $("#root");
    const pressed: string[] = [];
    root.querySelectorAll<HTMLElement>(".toolbar-item").forEach((b) => b.addEventListener("pointerdown", () => pressed.push(b.dataset.toolbarItem!)));
    let back = 0;
    const off = installSelectionMenuKeys(root, () => back++);
    const key = (el: Element, k: string, init: KeyboardEventInit = {}) => {
      const e = new KeyboardEvent("keydown", { key: k, code: k, bubbles: true, cancelable: true, ...init });
      el.dispatchEvent(e);
      return e;
    };
    expect(key($(".ProseMirror"), "F10", { altKey: true }).defaultPrevented).toBe(true);
    expect(document.activeElement?.textContent).toBe("B");
    expect($(".milkdown-toolbar").getAttribute("role")).toBe("toolbar");
    key(document.activeElement!, "ArrowLeft");
    expect(document.activeElement?.textContent).toBe("Ask agent");
    key(document.activeElement!, "Home");
    key(document.activeElement!, "ArrowRight");
    expect(document.activeElement?.textContent).toBe("I");
    key(document.activeElement!, "Enter");
    expect(pressed).toEqual(["italic"]);
    key(document.activeElement!, "Escape");
    expect(back).toBe(1);
    // Nothing selected, no menu: the key is left alone.
    $(".milkdown-toolbar").dataset.show = "false";
    expect(key($(".ProseMirror"), "F10", { altKey: true }).defaultPrevented).toBe(false);
    off();
  });
});

describe("announcements", () => {
  it("things said in the same moment are joined, not overwritten", async () => {
    await act(async () => {
      announce("Conflict: choose a version.");
      announce("Change 1 of 2, Outside AMark, conflict.");
    });
    expect(useAnnouncements.getState().text).toBe("Conflict: choose a version. Change 1 of 2, Outside AMark, conflict.");
    await Promise.resolve();
    announce("Next.");
    expect(useAnnouncements.getState().text).toBe("Next.");
  });

  it("the folder search says its summary when it ends", () => {
    const base = { query: "rule", running: false, error: null, summary: null };
    expect(searchSummaryWords({ ...base, running: true })).toBe("");
    expect(searchSummaryWords({ ...base, summary: { matches: 4, files: 2, truncated: false } as never })).toBe("4 matches in 2 files.");
    expect(searchSummaryWords({ ...base, summary: { matches: 0, files: 0, truncated: false } as never })).toBe("No results in the folder.");
    expect(searchSummaryWords({ ...base, error: "bad pattern" as never })).toBe("Search failed: bad pattern");
  });

  it("the find bar's toggles have names, and its counter is said when it settles", async () => {
    vi.useFakeTimers();
    useDocuments.setState({ docs: [doc(1)], activeId: "d1" });
    useFind.setState({ open: true, query: "a", status: { count: 3, current: 0 } as never });
    await render(<FindPanel />);
    const names = [...document.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")].map((b) => b.getAttribute("aria-label"));
    expect(names).toEqual(["Match case", "Whole word", "Regular expression"]);
    await act(async () => void vi.advanceTimersByTime(500));
    expect(useAnnouncements.getState().text).toBe("1 of 3 matches");
    useFind.setState({ open: false });
  });
});

describe("menu items for commands that had only a key", () => {
  it("the Review menu's items run the same commands as the keys", () => {
    const shown = useComments.getState().showCards;
    runCommand("comment_cards");
    expect(useComments.getState().showCards).toBe(!shown);
    runCommand("comment_cards");
    expect(useComments.getState().showCards).toBe(shown);
  });
});
