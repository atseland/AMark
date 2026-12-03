// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "zustand";
import { usePanelBadges } from "../../stores/panelBadges";
import type { PendingByChat } from "./queue";
import type { ChatItem } from "./types";
import { followBadges, startWaiting, TITLE, WAITING_TITLE, waitingWeight } from "./waiting";

const tick = () => new Promise((r) => setTimeout(r, 0));

function signals(focused: boolean) {
  return { setTitle: vi.fn(() => Promise.resolve()), isFocused: vi.fn(() => Promise.resolve(focused)), requestAttention: vi.fn(() => Promise.resolve()) };
}

describe("waiting for you", () => {
  beforeEach(() => usePanelBadges.setState({ badges: {} }));

  it("counts waiting badges and the drawer's count, not other counts", () => {
    expect(waitingWeight({ browser: { count: 3 }, chat: { waiting: true } })).toBe(1);
    expect(waitingWeight({ drawer: { count: 2 }, chat: { waiting: true, count: 2 } })).toBe(4);
  });

  it("says so in the window title and asks for attention only when AMark is not frontmost", async () => {
    const away = signals(false);
    const stop = followBadges(away);
    usePanelBadges.getState().set("drawer", { count: 1 });
    await tick();
    expect(away.setTitle).toHaveBeenLastCalledWith(WAITING_TITLE);
    expect(away.requestAttention).toHaveBeenLastCalledWith(true);
    usePanelBadges.getState().clear("drawer");
    await tick();
    expect(away.setTitle).toHaveBeenLastCalledWith(TITLE);
    expect(away.requestAttention).toHaveBeenLastCalledWith(false);
    stop();
    const here = signals(true);
    const stop2 = followBadges(here);
    usePanelBadges.getState().set("chat", { waiting: true });
    await tick();
    expect(here.requestAttention).not.toHaveBeenCalled();
    stop2();
  });

  it("badges the chat toggle and announces each card once", () => {
    const chat = create<{ pending: PendingByChat; items: Record<string, ChatItem[]> }>(() => ({ pending: {}, items: { s1: [] } }));
    const stop = startWaiting(chat, signals(true));
    const region = () => document.querySelector('[data-testid="waiting-announcer"]')!.textContent;
    const item: ChatItem = { id: 1, kind: "approval", status: "pending", approvalId: "a", name: "Bash", input: { command: "ls" }, card: {} };
    chat.setState({ pending: { s1: ["a"] } });
    expect(usePanelBadges.getState().badges.chat).toMatchObject({ waiting: true, count: 1, label: expect.stringContaining("Waiting for you") });
    chat.setState({ items: { s1: [item] } });
    expect(region()).toBe("The agent is waiting for you: Run a command");
    chat.setState({ pending: { s1: [] } });
    expect(usePanelBadges.getState().badges.chat).toBeUndefined();
    stop();
    expect(document.querySelector('[data-testid="waiting-announcer"]')).toBeNull();
  });
});
