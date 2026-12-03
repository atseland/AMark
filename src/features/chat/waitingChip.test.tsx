// @vitest-environment jsdom
/** The title bar's chip: there while a request waits, and the way to it. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null), convertFileSrc: (p: string) => p }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));

const select = vi.fn(async () => undefined);
vi.mock("./store", async () => {
  const { create } = await import("zustand");
  return { useChat: create(() => ({ pending: {} as Record<string, string[]>, activeId: "here", select })) };
});

const { useChat } = await import("./store");
const { WaitingChip } = await import("./WaitingChip");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("the waiting chip", () => {
  it("shows only while a request waits, counts them, and goes to the card of the chat that waits", async () => {
    const el = document.createElement("div");
    const card = document.createElement("div");
    card.dataset.testid = "chat-approval";
    card.dataset.status = "pending";
    card.tabIndex = 0;
    document.body.append(el, card);
    const root = createRoot(el);
    await act(async () => root.render(<WaitingChip />));
    const chip = () => el.querySelector<HTMLButtonElement>('[data-testid="waiting-chip"]');
    expect(chip()).toBeNull();

    await act(async () => useChat.setState({ pending: { other: ["a1"] } }));
    expect(chip()!.textContent).toBe("Waiting for you");
    expect(chip()!.getAttribute("aria-label")).toBe("Waiting for you: the agent asks for permission. Go to the request");
    await act(async () => useChat.setState({ pending: { other: ["a1", "a2"] } }));
    expect(chip()!.textContent).toBe("Waiting for you· 2");

    await act(async () => chip()!.click());
    await act(() => new Promise<void>((r) => setTimeout(r, 60)));
    expect(select).toHaveBeenCalledWith("other");
    expect(document.activeElement).toBe(card);
    await act(async () => root.unmount());
  });
});
