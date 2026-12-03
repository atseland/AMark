import { beforeEach, describe, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => ({
  hasFocus: vi.fn(async () => false),
  focusMain: vi.fn(async () => undefined),
  find: vi.fn(async () => ({ found: true, count: 3, current: 1 })),
}));
vi.mock("../../lib/ipc", () => ({ browserIpc: ipc, browserEvents: {} }));

import { useLayout } from "../../stores/layout";
import { EMPTY_NAV, findStatus, routeBrowserFind, tabLabel, useBrowser, useBrowserFind } from "./store";

describe("tab labels", () => {
  it("uses the title, then the host, then a placeholder", () => {
    expect(tabLabel({ title: "Docs", url: "https://a.test/x" })).toBe("Docs");
    expect(tabLabel({ title: " ", url: "https://a.test:8/x" })).toBe("a.test:8");
    expect(tabLabel({ title: "", url: "about:blank" })).toBe("New tab");
    expect(tabLabel({ title: "", url: "not a url" })).toBe("not a url");
  });
});

describe("find status", () => {
  it("describes the result", () => {
    expect(findStatus("", { found: false, count: null, current: null })).toBe("");
    expect(findStatus("a", null)).toBe("");
    expect(findStatus("a", { found: false, count: 0, current: null })).toBe("No matches");
    expect(findStatus("a", { found: true, count: 7, current: 2 })).toBe("2 of 7");
    expect(findStatus("a", { found: true, count: 7, current: null })).toBe("7 matches");
    expect(findStatus("a", { found: true, count: null, current: null })).toBe("Found");
  });
});

describe("Mod-F routing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useBrowserFind.setState({ open: false, query: "", result: null });
    useBrowser.setState({ nav: { ...EMPTY_NAV, created: true } });
    useLayout.getState().setVisible("browser", true);
    document.body.innerHTML = "";
  });

  it("leaves the key to the editor when the browser has no focus or is hidden", async () => {
    expect(await routeBrowserFind("show")).toBe(false);
    useLayout.getState().setVisible("browser", false);
    ipc.hasFocus.mockResolvedValueOnce(true);
    expect(await routeBrowserFind("show")).toBe(false);
    expect(useBrowserFind.getState().open).toBe(false);
  });

  it("opens the page's find when the page has focus, and steps with Mod-G", async () => {
    ipc.hasFocus.mockResolvedValue(true);
    expect(await routeBrowserFind("show")).toBe(true);
    expect(ipc.focusMain).toHaveBeenCalled();
    expect(useBrowserFind.getState().open).toBe(true);
    useBrowserFind.setState({ query: "x" });
    await routeBrowserFind("prev");
    expect(ipc.find).toHaveBeenLastCalledWith("x", true, false);
    expect(useBrowserFind.getState().result).toEqual({ found: true, count: 3, current: 1 });
    ipc.hasFocus.mockResolvedValue(false);
  });

  it("works from the browser panel's own controls", async () => {
    document.body.innerHTML = `<section aria-label="Browser"><input /></section>`;
    document.querySelector("input")!.focus();
    expect(await routeBrowserFind("show")).toBe(true);
    expect(ipc.focusMain).not.toHaveBeenCalled();
  });

  it("believes the page over an element the app's document still calls focused", async () => {
    document.body.innerHTML = `<section aria-label="Browser"><input /></section>`;
    document.querySelector("input")!.focus();
    ipc.hasFocus.mockResolvedValueOnce(true);
    expect(await routeBrowserFind("show")).toBe(true);
    expect(ipc.focusMain).toHaveBeenCalled();
  });
});
