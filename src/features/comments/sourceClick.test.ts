// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";

vi.mock("../../lib/ipc", () => ({ ipc: { prefsSet: async () => undefined }, errorMessage: String }));

const { EditorState } = await import("@codemirror/state");
const { EditorView } = await import("@codemirror/view");
const { commentsSourceExtension } = await import("./sourceExtension");
const { useComments } = await import("./store");

const TEXT = 'Hello <!--amark: {"author":"Ann","time":"t"}@@Check-->world<!--amark-end--> again.\n';

function mount() {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  return new EditorView({ state: EditorState.create({ doc: TEXT, extensions: [commentsSourceExtension("d1")] }), parent });
}

describe("Source view: a click on a chip or on commented text opens the thread", () => {
  it("the chip and the anchor carry the id the click handler looks for", () => {
    useComments.setState({ collapsed: true, focused: {}, popover: {} } as never);
    const view = mount();
    const chip = view.dom.querySelector<HTMLElement>(".cm-am-chip:not(.cm-am-chip-end)")!;
    const anchor = view.dom.querySelector<HTMLElement>(".cm-am-anchor")!;
    expect(chip).toBeTruthy();
    expect(anchor).toBeTruthy();
    const id = chip.getAttribute("data-am-c");
    expect(id).toBeTruthy();
    expect(anchor.getAttribute("data-am-c")).toBe(id);
    chip.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(useComments.getState().popover.d1).toBe(id);
    useComments.setState({ popover: {} } as never);
    anchor.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(useComments.getState().popover.d1).toBe(id);
    view.destroy();
  });
});
