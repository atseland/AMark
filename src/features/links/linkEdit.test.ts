// @vitest-environment jsdom
import { EditorSelection, EditorState } from "@codemirror/state";
import { Editor, defaultValueCtx, editorViewCtx, serializerCtx } from "@milkdown/kit/core";
import { commonmark } from "@milkdown/kit/preset/commonmark";
import { gfm } from "@milkdown/kit/preset/gfm";
import { TextSelection } from "@milkdown/kit/prose/state";
import { describe, expect, it } from "vitest";
import { formattedLinkAt, formattedLinkTr } from "./formattedLink";
import { sourceLinkAt, sourceLinkSpec } from "./sourceLink";

const source = (doc: string, from: number, to = from) => EditorState.create({ doc, selection: EditorSelection.range(from, to) });
const write = (state: EditorState, value: { text: string; href: string }) => state.update(sourceLinkSpec(state, sourceLinkAt(state)!, value)!).state.doc.toString();

describe("insert link, Source view", () => {
  it("makes a link of the selection", () => {
    const s = source("see the notes here", 8, 13);
    expect(sourceLinkAt(s)).toMatchObject({ text: "notes", href: "", existing: false });
    expect(write(s, { text: "notes", href: "docs/notes.md" })).toBe("see the [notes](docs/notes.md) here");
  });
  it("takes a selected address as the address", () => {
    expect(sourceLinkAt(source("https://example.org/a", 0, 21))).toMatchObject({ href: "https://example.org/a" });
  });
  it("edits the link the caret is in, keeping its title, and removes it", () => {
    const s = source('a [b](http://x.test/1 "T") c', 4);
    expect(sourceLinkAt(s)).toMatchObject({ text: "b", href: "http://x.test/1", existing: true });
    expect(write(s, { text: "B", href: "http://x.test/2" })).toBe('a [B](http://x.test/2 "T") c');
    expect(write(s, { text: "b", href: "" })).toBe("a b c");
  });
  it("does not take an image, or a caret beside a link, for a link", () => {
    expect(sourceLinkAt(source("![b](x.png)", 3))?.existing).toBe(false);
    expect(sourceLinkAt(source("[b](x) c", 6))?.existing).toBe(false);
  });
  it("writes addresses and words that Markdown would cut as they are meant", () => {
    expect(write(source("", 0), { text: "", href: "a file.md" })).toBe("[a file.md](<a file.md>)");
    expect(write(source("", 0), { text: "a] b", href: "x" })).toBe("[a\\] b](x)");
    expect(write(source("", 0), { text: "[1]", href: "https://e.org/a_(b)" })).toBe("[[1]](https://e.org/a_(b))");
  });
  it("refuses a selection across paragraphs, and text that changed meanwhile", () => {
    expect(sourceLinkAt(source("a\n\nb", 0, 4))).toBeNull();
    const target = sourceLinkAt(source("hello world", 0, 5))!;
    expect(sourceLinkSpec(source("HELLO world", 0), target, { text: "x", href: "y" })).toBeNull();
  });
});

async function formatted(markdown: string) {
  const editor = Editor.make()
    .config((ctx) => ctx.set(defaultValueCtx, markdown))
    .use(commonmark)
    .use(gfm);
  await editor.create();
  const view = editor.action((ctx) => ctx.get(editorViewCtx));
  const find = (word: string) => {
    let at = -1;
    view.state.doc.descendants((node, pos) => {
      const i = node.isText ? node.text!.indexOf(word) : -1;
      if (at < 0 && i >= 0) at = pos + i;
    });
    return at;
  };
  return {
    view,
    select: (word: string, length = word.length, offset = 0) => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, find(word) + offset, find(word) + offset + length))),
    markdown: () => editor.action((ctx) => ctx.get(serializerCtx)(view.state.doc)).trim(),
    destroy: () => editor.destroy(),
  };
}

describe("insert link, Formatted view", () => {
  it("links the selection and keeps its formatting", async () => {
    const e = await formatted("see **the notes** here");
    e.select("the notes");
    const target = formattedLinkAt(e.view.state)!;
    e.view.dispatch(formattedLinkTr(e.view.state, target, { text: target.text, href: "notes.md" })!);
    expect(e.markdown()).toMatch(/^see (\*\*\[the notes\]\(notes\.md\)\*\*|\[\*\*the notes\*\*\]\(notes\.md\)) here$/);
    await e.destroy();
  });
  it("finds the whole link around the caret, and changes or removes it", async () => {
    const e = await formatted("a [long label](http://x.test/) b");
    e.select("long label", 0, 3);
    const target = formattedLinkAt(e.view.state)!;
    expect(target).toMatchObject({ text: "long label", href: "http://x.test/", existing: true });
    e.view.dispatch(formattedLinkTr(e.view.state, target, { text: "short", href: "http://y.test/" })!);
    expect(e.markdown()).toBe("a [short](http://y.test/) b");
    e.select("short", 0, 2);
    e.view.dispatch(formattedLinkTr(e.view.state, formattedLinkAt(e.view.state)!, { text: "short", href: "" })!);
    expect(e.markdown()).toBe("a short b");
    await e.destroy();
  });
  it("inserts a new link at an empty caret, and refuses script addresses", async () => {
    const e = await formatted("start end");
    e.select("end", 0);
    const target = formattedLinkAt(e.view.state)!;
    expect(() => formattedLinkTr(e.view.state, target, { text: "x", href: "javascript:alert(1)" })).toThrow(/cannot be linked/);
    e.view.dispatch(formattedLinkTr(e.view.state, target, { text: "mid", href: "m.md" })!);
    expect(e.markdown()).toBe("start [mid](m.md)end");
    await e.destroy();
  });
  it("is not offered in a code block or across paragraphs", async () => {
    const e = await formatted("```\ncode here\n```\n\none\n\ntwo");
    e.select("code");
    expect(formattedLinkAt(e.view.state)).toBeNull();
    e.view.dispatch(e.view.state.tr.setSelection(TextSelection.create(e.view.state.doc, e.view.state.doc.content.size - 8, e.view.state.doc.content.size - 1)));
    expect(formattedLinkAt(e.view.state)).toBeNull();
    await e.destroy();
  });
});
