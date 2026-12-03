// @vitest-environment jsdom
/**
 * M9 review fixes 4 and 5: reading an old version leaves the live editor out of reach, and only the
 * document on screen answers Escape.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/ipc", () => ({ errorMessage: String, ipc: {}, reviewIpc: { snapshotList: async () => [] }, agentIpc: {}, agentEvents: {}, browserIpc: {} }));
const focus = vi.hoisted(() => vi.fn());
vi.mock("./formatCommands", () => ({ getEditor: () => ({ focus }), flushEditors: () => undefined, registerEditor: () => () => undefined }));
// The editors themselves are not under test: a contenteditable stands for each.
vi.mock("./FormattedEditor", () => ({ FormattedEditor: ({ docId }: { docId: string }) => <div className="ProseMirror" contentEditable suppressContentEditableWarning data-live={docId} /> }));
vi.mock("./SourceEditor", () => ({ SourceEditor: () => null }));
vi.mock("../comments/CommentGutter", () => ({ CommentPopover: () => null, useCommentMode: () => "off" }));
vi.mock("../margin/ItemPopover", () => ({ ItemPopover: () => null }));
vi.mock("../frontmatter/FrontMatterPanel", () => ({ FrontMatterPanel: () => null }));

const { DocEditor } = await import("./DocEditor");
const { useVersions } = await import("../versions/store");
const { useDocuments } = await import("../../stores/documents");
const { tabStops } = await import("../../components/tabOrder");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TEXT = "# A\n\nOne.\n";
const mk = (id: string) => ({ id, kind: "file" as const, path: `/p/${id}.md`, text: TEXT, savedText: TEXT, view: "formatted" as const, status: "ready" as const, saveError: null });
const snapshot = { id: 3, name: "Old", cause: "manual", inserted_at: new Date().toISOString(), size: 3, content: "# A\n" };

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
  useVersions.setState({ viewing: {} });
});
const escape = (target: EventTarget) => act(async () => void target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));

describe("an old version in the document's place", () => {
  it("4. makes the live editor inert: Tab never reaches it", async () => {
    useDocuments.setState({ docs: [mk("a")], activeId: "a" });
    useVersions.setState({ viewing: { a: { snapshot } } });
    const el = await render(<DocEditor doc={mk("a")} active />);
    const live = el.querySelector<HTMLElement>("[data-live='a']")!;
    expect(live.closest("[inert]")).not.toBeNull();
    expect(tabStops(document.body)).not.toContain(live);
    await act(async () => useVersions.setState({ viewing: {} }));
    expect(live.closest("[inert]")).toBeNull();
    expect(tabStops(document.body)).toContain(live);
  });

  it("5. Escape in another document leaves a background tab's version open", async () => {
    useDocuments.setState({ docs: [mk("a"), mk("b")], activeId: "a" });
    useVersions.setState({ viewing: { b: { snapshot } } });
    focus.mockClear();
    await render(
      <>
        <DocEditor doc={mk("a")} active />
        <DocEditor doc={mk("b")} active={false} />
      </>,
    );
    await escape(document.body);
    expect(useVersions.getState().viewing.b).toBeDefined();
    // Its view did not take the keyboard while in the background either.
    expect(document.activeElement?.closest("[data-doc='b']")).toBeNull();
  });

  it("5. the active document's view still leaves with Escape and gives its editor the keyboard back", async () => {
    useDocuments.setState({ docs: [mk("a"), mk("b")], activeId: "a" });
    useVersions.setState({ viewing: { a: { snapshot }, b: { snapshot } } });
    focus.mockClear();
    await render(
      <>
        <DocEditor doc={mk("a")} active />
        <DocEditor doc={mk("b")} active={false} />
      </>,
    );
    await escape(document.activeElement ?? document.body);
    expect(useVersions.getState().viewing.a).toBeUndefined();
    expect(useVersions.getState().viewing.b).toBeDefined();
    await act(() => new Promise<void>((r) => setTimeout(r, 40)));
    expect(focus).toHaveBeenCalledTimes(1);
  });
});
