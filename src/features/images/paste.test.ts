// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { save } = vi.hoisted(() => ({ save: vi.fn() }));
vi.mock("../../lib/ipc", async (orig) => ({ ...(await orig<typeof import("../../lib/ipc")>()), imageIpc: { save, import: vi.fn(), fetchRemote: vi.fn(), scopeSet: vi.fn(async () => undefined), pickFile: vi.fn() } }));

vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string, scheme = "asset") => `${scheme}://localhost${p}`, invoke: vi.fn() }));

import { useDocuments } from "../../stores/documents";
import { useUi } from "../../stores/ui";
import { openFormatted, type Harness } from "../editor/formattedHarness";

function pasteEvent(files: File[], text = "") {
  const clipboardData = { files, items: [], types: files.length ? ["Files"] : [], getData: (t: string) => (t === "text/plain" ? text : "") };
  return new (globalThis as unknown as { ClipboardEvent: new (t: string, i: object) => Event }).ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData });
}

const doc = (path: string | null) =>
  useDocuments.setState({ docs: [{ id: "img1", kind: "file", path, text: "# T\n\nbody\n", savedText: "# T\n\nbody\n", view: "formatted", status: "ready", saveError: null }], activeId: "img1" });

let h: Harness | null = null;
beforeEach(() => {
  save.mockReset();
  useUi.setState({ notices: [] });
});
afterEach(async () => {
  await h?.unmount();
  h = null;
});

describe("pasting an image into the Formatted view", () => {
  it("saves it beside the document and inserts a relative link", async () => {
    doc("/w/Doc.md");
    save.mockResolvedValue({ link: "Doc.assets/image-1.png", path: "/w/Doc.assets/image-1.png", copied: true });
    h = await openFormatted("# T\n\nbody\n", { docId: "img1", settle: 100 });
    const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "image.png", { type: "image/png" });
    h.view.dom.dispatchEvent(pasteEvent([png]));
    await vi.waitFor(() => expect(save).toHaveBeenCalled());
    expect(save.mock.calls[0]![0]).toBe("/w/Doc.md");
    expect(save.mock.calls[0]![2]).toBeUndefined(); // generic clipboard name: the folder picks a timestamped one
    await vi.waitFor(() => {
      h!.flush();
      expect(h!.text()).toContain("![](Doc.assets/image-1.png)");
    });
    expect(h.text()).toContain("# T");
    expect(h.text()).toContain("body");
  });

  it("keeps a meaningful file name", async () => {
    doc("/w/Doc.md");
    save.mockResolvedValue({ link: "Doc.assets/diagram.png", path: "/w/Doc.assets/diagram.png", copied: true });
    h = await openFormatted("# T\n\nbody\n", { docId: "img1", settle: 100 });
    h.view.dom.dispatchEvent(pasteEvent([new File([new Uint8Array([1])], "diagram.png", { type: "image/png" })]));
    await vi.waitFor(() => expect(save).toHaveBeenCalledWith("/w/Doc.md", expect.any(Uint8Array), "diagram.png"));
  });

  it("asks for a saved document when there is no path", async () => {
    doc(null);
    h = await openFormatted("# T\n\nbody\n", { docId: "img1", settle: 100 });
    h.view.dom.dispatchEvent(pasteEvent([new File([new Uint8Array([1])], "image.png", { type: "image/png" })]));
    await vi.waitFor(() => expect(useUi.getState().notices.length).toBe(1));
    expect(useUi.getState().notices[0]!.message).toMatch(/Save the document first/);
    expect(save).not.toHaveBeenCalled();
  });

  it("leaves a text paste alone even when an image rides along", async () => {
    doc("/w/Doc.md");
    h = await openFormatted("# T\n\nbody\n", { docId: "img1", settle: 100 });
    const e = pasteEvent([new File([new Uint8Array([1])], "image.png", { type: "image/png" })], "some copied text");
    h.view.dom.dispatchEvent(e);
    await new Promise((r) => setTimeout(r, 50));
    expect(save).not.toHaveBeenCalled();
  });
});
