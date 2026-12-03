// @vitest-environment jsdom
/** M7 review fixes F2: the strip in the editor column while a card waits and the chat is hidden. */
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
const { WaitingStrip } = await import("./WaitingStrip");
const { DEFAULT_LAYOUT, useLayout } = await import("../../stores/layout");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("a waiting card with the chat hidden", () => {
  it("is said in the editor column; Show brings up the chat that waits", async () => {
    useLayout.setState({ ...DEFAULT_LAYOUT, viewport: 0, keep: null });
    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = createRoot(el);
    await act(async () => root.render(<WaitingStrip />));
    const strip = () => el.querySelector<HTMLButtonElement>('[data-testid="waiting-strip"]');
    expect(strip()).toBeNull();

    await act(async () => useChat.setState({ pending: { other: ["a1"] } }));
    expect(strip()!.textContent).toBe("Waiting for you: the agent asks for permissionShow");

    await act(async () => strip()!.click());
    expect(useLayout.getState().chat.visible).toBe(true);
    expect(select).toHaveBeenCalledWith("other");
    // On screen now: the card speaks for itself.
    expect(strip()).toBeNull();
    await act(async () => root.unmount());
  });
});
