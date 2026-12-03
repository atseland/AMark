// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({ invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));

import { isPanelShown, useLayout } from "../../stores/layout";
import { BrowserPanel } from "../browser/BrowserPanel";
import { useOverlays } from "../browser/overlay";
import { EMPTY_NAV, useBrowser } from "../browser/store";
import { useCapture } from "./captureStore";
import { elsewhere, startSourceViewer } from "./start";
import { fakeCommands, QUOTE, source, TEXT } from "./testSources";
import { openSourceViewer } from "./viewer";
import { useSourceViewer } from "./viewerStore";

const ID = "src_0123456789abcdef";
const PAGE = "https://example.org/notes/";
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let stop: () => void;
const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
const pause = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
/** The visibility the native view was last asked for. */
const visible = () => (tauri.invoke.mock.calls.filter(([c]) => c === "browser_set_visible").at(-1)?.[1] as { visible: boolean } | undefined)?.visible;
const snapshots = () => tauri.invoke.mock.calls.filter(([c]) => c === "browser_snapshot_image").length;
const click = (label: string) => act(async () => void $(`[aria-label="${label}"]`)!.click());
const key = (target: Element, name: string) => act(async () => void target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })));

async function open(quote = QUOTE) {
  await act(async () => openSourceViewer({ sourceId: ID, quote }));
  await pause(100);
}

beforeEach(async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  tauri.invoke.mockReset();
  tauri.invoke.mockImplementation(
    fakeCommands({ [ID]: { meta: source(), text: TEXT } }, { sources_capture: () => source(), browser_snapshot_image: () => "data:image/png;base64,AA==" }),
  );
  const tab = { id: 1, url: PAGE, title: "Release notes", loading: false, favicon: null, needsAuth: false };
  useBrowser.setState({ nav: { ...EMPTY_NAV, created: true, visible: true, url: PAGE, tabs: [tab] } });
  useOverlays.setState({ keys: new Set() });
  useCapture.setState({ captured: {}, busy: {}, notice: null });
  useLayout.getState().setVisible("browser", true);
  stop = startSourceViewer();
  document.body.innerHTML = "<div id=app></div>";
  root = createRoot($("#app")!);
  await act(async () => root.render(<BrowserPanel />));
  await pause(100);
});
afterEach(async () => {
  await act(async () => root.unmount());
  stop();
  vi.unstubAllGlobals();
});

describe("the viewer in the browser panel", () => {
  it("hides the native view while shown and brings it back", async () => {
    expect(visible()).toBe(true);
    await open();
    expect(visible()).toBe(false);
    expect(snapshots()).toBe(0);
    expect($('[aria-label="Address"]')).toBeNull();
    expect($("[data-quote]")!.textContent).toBe(QUOTE);
    expect($('[data-testid="source-text"]')!.textContent).toBe(TEXT);
    // The quote comes first: the picture of the page is shown on request.
    expect($('img[alt^="Screenshot"]')).toBeNull();
    await act(async () => void $('section[aria-label="Screenshot"] button')!.click());
    expect($('img[alt^="Screenshot"]')!.getAttribute("src")).toBe(`amark-source://localhost/${ID}/shot.png`);
    expect($('[data-testid="source-url"]')!.textContent).toBe(source().final_url);
    expect(document.activeElement).toBe($('[data-testid="source-viewer"]'));
    await click("Close source viewer");
    expect(visible()).toBe(true);
    expect($('[aria-label="Address"]')).not.toBeNull();
    expect($('[data-testid="source-viewer"]')).toBeNull();
  });

  it("shows the page's text as text, never as markup", async () => {
    const hostile = `<img src=x onerror="alert(1)"> <script>alert(2)</script>`;
    tauri.invoke.mockImplementation(fakeCommands({ [ID]: { meta: source(ID, { title: "<b>t</b>", has_screenshot: false }), text: hostile } }));
    await open(hostile);
    expect($('[data-testid="source-text"]')!.textContent).toBe(hostile);
    expect($('[data-testid="source-viewer"]')!.querySelectorAll("img, script, b")).toHaveLength(0);
  });

  it("is labelled a captured copy, and takes the browser tabs' place meanwhile", async () => {
    expect($('[role="tab"]')!.getAttribute("aria-selected")).toBe("true");
    await open();
    expect($('[data-testid="captured-copy"]')!.textContent).toBe("Captured copy");
    expect($('[data-testid="captured-copy"]')!.getAttribute("aria-pressed")).toBe("true");
    expect($('[role="tab"]')).toBeNull();
    expect($('[role="tabpanel"]')!.getAttribute("aria-label")).toBe("Captured copy");
    await click("Close source viewer");
    expect($('[role="tab"]')!.getAttribute("aria-selected")).toBe("true");
  });

  it("says when the quote is not on the captured page", async () => {
    await open("This sentence is not on the page.");
    expect($('[data-testid="quote-notice"]')!.textContent).toContain("Quote not found on the captured page");
    expect($("[data-quote]")).toBeNull();
  });

  it("searches the captured text from its button, marking every match", async () => {
    await open();
    await click("Search the captured text");
    const field = $('input[aria-label="Find in captured text"]') as HTMLInputElement;
    await act(async () => useSourceViewer.getState().setQuery("version"));
    expect(field.value).toBe("version");
    expect($('[role="search"]')!.textContent).toBe("1 of 2");
    expect(document.querySelectorAll("[data-match]")).toHaveLength(2);
    await key(field, "Enter");
    expect($("[data-current]")!.dataset.match).toBe("1");
    // The quote stays marked under the search.
    expect([...document.querySelectorAll("[data-quote]")].map((e) => e.textContent).join("")).toBe(QUOTE);
    await key(field, "Escape");
    expect($('[role="search"]')).toBeNull();
    expect(useSourceViewer.getState().request).not.toBeNull();
  });

  it("closes the search first and then itself with Escape; Escape elsewhere is left alone", async () => {
    await open();
    await act(async () => useSourceViewer.getState().showFind());
    await key($('[data-testid="source-viewer"]')!, "Escape");
    expect(useSourceViewer.getState().find.open).toBe(false);
    const outside = document.body.appendChild(document.createElement("textarea"));
    await key(outside, "Escape");
    expect(useSourceViewer.getState().request).not.toBeNull();
    await key($('[data-testid="source-viewer"]')!, "Escape");
    expect(useSourceViewer.getState().request).toBeNull();
  });

  it("goes when another tab comes up (a card's tab link, the agent)", async () => {
    await open();
    const tabs = useBrowser.getState().nav.tabs;
    await act(async () => useBrowser.getState().setNav({ ...useBrowser.getState().nav, activeTab: 2, tabs: [...tabs, { ...tabs[0]!, id: 2 }] }));
    await pause(100);
    expect($('[data-testid="source-viewer"]')).toBeNull();
    expect(visible()).toBe(true);
  });

  it("switches to the live page in a tab of its own and back, and goes when that tab leaves the site", async () => {
    const nav = () => useBrowser.getState().nav;
    tauri.invoke.mockImplementation(fakeCommands({ [ID]: { meta: source(), text: TEXT } }, { browser_tab_new: () => 2 }));
    await open();
    await act(async () => void $('[data-testid="live-page"]')!.click());
    const live = (url: string) => act(async () => useBrowser.getState().setNav({ ...nav(), url, activeTab: 2, tabs: [nav().tabs[0]!, { ...nav().tabs[0]!, id: 2, url }] }));
    await live(PAGE);
    await pause(150);
    // The page itself is on screen, under the same rows, with its own address.
    expect(visible()).toBe(true);
    expect($('[data-testid="source-viewer"]')).toBeNull();
    expect($('[data-testid="live-page"]')!.getAttribute("aria-pressed")).toBe("true");
    expect($('[aria-label="Address"]')).not.toBeNull();
    await act(async () => void $('[data-testid="captured-copy"]')!.click());
    await pause(100);
    expect(visible()).toBe(false);
    expect($('[data-testid="source-viewer"]')).not.toBeNull();
    await act(async () => void $('[data-testid="live-page"]')!.click());
    await live("https://elsewhere.test/");
    expect($('[data-testid="viewer-bar"]')).toBeNull();
    expect(useSourceViewer.getState().request).toBeNull();
  });

  it("round 2, 6: beside the mark, a capture without a title is named by its address; the footnote's title is “cited as”", async () => {
    const { useCitations } = await import("./store");
    const { useDocuments } = await import("../../stores/documents");
    tauri.invoke.mockImplementation(fakeCommands({ [ID]: { meta: source(ID, { title: "" }), text: TEXT } }));
    const { scanCitations } = await import("./citations");
    const text = `# T\n\nOne.[^amark-11111111]\n\n[^amark-11111111]: [What the footnote says](https://example.org/notes), accessed 2026-12-02: “${QUOTE}” <!-- amark-cite {"source":"${ID}"} -->\n`;
    useDocuments.setState({ docs: [{ id: "d", kind: "file", path: "/p/a.md", text, savedText: text, view: "source", status: "ready", saveError: null }], activeId: "d" });
    const cited = scanCitations(text);
    expect(cited.map((c) => c.title)).toEqual(["What the footnote says"]);
    useCitations.setState({ byDoc: { d: cited } });
    await act(async () => openSourceViewer({ sourceId: ID, quote: QUOTE, label: "amark-11111111" }));
    await pause(100);
    expect($('[data-testid="viewer-title"]')!.textContent).toBe(source().final_url);
    expect($('[data-testid="viewer-cited-as"]')!.textContent).toBe("cited as “What the footnote says”");
    useCitations.setState({ byDoc: {} });
  });

  // Review L3: a site is an origin; another port of the cited host is another server.
  it("takes another port or a downgrade of the cited host for another site, an upgrade for the same", () => {
    const cited = "http://example.org/notes";
    expect(elsewhere("https://www.example.org/notes?x", cited)).toBe(false);
    expect(elsewhere("about:blank", cited)).toBe(false);
    expect(elsewhere("http://example.org:8080/notes", cited)).toBe(true);
    expect(elsewhere("https://example.org:8443/notes", "https://example.org/notes")).toBe(true);
    expect(elsewhere("http://example.org/notes", "https://example.org/notes")).toBe(true);
    expect(elsewhere("https://example.org.evil.test/", cited)).toBe(true);
    expect(elsewhere("file:///example.org", cited)).toBe(true);
    expect(elsewhere("not an address", cited)).toBe(true);
  });

  it("stays hidden under an overlay after closing, with a still image of the page", async () => {
    await open();
    await act(async () => useOverlays.getState().add("toast"));
    await click("Close source viewer");
    await pause(100);
    expect(visible()).toBe(false);
    expect(snapshots()).toBe(1);
    await act(async () => useOverlays.getState().remove("toast"));
    await pause(150);
    expect(visible()).toBe(true);
  });

  it("hides the view when the panel was closed and the viewer opens it", async () => {
    await act(async () => root.render(<></>));
    await act(async () => useLayout.getState().setVisible("browser", false));
    await act(async () => openSourceViewer({ sourceId: ID }));
    expect(isPanelShown("browser")).toBe(true);
    tauri.invoke.mockClear();
    await act(async () => root.render(<BrowserPanel />));
    await pause(100);
    expect(tauri.invoke.mock.calls.filter(([c]) => c === "browser_set_visible").map(([, a]) => a)).toEqual([{ visible: false }]);
    expect($('[data-testid="source-viewer"]')).not.toBeNull();
  });

  it("captures from the toolbar and offers the capture in the viewer", async () => {
    await click("Capture this page as a source");
    expect($('[data-testid="capture"]')!.dataset.captured).toBe("true");
    // The row says where the capture went, and the link goes there.
    await act(async () => void $('[data-testid="capture-saved"]')!.click());
    expect(isPanelShown("sources")).toBe(true);
    expect(useCapture.getState().revealed?.sourceId).toBe(ID);
    const notice = $('[data-testid="capture-notice"]')!;
    await act(async () => void [...notice.querySelectorAll("button")].find((b) => b.textContent === "View")!.click());
    await pause(100);
    expect(useSourceViewer.getState().request).toEqual({ sourceId: ID });
    await click("Close source viewer");
    await act(async () => useBrowser.getState().setNav({ ...useBrowser.getState().nav, url: `${PAGE}2`, tabs: [{ ...useBrowser.getState().nav.tabs[0]!, url: `${PAGE}2` }] }));
    expect($('[data-testid="capture"]')!.dataset.captured).toBe("false");
  });
});
