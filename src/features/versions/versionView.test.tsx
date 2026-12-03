// @vitest-environment jsdom
/** An old version in the document's place (M9): read only, marked, focused, Esc leaves; the margin pauses. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/ipc", () => ({ errorMessage: String, ipc: {}, reviewIpc: { snapshotList: async () => [] }, agentIpc: {}, agentEvents: {}, browserIpc: {} }));
const focus = vi.hoisted(() => vi.fn());
vi.mock("../editor/formatCommands", () => ({ getEditor: () => ({ focus }), flushEditors: () => undefined, registerEditor: () => () => undefined }));

const { VersionPane } = await import("./VersionPane");
const { VersionBar } = await import("./VersionBar");
const { VersionPaused } = await import("./VersionPaused");
const { useVersions } = await import("./store");
const { useDocuments } = await import("../../stores/documents");
const { markedMarkdown, DEL_OPEN, DEL_CLOSE, INS_OPEN, INS_CLOSE } = await import("./marked");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const OLD = "# Spec\n\n- Agents should try to keep context small.\n\nWhen two specs disagree, the newer one wins.\n";
const NOW = "# Spec\n\n- Agents MUST keep specs under 40k tokens.\n\nWhen two specs disagree, the more specific path wins.\n";
const doc = { id: "d", kind: "file" as const, path: "/p/a.md", text: NOW, savedText: NOW, view: "formatted" as const, status: "ready" as const, saveError: null };
const snapshot = { id: 3, name: "Before agent run", cause: "manual", inserted_at: new Date().toISOString(), size: OLD.length, content: OLD };

let unmount: (() => Promise<void>) | null = null;
async function render(el: React.ReactElement) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(el));
  await act(() => new Promise<void>((r) => setTimeout(r, 20)));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  return host;
}
afterEach(async () => {
  await unmount?.();
  unmount = null;
  document.body.innerHTML = "";
});
const press = (target: Element | Window, key: string) => act(async () => void target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));

describe("the differences", () => {
  it("wrap what only the old and only the current text has, outside the signs that make blocks", () => {
    const m = markedMarkdown(OLD, NOW);
    expect(m.differences).toBe(2);
    expect(m.text).toContain(`- Agents ${DEL_OPEN}should try to keep context small${DEL_CLOSE} ${INS_OPEN}MUST keep specs under 40k tokens${INS_CLOSE}.`);
    const added = markedMarkdown("# A\n", "# A\n\n## B\n\n- one\n");
    expect(added.text).toContain(`## ${INS_OPEN}B${INS_CLOSE}`);
    expect(added.text).toContain(`- ${INS_OPEN}one${INS_CLOSE}`);
  });
});

describe("the old version view", () => {
  it("stands in the document's place with the differences marked, and takes the keyboard", async () => {
    useVersions.setState({ viewing: { d: { snapshot } } });
    const el = await render(<VersionPane doc={doc} />);
    const view = el.querySelector<HTMLElement>('[data-testid="version-view"]')!;
    expect(document.activeElement).toBe(view);
    expect(view.getAttribute("aria-label")).toContain("read only");
    expect([...view.querySelectorAll("del.am-del")].map((x) => x.textContent).join(" ")).toContain("should try to keep context small");
    expect([...view.querySelectorAll("ins.am-ins")].map((x) => x.textContent).join(" ")).toContain("MUST keep specs under 40k tokens");
    expect(view.textContent).not.toMatch(/[-]/);
    expect(view.querySelector("input, textarea, [contenteditable='true']")).toBeNull();
  });

  it("is left with Escape, which gives the keyboard back to the document; not from a field", async () => {
    useDocuments.setState({ docs: [doc], activeId: "d" });
    useVersions.setState({ viewing: { d: { snapshot } } });
    await render(<VersionPane doc={doc} />);
    const field = document.body.appendChild(document.createElement("input"));
    await press(field, "Escape");
    expect(useVersions.getState().viewing.d).toBeDefined();
    // A request card's Escape is "Deny": it reaches the card.
    const card = document.body.appendChild(document.createElement("div"));
    card.setAttribute("role", "alertdialog");
    const denied = vi.fn();
    card.addEventListener("keydown", denied);
    await press(card, "Escape");
    expect(denied).toHaveBeenCalled();
    expect(useVersions.getState().viewing.d).toBeDefined();
    await press(document.activeElement === field ? document.body : document.activeElement!, "Escape");
    expect(useVersions.getState().viewing.d).toBeUndefined();
    await act(() => new Promise<void>((r) => setTimeout(r, 40)));
    expect(focus).toHaveBeenCalled();
  });

  it("has a bar with its name and ways out, and the margin says why it pauses", async () => {
    useVersions.setState({ viewing: { d: { snapshot } } });
    const el = await render(
      <>
        <VersionBar doc={doc} />
        <VersionPaused doc={doc} />
      </>,
    );
    expect(el.querySelector('[data-testid="version-bar"]')!.textContent).toMatch(/Viewing “Before agent run”.*read only.*Restore this.*Compare with this in review.*Back to document Esc/);
    expect(el.querySelector('[data-testid="version-paused"]')!.textContent).toContain("2 differences");
    expect(el.querySelector('[data-testid="version-paused"]')!.textContent).toContain("The margin is paused");
  });
});
