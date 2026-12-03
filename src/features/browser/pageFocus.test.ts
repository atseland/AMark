// @vitest-environment jsdom
/** The keyboard's way into the page, and the questions said aloud. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({ invoke: vi.fn<(cmd: string) => Promise<unknown>>() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));

const { enterPageWhenShown, focusPageNow, IN_PAGE, usePageFocus } = await import("./pageFocus");
const { announceQuestions, EMPTY_NAV, useBrowser } = await import("./store");

const asked = () => tauri.invoke.mock.calls.filter(([c]) => c === "browser_focus_page").length;

beforeEach(() => {
  vi.useFakeTimers();
  tauri.invoke.mockReset();
  usePageFocus.setState({ said: "" });
  document.body.innerHTML = "<textarea></textarea>";
});
afterEach(() => vi.useRealTimers());

describe("into the page after an address", () => {
  it("waits until the page is on screen, and says where the keyboard went", async () => {
    let shown = false;
    tauri.invoke.mockImplementation(async (c) => c === "browser_focus_page" && shown);
    const done = enterPageWhenShown();
    await vi.advanceTimersByTimeAsync(250);
    expect(usePageFocus.getState().said).toBe("");
    shown = true;
    await vi.advanceTimersByTimeAsync(200);
    await done;
    expect(usePageFocus.getState().said).toBe(IN_PAGE);
  });

  it("gives up as soon as the user does something else: a keystroke never lands in a page", async () => {
    tauri.invoke.mockImplementation(async () => false);
    const done = enterPageWhenShown();
    await vi.advanceTimersByTimeAsync(150);
    const before = asked();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
    tauri.invoke.mockImplementation(async () => true);
    await vi.advanceTimersByTimeAsync(500);
    await done;
    expect(asked()).toBe(before);
  });

  it("does not take the keyboard from a field that has it", async () => {
    tauri.invoke.mockImplementation(async () => true);
    document.querySelector("textarea")!.focus();
    const done = enterPageWhenShown();
    await vi.advanceTimersByTimeAsync(500);
    await done;
    expect(asked()).toBe(0);
  });

  it("“Focus page” goes at once", async () => {
    tauri.invoke.mockImplementation(async () => true);
    await focusPageNow();
    expect(asked()).toBe(1);
    expect(usePageFocus.getState().said).toBe(IN_PAGE);
  });
});

describe("questions of the browser", () => {
  it("are said once when they appear, whether or not the browser is on screen", () => {
    const stop = announceQuestions();
    const said = () => document.querySelector('[data-testid="browser-announcer"]')!.textContent;
    const download = { id: 4, tab: 1, fileName: "results.csv", path: "/d/results.csv", host: "evals.test", detail: "", byAgent: true, status: "waiting" as const };
    useBrowser.getState().setNav({ ...EMPTY_NAV, auth: { id: 1, tab: 1, host: "evals.test", port: 443, realm: "", insecure: false, failed: false } });
    expect(said()).toBe("evals.test asks you to sign in. Type in the browser yourself; the agent never sees it.");
    useBrowser.getState().setNav({ ...useBrowser.getState().nav, downloads: [download] });
    expect(said()).toBe("Download results.csv? Started by the agent. The browser pane asks whether to save it.");
    useBrowser.getState().setNav({ ...EMPTY_NAV });
    expect(said()).toBe("");
    stop();
    expect(document.querySelector('[data-testid="browser-announcer"]')).toBeNull();
  });
});
