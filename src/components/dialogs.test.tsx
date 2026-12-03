// @vitest-environment jsdom
/** Every dialog uses the shared frame: it takes the focus, keeps Tab inside, closes on Escape and gives the focus back. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null), convertFileSrc: (p: string) => p }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));

import { ExportDialog } from "../features/export/ExportDialog";
import { useExport } from "../features/export/store";
import { askPasteFrontMatter } from "../features/frontmatter/paste";
import { PasteFrontMatterDialog } from "../features/frontmatter/PasteFrontMatterDialog";
import { ImageDialog } from "../features/images/ImageDialog";
import { useImageDialog } from "../features/images/store";
import { useDocuments, type Doc } from "../stores/documents";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s)!;
const press = (k: string, extra: KeyboardEventInit = {}) => act(async () => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...extra })));
const doc: Doc = { id: "d", kind: "file", path: "/w/retrieval.md", text: '<!--amark: {"author":"A","time":""}@@why-->x<!--amark-end-->', savedText: "", view: "formatted", status: "ready", saveError: null };

beforeEach(async () => {
  document.body.innerHTML = "<button id=opener>opener</button><div id=app></div>";
  useDocuments.setState({ docs: [doc], activeId: "d" });
  root = createRoot($("#app"));
  await act(async () =>
    root.render(
      <>
        <ExportDialog />
        <ImageDialog />
        <PasteFrontMatterDialog />
      </>,
    ),
  );
  $("#opener").focus();
});
afterEach(async () => {
  await act(async () => {
    useExport.getState().hide();
    useImageDialog.getState().hide();
    root.unmount();
  });
});

const cases: Array<[string, () => void, string]> = [
  ["Export", () => useExport.getState().show(), "export-dialog"],
  ["Insert image", () => useImageDialog.getState().show("d"), "image-dialog"],
  ["Paste front matter", () => void askPasteFrontMatter("---\na: 1\n---\nx"), "paste-front-matter-dialog"],
];

describe.each(cases)("%s", (_name, open, id) => {
  it("is a modal over a dimmed window, traps Tab, closes on Escape and returns the focus", async () => {
    await act(async () => open());
    const dialog = $(`[data-testid="${id}"]`);
    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.parentElement!.className).toContain("bg-overlay");
    expect(dialog.contains(document.activeElement)).toBe(true);
    for (let i = 0; i < 12; i++) {
      await press("Tab");
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
    await press("Escape");
    expect(document.querySelector(`[data-testid="${id}"]`)).toBeNull();
    expect(document.activeElement).toBe($("#opener"));
  });
});

describe("Export", () => {
  it("counts the comments and moves between the formats with the arrow keys", async () => {
    await act(async () => useExport.getState().show());
    expect($('[data-testid="export-dialog"]').textContent).toContain("retrieval.md");
    expect($('[data-testid="export-dialog"]').textContent).toContain("Comments (1)");
    await act(async () => $('[data-format="docx"]').focus());
    await press("ArrowRight");
    expect(useExport.getState().format).toBe("pdf");
    expect(document.activeElement).toBe($('[data-format="pdf"]'));
  });
});
