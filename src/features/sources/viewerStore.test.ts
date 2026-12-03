import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({
  invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  listeners: new Map<string, (e: { payload: unknown }) => void>(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, cb: (e: { payload: unknown }) => void) => {
    tauri.listeners.set(name, cb);
    return () => tauri.listeners.delete(name);
  }),
}));

import { isPanelShown, useLayout } from "../../stores/layout";
import { handleModL, registerAddressInput, routeBrowserFind, EMPTY_NAV, useBrowser, useBrowserFind } from "../browser/store";
import { startSourceViewer } from "./start";
import { fakeCommands, QUOTE, recheckResult, source, TEXT, type Commands } from "./testSources";
import { openSourceViewer } from "./viewer";
import { livePageUrl, useSourceViewer } from "./viewerStore";

const ID = "src_0123456789abcdef";
const NEW = "src_fedcba9876543210";
const viewer = () => useSourceViewer.getState();
const called = (cmd: string) => tauri.invoke.mock.calls.filter(([c]) => c === cmd).map(([, a]) => a);
const nav = (activeTab: number) => ({ ...EMPTY_NAV, activeTab, created: true });

let stop: () => void;
let sources: Record<string, { meta: ReturnType<typeof source>; text: string }>;

function backend(extra: Commands = {}) {
  tauri.invoke.mockImplementation(fakeCommands(sources, extra));
}

async function opened(quote: string | undefined = QUOTE) {
  openSourceViewer({ sourceId: ID, quote, label: "amark-3f2a9c1d" });
  await vi.waitFor(() => expect(viewer().status).toBe("ready"));
}

beforeEach(() => {
  sources = { [ID]: { meta: source(), text: TEXT }, [NEW]: { meta: source(NEW), text: "Release notes, rewritten." } };
  tauri.invoke.mockReset();
  backend();
  useBrowser.setState({ nav: nav(1) });
  useLayout.getState().setVisible("browser", false);
  document.body.innerHTML = "";
  stop = startSourceViewer();
});
afterEach(() => stop());

describe("opening the viewer", () => {
  it("shows the browser panel, loads the source and finds the quote", async () => {
    await opened();
    expect(isPanelShown("browser")).toBe(true);
    expect(viewer().source?.id).toBe(ID);
    expect(viewer().text).toBe(TEXT);
    const range = viewer().quote!.range!;
    expect(TEXT.slice(range.start, range.end)).toBe(QUOTE);
    expect(called("sources_check_quote")).toEqual([{ id: ID, quote: QUOTE }]);
    expect(called("browser_focus_main")).toHaveLength(1);
  });

  it("does without a quote", async () => {
    await opened("");
    expect(viewer().quote).toBeNull();
    expect(called("sources_check_quote")).toEqual([]);
  });

  it("says when the quote is not there, or could not be checked", async () => {
    await opened("Version 9.0 shipped in May 2030.");
    expect(viewer().quote).toEqual({ status: "missing", range: null });
    backend({
      sources_check_quote: () => {
        throw "boom";
      },
    });
    await opened();
    expect(viewer().quote).toEqual({ status: "error", range: null });
    expect(viewer().text).toBe(TEXT);
  });

  it("marks nothing for a range outside the text", async () => {
    backend({ sources_check_quote: () => ({ status: "found", start: 5, end: 100_000 }) });
    await opened();
    expect(viewer().quote).toEqual({ status: "found", range: null });
  });

  it("says when the source is not on this machine, or cannot be read", async () => {
    openSourceViewer({ sourceId: "src_0000000000000000" });
    await vi.waitFor(() => expect(viewer().status).toBe("unknown"));
    backend({
      sources_text: () => {
        throw { kind: "io", message: "disk on fire" };
      },
    });
    openSourceViewer({ sourceId: ID });
    await vi.waitFor(() => expect(viewer().status).toBe("error"));
    expect(viewer().error).toContain("disk on fire");
  });

  it("drops the answer for a source it no longer shows", async () => {
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    backend({ sources_get: async (a) => (a.id === ID ? (await slow, source()) : source(NEW)) });
    openSourceViewer({ sourceId: ID });
    openSourceViewer({ sourceId: NEW });
    await vi.waitFor(() => expect(viewer().status).toBe("ready"));
    release();
    await new Promise((r) => setTimeout(r, 10));
    expect(viewer().source?.id).toBe(NEW);
    viewer().close();
    expect(viewer().request).toBeNull();
  });
});

describe("closing the viewer", () => {
  it("happens when the tab changes or the panel is hidden", async () => {
    await opened();
    useBrowser.getState().setNav({ ...nav(1), title: "same tab" });
    expect(viewer().request).not.toBeNull();
    useBrowser.getState().setNav(nav(2));
    expect(viewer().request).toBeNull();
    await opened();
    useLayout.getState().setVisible("browser", false);
    expect(viewer().request).toBeNull();
  });

  it("gives the keyboard back where it was, when the user closes it", async () => {
    document.body.innerHTML = `<textarea></textarea><button></button>`;
    const editor = document.querySelector("textarea")!;
    editor.focus();
    await opened();
    document.querySelector("button")!.focus();
    // A second citation while open does not move the way back.
    await opened();
    viewer().close({ restoreFocus: true });
    expect(document.activeElement).toBe(editor);
  });
});

describe("open live page", () => {
  it("opens a new tab with a text fragment of the page's own words, and shows it as the live side", async () => {
    await opened();
    const url = "https://example.org/notes/#:~:text=Version%201.0%20shipped%20in%20March%202019.";
    expect(livePageUrl(viewer())).toBe(url);
    backend({ browser_tab_new: () => 7 });
    await viewer().openLive();
    const order = tauri.invoke.mock.calls.map(([c]) => c).filter((c) => c === "browser_tab_new" || c === "browser_navigate");
    expect(order).toEqual(["browser_tab_new", "browser_navigate"]);
    // Into the tab made for it, by its id, whatever tab is active by then (review L3).
    expect(called("browser_navigate")).toEqual([{ input: url, tab: 7 }]);
    expect(viewer().request).not.toBeNull();
    expect(viewer().mode).toBe("live");
    viewer().showCopy();
    expect(viewer().mode).toBe("copy");
  });

  it("round 2, 7: a tab switch while the live tab is being opened takes the source bar away", async () => {
    await opened();
    let made!: (id: number) => void;
    backend({ browser_tab_new: () => new Promise<number>((r) => (made = r)) });
    const going = viewer().openLive();
    await vi.waitFor(() => expect(made).toBeTypeOf("function"));
    // Meanwhile another tab (an agent's switch, or the user's) is brought forward.
    useBrowser.setState({ nav: nav(3) });
    made(7);
    await going;
    expect(viewer().request).toBeNull();
  });

  it("round 2, 7: the bar also goes when the new tab came forward and another followed it during the opening", async () => {
    await opened();
    let made!: (id: number) => void;
    backend({ browser_tab_new: () => new Promise<number>((r) => (made = r)) });
    const going = viewer().openLive();
    await vi.waitFor(() => expect(made).toBeTypeOf("function"));
    useBrowser.setState({ nav: nav(7) });
    useBrowser.setState({ nav: nav(1) });
    made(7);
    await going;
    expect(viewer().request).toBeNull();
  });

  it("final re-check, 7: the bar goes after a switch away and back to the tab from before", async () => {
    await opened();
    let made!: (id: number) => void;
    backend({ browser_tab_new: () => new Promise<number>((r) => (made = r)) });
    const going = viewer().openLive();
    await vi.waitFor(() => expect(made).toBeTypeOf("function"));
    useBrowser.setState({ nav: nav(3) });
    useBrowser.setState({ nav: nav(1) });
    made(7);
    await going;
    expect(viewer().request).toBeNull();
  });

  it("round 2, 7: the bar stays when the new tab is the one that came forward", async () => {
    await opened();
    let made!: (id: number) => void;
    backend({ browser_tab_new: () => new Promise<number>((r) => (made = r)) });
    const going = viewer().openLive();
    await vi.waitFor(() => expect(made).toBeTypeOf("function"));
    useBrowser.setState({ nav: nav(7) });
    made(7);
    await going;
    expect(viewer().request).not.toBeNull();
    expect(viewer().mode).toBe("live");
  });

  it("widens a quote cut inside a word, and uses the citation's quote when the capture lacks it", async () => {
    await opened("ersion 1.0 shipped in March 201");
    expect(livePageUrl(viewer())).toContain("text=Version%201.0%20shipped%20in%20March%202019");
    await opened("Something that is only live now");
    expect(livePageUrl(viewer())).toContain("text=Something%20that%20is%20only%20live%20now");
  });

  it("stays open when no tab can be opened", async () => {
    backend({
      browser_tab_new: () => {
        throw { kind: "navigation", message: "too many tabs" };
      },
    });
    await opened();
    await viewer().openLive();
    expect(viewer().request).not.toBeNull();
    expect(called("browser_navigate")).toEqual([]);
  });

  it("is not offered for an address the panel cannot open", async () => {
    sources[ID]!.meta = source(ID, { final_url: "data:text/html,x" });
    await opened();
    expect(livePageUrl(viewer())).toBeNull();
  });
});

describe("re-check", () => {
  it("reports the result and looks for the quote in the new capture", async () => {
    backend({ sources_recheck: () => [recheckResult(ID, { status: "changed_quote_missing", new_source_id: NEW })] });
    await opened();
    await viewer().runRecheck();
    expect(called("sources_recheck")).toEqual([{ ids: [ID], quotes: { [ID]: [viewer().request!.quote] } }]);
    expect(viewer().recheck.result?.status).toBe("changed_quote_missing");
    expect(viewer().recheck.quoteOnNew).toBe("missing");
    // The viewer keeps showing what the citation was made from.
    expect(viewer().source?.id).toBe(ID);
  });

  it("reports a failure", async () => {
    backend({
      sources_recheck: () => {
        throw "offline";
      },
    });
    await opened();
    await viewer().runRecheck();
    expect(viewer().recheck).toMatchObject({ running: false, result: null, error: "offline" });
  });

  it("follows changes to the shown source", async () => {
    await opened();
    delete sources[ID];
    tauri.listeners.get("amark://sources-changed")!({ payload: { ids: [NEW] } });
    expect(viewer().status).toBe("ready");
    tauri.listeners.get("amark://sources-changed")!({ payload: { ids: [ID] } });
    await vi.waitFor(() => expect(viewer().status).toBe("unknown"));
  });
});

describe("keys that reach the browser panel", () => {
  beforeEach(() => {
    document.body.innerHTML = `<section aria-label="Browser"><div tabindex="0"></div><input /></section><textarea></textarea>`;
    useBrowserFind.setState({ open: false, query: "", result: null });
  });

  it("searches the captured text with Mod-F and Mod-G, not the page", async () => {
    await opened();
    document.querySelector("div")!.focus();
    expect(await routeBrowserFind("show")).toBe(true);
    expect(viewer().find.open).toBe(true);
    expect(useBrowserFind.getState().open).toBe(false);
    viewer().setQuery("version");
    expect(viewer().find.matches).toHaveLength(2);
    await routeBrowserFind("next");
    expect(viewer().find.current).toBe(1);
    await routeBrowserFind("next");
    expect(viewer().find.current).toBe(0);
    await routeBrowserFind("prev");
    expect(viewer().find.current).toBe(1);
    viewer().closeFind();
    expect(viewer().find.matches).toEqual([]);
    expect(called("browser_find")).toEqual([]);
  });

  it("leaves Mod-F in the editor to the editor", async () => {
    await opened();
    document.querySelector("textarea")!.focus();
    expect(await routeBrowserFind("show")).toBe(false);
    expect(viewer().find.open).toBe(false);
  });

  it("puts the viewer away for the address bar (Mod-L)", async () => {
    await opened();
    const input = document.querySelector("input")!;
    registerAddressInput(input);
    document.querySelector("div")!.focus();
    await handleModL();
    expect(viewer().request).toBeNull();
    expect(document.activeElement).toBe(input);
    registerAddressInput(null);
  });
});
