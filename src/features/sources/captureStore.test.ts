import { beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({ invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));

import type { BrowserNavState } from "../../lib/ipc";
import { useUi } from "../../stores/ui";
import { EMPTY_NAV, useBrowser } from "../browser/store";
import { useCapture } from "./captureStore";
import { startSourceViewer } from "./start";
import { source } from "./testSources";

const PAGE = "https://example.org/notes";
function nav(tabs: Array<{ id?: number; url: string; loading?: boolean }>, activeTab = 1): BrowserNavState {
  const list = tabs.map((t, i) => ({ id: t.id ?? i + 1, url: t.url, title: "", loading: !!t.loading, favicon: null, needsAuth: false }));
  const active = list.find((t) => t.id === activeTab)!;
  return { ...EMPTY_NAV, created: true, url: active.url, loading: active.loading, activeTab, tabs: list };
}
const go = (...a: Parameters<typeof nav>) => useBrowser.getState().setNav(nav(...a));
const capture = () => useCapture.getState();

beforeEach(() => {
  vi.useRealTimers();
  tauri.invoke.mockReset();
  tauri.invoke.mockImplementation(async (cmd) => (cmd === "sources_capture" ? source() : undefined));
  useCapture.setState({ captured: {}, busy: {}, notice: null });
  useUi.setState({ notices: [] });
  useBrowser.setState({ nav: nav([{ url: PAGE }, { url: "https://other.test/" }]) });
});

describe("capture", () => {
  it("captures the tab and marks its address until it navigates", async () => {
    const stop = startSourceViewer();
    await capture().capture(1);
    expect(tauri.invoke).toHaveBeenCalledWith("sources_capture", { tab: 1 });
    expect(capture().captured[1]).toEqual({ url: PAGE, sourceId: source().id });
    expect(capture().notice).toMatchObject({ tab: 1, sourceId: source().id, title: "Release notes" });
    // Switching tabs and a new title are not navigations.
    go([{ url: PAGE }, { url: "https://other.test/" }], 2);
    go([{ url: PAGE }, { url: "https://other.test/", loading: true }], 2);
    expect(capture().captured[1]).toBeDefined();
    go([{ url: `${PAGE}?page=2` }, { url: "https://other.test/" }]);
    expect(capture().captured[1]).toBeUndefined();
    // Going back does not bring the mark back: the page is loaded anew.
    go([{ url: PAGE }, { url: "https://other.test/" }]);
    expect(capture().captured[1]).toBeUndefined();
    stop();
  });

  it("clears on a reload of the same address, and when the tab is closed", async () => {
    const stop = startSourceViewer();
    await capture().capture(1);
    go([{ url: PAGE, loading: true }, { url: "https://other.test/" }]);
    expect(capture().captured[1]).toBeUndefined();
    await capture().capture(1);
    // Captured while loading: the load finishing keeps the mark.
    go([{ url: PAGE }, { url: "https://other.test/" }]);
    expect(capture().captured[1]).toBeDefined();
    go([{ id: 2, url: "https://other.test/" }], 2);
    expect(capture().captured[1]).toBeUndefined();
    expect(capture().notice).toBeNull();
    stop();
  });

  it("does not mark a page the tab moved to while capturing", async () => {
    const stop = startSourceViewer();
    let release!: () => void;
    tauri.invoke.mockImplementation(async (cmd) => {
      if (cmd !== "sources_capture") return undefined;
      await new Promise<void>((r) => (release = r));
      return source();
    });
    const running = capture().capture(1);
    expect(capture().busy[1]).toBe(true);
    await capture().capture(1);
    expect(tauri.invoke.mock.calls.filter(([c]) => c === "sources_capture")).toHaveLength(1);
    go([{ url: "https://elsewhere.test/" }, { url: "https://other.test/" }]);
    release();
    await running;
    expect(capture().captured[1]).toBeUndefined();
    expect(capture().busy[1]).toBeUndefined();
    // The capture itself exists and can be opened.
    expect(capture().notice?.sourceId).toBe(source().id);
    stop();
  });

  it("reports a failure; the notice stays until dismissed or the tab goes elsewhere", async () => {
    tauri.invoke.mockRejectedValueOnce({ kind: "other", message: "no page" });
    await capture().capture(1);
    expect(useUi.getState().notices[0]?.message).toBe("Capture failed: no page");
    expect(capture().captured[1]).toBeUndefined();
    vi.useFakeTimers();
    await capture().capture(1);
    expect(capture().notice).not.toBeNull();
    vi.advanceTimersByTime(600_000);
    expect(capture().notice).not.toBeNull();
    capture().dismiss(capture().notice!.id);
    expect(capture().notice).toBeNull();
    await capture().capture(1);
    capture().navigated(2);
    expect(capture().notice).not.toBeNull();
    capture().navigated(1);
    expect(capture().notice).toBeNull();
  });
});
