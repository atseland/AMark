// @vitest-environment jsdom
/**
 * Security review M2: a request card that moved, or whose surroundings an agent rearranged, takes
 * no answer for a moment, whether or not it was drawn anew. (The 500 ms window used to start only
 * when a card appeared or the list of cards beside it changed.)
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({ invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(async () => null) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke, convertFileSrc: (p: string) => p }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));

import { handlers } from "../../bridge/handlers";
import { DEFAULT_LAYOUT, FRESH_RUNTIME, isWanted, useLayout } from "../../stores/layout";
import { EMPTY_NAV, useBrowser } from "../browser/store";
import { ApprovalCard, KEY_GUARD_MS } from "./ApprovalCard";
import type { ApprovalChoice, ChatItem } from "./types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const item: ChatItem = { id: 2, kind: "approval", name: "Bash", status: "pending", approvalId: "a", input: { command: "ls" }, card: { always: "run ls" } };
const respond = vi.fn<(id: string, c: ApprovalChoice) => void>();

let root: Root;
let now = 1_000_000;
/** Where the card stands in the window; jsdom lays nothing out. */
let top = 100;
const card = () => document.querySelector<HTMLElement>('[data-testid="chat-approval"]')!;
const button = (id: string) => card().querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
const guard = () => card().querySelector('[data-testid="approval-guard"]')!.textContent;
const click = (id = "approve-once") => act(async () => void button(id).dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })));
const key = (k: string, extra: KeyboardEventInit = {}) => act(async () => void card().dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...extra })));
/** One frame of the window (the card reads its rectangle on each). */
const frame = () => act(() => new Promise<void>((r) => requestAnimationFrame(() => r())));
const wait = (ms: number) => void (now += ms);

beforeEach(async () => {
  now = 1_000_000;
  top = 100;
  respond.mockClear();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return this.matches('[data-testid="chat-approval"]') ? new DOMRect(900, top, 320, 180) : new DOMRect();
  });
  useLayout.setState({ ...DEFAULT_LAYOUT, ...FRESH_RUNTIME });
  useLayout.getState().setViewport(1440);
  useBrowser.setState({ nav: { ...EMPTY_NAV, activeTab: 1 } });
  document.body.innerHTML = "<div id=app></div>";
  root = createRoot(document.getElementById("app")!);
  await act(async () => root.render(<ApprovalCard item={item} onRespond={respond} />));
  // Long on screen, and still: the first answer counts.
  wait(10 * KEY_GUARD_MS);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
});

describe("a card that moved is not answered by what was aimed at its old place", () => {
  it("takes a click when it has stood still", async () => {
    await frame();
    await click();
    expect(respond).toHaveBeenCalledWith("a", "once");
  });

  it("ignores a click right after it moved, seen on a frame", async () => {
    top = 260; // a row above the page pushed it down; the card itself was not drawn anew
    await frame();
    wait(KEY_GUARD_MS - 1);
    await click();
    expect(respond).not.toHaveBeenCalled();
    expect(guard()).toBe("Keys work in a moment.");
    wait(2);
    await click();
    expect(respond).toHaveBeenCalledWith("a", "once");
  });

  it("ignores a click that arrives before any frame has seen the move", async () => {
    top = 40;
    await click("approve-session");
    expect(respond).not.toHaveBeenCalled();
    wait(KEY_GUARD_MS + 1);
    await click("approve-session");
    expect(respond).toHaveBeenCalledWith("a", "session");
  });

  it("starts the window again each time it moves (a slide)", async () => {
    for (let i = 0; i < 5; i++) {
      top += 30;
      await frame();
      wait(KEY_GUARD_MS - 100);
    }
    await click();
    expect(respond).not.toHaveBeenCalled();
  });

  it("round 2, 4: a focused button pressed from the keyboard (a click without a mouse) waits as well", async () => {
    top = 260;
    await frame();
    const press = (id: string) => act(async () => void button(id).dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 })));
    await press("approve-once");
    expect(respond).not.toHaveBeenCalled();
    expect(guard()).toBe("Keys work in a moment.");
    wait(KEY_GUARD_MS + 1);
    await press("approve-once");
    expect(respond).toHaveBeenCalledWith("a", "once");
  });

  it("holds its keys as well after a move", async () => {
    await act(async () => card().focus());
    wait(KEY_GUARD_MS + 1);
    top = 300;
    await frame();
    await key("Enter", { metaKey: true });
    expect(respond).not.toHaveBeenCalled();
    wait(KEY_GUARD_MS + 1);
    await key("Enter", { metaKey: true });
    expect(respond).toHaveBeenCalledWith("a", "once");
  });

  it("does not take its own “in a moment” line for a move", async () => {
    // The line makes the card taller, by the card's own doing.
    vi.mocked(Element.prototype.getBoundingClientRect).mockImplementation(function (this: Element) {
      return this.matches('[data-testid="chat-approval"]') ? new DOMRect(900, top, 320, guard() ? 200 : 180) : new DOMRect();
    });
    top = 260;
    await click();
    expect(guard()).toBe("Keys work in a moment.");
    expect(card().getBoundingClientRect().height).toBe(200);
    wait(KEY_GUARD_MS + 1);
    await frame();
    await click();
    expect(respond).toHaveBeenCalledWith("a", "once");
  });
});

describe("a layout change made while a request waits", () => {
  it("holds the answers after the agent's set_panels changed what is shown, even where the card's rectangle is the same", async () => {
    await act(async () => void (await handlers.set_panels!({ sidebar: { visible: !isWanted(useLayout.getState(), "sidebar") } })));
    wait(KEY_GUARD_MS - 60);
    await click();
    expect(respond).not.toHaveBeenCalled();
    wait(61);
    await click();
    expect(respond).toHaveBeenCalledWith("a", "once");
  });

  it("round 2, 4: a set_panels that changes nothing on screen does not hold a still card, however often it comes", async () => {
    const same = { chat: { visible: isWanted(useLayout.getState(), "chat") }, sidebar: { visible: isWanted(useLayout.getState(), "sidebar") } };
    for (let i = 0; i < 5; i++) {
      await act(async () => void (await handlers.set_panels!(same)));
      wait(KEY_GUARD_MS / 2);
    }
    await frame();
    await click();
    expect(respond).toHaveBeenCalledWith("a", "once");
  });

  it("final re-check, 4: switching the tab of a hidden side panel, however often, does not hold a still card", async () => {
    await act(async () => useLayout.getState().setVisible("sidebar", false));
    wait(KEY_GUARD_MS + 1);
    await frame();
    for (let i = 0; i < 6; i++) {
      await act(async () => void (await handlers.set_panels!({ sidebar_tab: i % 2 ? "outline" : "files" })));
      wait(KEY_GUARD_MS / 2);
    }
    await frame();
    await click();
    expect(respond).toHaveBeenCalledWith("a", "once");
  });

  it("holds them after any change of what the shell shows, and after a tab switch", async () => {
    await act(async () => useLayout.getState().setVisible("margin", true));
    await click();
    expect(respond).not.toHaveBeenCalled();
    wait(KEY_GUARD_MS + 1);
    await act(async () => useBrowser.setState({ nav: { ...EMPTY_NAV, activeTab: 2 } }));
    await click();
    expect(respond).not.toHaveBeenCalled();
    wait(KEY_GUARD_MS + 1);
    await click();
    expect(respond).toHaveBeenCalledWith("a", "once");
  });
});

describe("“Always” on a card of another chat (review L1)", () => {
  it("names the chat it is granted to", async () => {
    expect(button("approve-session").textContent).toContain("Always in this chat: run ls");
    await act(async () => root.render(<ApprovalCard item={item} onRespond={respond} from="Tidal sources" />));
    expect(button("approve-session").textContent).toContain("Always in the chat “Tidal sources”: run ls");
    expect(button("approve-session").textContent).toContain("delete that chat");
    expect(button("approve-session").textContent).not.toContain("this chat");
    expect(button("approve-session").title).not.toContain("this chat");
  });
});
