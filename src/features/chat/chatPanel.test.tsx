// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionRow } from "./types";

const agentIpc = { items: vi.fn(() => Promise.resolve([])), permissions: vi.fn(() => Promise.resolve([])), permissionRevoke: vi.fn(() => Promise.resolve(true)), cliStatus: vi.fn() };
vi.mock("../../lib/ipc", () => ({ agentIpc, agentEvents: {}, browserIpc: {}, errorMessage: String }));
vi.mock("../editor/formatCommands", () => ({ getEditor: () => undefined }));

const { useChat } = await import("./store");
const { SessionList } = await import("./SessionList");
const { Permissions } = await import("./Permissions");
const { CliBanner } = await import("./CliBanner");

const row = (id: string, title: string): SessionRow => ({ id, claudeSessionId: null, title, cwd: "/proj", model: null, totalCostUsd: 0, lastUsage: null, createdAt: "2026-12-01T10:00:00Z", updatedAt: "2026-12-01T10:00:00Z" });

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  document.body.innerHTML = "";
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  useChat.setState({ sessions: [row("a", "First"), row("b", "Second")], activeId: "a", statuses: { b: "running" }, pending: { b: ["x"] }, permissions: { a: [{ id: "p1", label: "read pages of https://x.test, live and captured", until: "chat" }] }, cli: null });
});
afterEach(() => act(() => root.unmount()));

const all = (id: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
const escape = (el: Element) => act(() => void el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));

describe("the chat list", () => {
  const anchor = createRef<HTMLButtonElement>();
  const show = (onClose: () => void) =>
    act(() =>
      root.render(
        <>
          <button ref={anchor}>title</button>
          <p>elsewhere</p>
          <SessionList anchor={anchor} onClose={onClose} />
        </>,
      ),
    );

  it("closes on Escape and gives the focus back", () => {
    const close = vi.fn();
    show(close);
    expect(document.activeElement?.textContent).toContain("First");
    escape(document.activeElement!);
    expect(close).toHaveBeenCalled();
    expect(document.activeElement).toBe(anchor.current);
  });

  it("closes on a click elsewhere, not on one inside", () => {
    const close = vi.fn();
    show(close);
    act(() => void all("chat-session-row")[0]!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expect(close).not.toHaveBeenCalled();
    act(() => void host.querySelector("p")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expect(close).toHaveBeenCalled();
  });

  it("marks a chat that waits apart from one that works", () => {
    show(vi.fn());
    expect(all("chat-session-waiting").map((e) => e.textContent)).toEqual(["Waiting for you"]);
    expect(all("chat-session-working")).toHaveLength(0);
  });
});

describe("permissions in the header", () => {
  it("lists them, withdraws one and closes on Escape", () => {
    act(() => root.render(<Permissions />));
    act(() => all("chat-permissions")[0]!.click());
    expect(all("chat-permission")[0]!.textContent).toContain("May read pages of https://x.test");
    act(() => all("chat-permission-revoke")[0]!.click());
    expect(agentIpc.permissionRevoke).toHaveBeenCalledWith("a", "p1");
    escape(all("chat-permission-list")[0]!);
    expect(all("chat-permission-list")).toHaveLength(0);
    expect(document.activeElement).toBe(all("chat-permissions")[0]);
  });
});

describe("the sign-in card", () => {
  it("shows the command, and says when a new check found the same", async () => {
    agentIpc.cliStatus.mockResolvedValue({ found: true, loggedIn: false, path: "/x", version: "1", email: null, hint: "run `claude auth login`" });
    useChat.setState({ cli: { found: true, loggedIn: false, path: "/x", version: "1", email: null, hint: null }, rechecked: false });
    act(() => root.render(<CliBanner />));
    expect(host.querySelector("code")!.textContent).toBe("claude auth login");
    expect(all("chat-cli-result")[0]!.textContent).toBe("");
    await act(async () => all("chat-cli-check")[0]!.click());
    expect(all("chat-cli-result")[0]!.textContent).toBe("Still not signed in.");
  });
});
