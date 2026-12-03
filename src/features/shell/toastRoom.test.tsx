// @vitest-environment jsdom
/**
 * M9 fixes from phase 6, 7: with the pane open, the Undo toast covered the document's last lines
 * until it was dismissed: the toasts stood over the bottom of the page. They now stand in a row of
 * their own under the page and above the agent line, which takes room only while one is shown.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null), convertFileSrc: (p: string) => p }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));

const { Toasts } = await import("./Toasts");
const { useDocuments } = await import("../../stores/documents");
const { offerUndo, dismissUndo } = await import("../review/undo");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("toasts", () => {
  it("stand in the column's flow, never over the page", async () => {
    const doc = { id: "t", kind: "file" as const, path: "/p/t.md", text: "x", savedText: "x", view: "formatted" as const, status: "ready" as const, saveError: null };
    useDocuments.setState({ docs: [doc], activeId: "t" });
    const column = document.body.appendChild(document.createElement("div"));
    const root = createRoot(column);
    await act(async () => root.render(<Toasts />));
    const stack = column.querySelector<HTMLElement>('[data-testid="toasts"]')!;
    expect(stack.className).not.toMatch(/(^|\s)(absolute|fixed)(\s|$)/);
    expect(stack.className).toMatch(/(^|\s)shrink-0(\s|$)/);
    // Nothing shown: the row takes no room.
    expect(stack.dataset.shown).toBeUndefined();

    await act(async () => offerUndo("t", "Accepted A1", () => undefined));
    expect(stack.querySelector('[data-testid="undo-bar"]')).not.toBeNull();
    expect(stack.dataset.shown).toBe("");

    await act(async () => dismissUndo("t"));
    expect(stack.dataset.shown).toBeUndefined();
    await act(async () => root.unmount());
    column.remove();
  });

  it("stand after the page and before the agent line in the shell", async () => {
    const src = (await import("node:fs")).readFileSync(`${process.cwd()}/src/features/shell/Shell.tsx`, "utf8");
    const page = src.indexOf("<EditorWorkspace />");
    const toasts = src.indexOf("<Toasts />");
    const line = src.indexOf("<AgentLine />");
    expect(page).toBeGreaterThan(0);
    expect(toasts).toBeGreaterThan(page);
    expect(line).toBeGreaterThan(toasts);
    // Not inside the page's own box (the `relative` wrapper the toasts were laid over).
    expect(src.slice(page, toasts)).toContain("</div>");
  });
});
