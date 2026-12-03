// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { Editor, defaultValueCtx, editorViewCtx } from "@milkdown/kit/core";
import { commonmark } from "@milkdown/kit/preset/commonmark";

const placed: Array<[number, number]> = [];
const inserted: string[] = [];
vi.mock("../../lib/ipc", () => ({
  errorMessage: (e: unknown) => String(e),
  imageIpc: { import: async (_doc: string, source: string) => ({ link: `a.assets/${source.split("/").pop()}`, path: source, copied: true }) },
  ipc: {},
}));

const { dropClientPoint, inside, selectionForDrop } = await import("./dropPoint");
const { importDroppedPaths } = await import("../images/insert");
const { registerEditor } = await import("./formatCommands");
const { useDocuments } = await import("../../stores/documents");

describe("drop points", () => {
  it("converts view points to page pixels with the zoom", () => {
    expect(dropClientPoint({ x: 300, y: 150 }, 1)).toEqual({ x: 300, y: 150 });
    expect(dropClientPoint({ x: 300, y: 150 }, 1.5)).toEqual({ x: 200, y: 100 });
    expect(dropClientPoint({ x: 3, y: 4 }, 0)).toEqual({ x: 3, y: 4 });
    expect(inside({ left: 0, right: 10, top: 0, bottom: 10 }, { x: 5, y: 11 })).toBe(false);
  });

  it("never puts the caret inside a code block", async () => {
    const editor = Editor.make()
      .config((ctx) => ctx.set(defaultValueCtx, "one\n\n```\ncode\n```\n\ntwo\n"))
      .use(commonmark);
    await editor.create();
    const view = editor.action((ctx) => ctx.get(editorViewCtx));
    let code = -1;
    view.state.doc.descendants((n, pos) => {
      if (n.type.name === "code_block") code = pos;
    });
    const sel = selectionForDrop(view.state, code + 3);
    expect(sel.$head.parent.textContent).toBe("two");
    expect(selectionForDrop(view.state, 2).head).toBe(2);
    expect(selectionForDrop(view.state, 10_000).$head.parent.textContent).toBe("two");
    await editor.destroy();
  });

  it("moves the caret to the point before inserting the dropped images; other files are handed back", async () => {
    useDocuments.setState({ docs: [{ id: "d", kind: "file", path: "/w/a.md", text: "", savedText: "", view: "source", status: "ready", saveError: null }], activeId: "d" });
    const order: string[] = [];
    registerEditor("d", "source", {
      placeCaretAt: (x: number, y: number) => {
        placed.push([x, y]);
        order.push("place");
        return true;
      },
      insertAtCursor: (md: string) => {
        inserted.push(md);
        order.push("insert");
      },
    } as never);
    const rest = await importDroppedPaths("d", ["/p/one.png", "/p/notes.md", "/p/two.jpg"], { x: 40, y: 50 });
    expect(rest).toEqual(["/p/notes.md"]);
    expect(placed).toEqual([[40, 50]]);
    expect(order).toEqual(["place", "insert"]);
    expect(inserted).toEqual(["![](a.assets/one.png)\n\n![](a.assets/two.jpg)"]);
  });
});
