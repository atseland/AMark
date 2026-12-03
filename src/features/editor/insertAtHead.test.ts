import { describe, expect, it } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { Schema } from "@milkdown/kit/prose/model";
import { EditorState as PmState, TextSelection } from "@milkdown/kit/prose/state";
import { cmInsertAtHead, pmCollapseToHead } from "./insertAtHead";

describe("insert at cursor with a selection (CodeMirror)", () => {
  const apply = (doc: string, sel: EditorSelection, md: string) => {
    const state = EditorState.create({ doc, selection: sel });
    return state.update(cmInsertAtHead(state, md)).state;
  };

  it("keeps the selected text and inserts after the head of a forward selection", () => {
    const s = apply("hello world", EditorSelection.single(0, 5), "X");
    expect(s.doc.toString()).toBe("helloX world");
    expect(s.selection.main.head).toBe(6);
  });

  it("inserts before a backward selection (head at the start)", () => {
    const s = apply("hello world", EditorSelection.single(5, 0), "X");
    expect(s.doc.toString()).toBe("Xhello world");
  });

  it("is a plain insertion with no selection", () => {
    const s = apply("ab", EditorSelection.single(1), "--");
    expect(s.doc.toString()).toBe("a--b");
  });
});

describe("insert at cursor with a selection (ProseMirror)", () => {
  const schema = new Schema({
    nodes: { doc: { content: "paragraph+" }, paragraph: { content: "text*", toDOM: () => ["p", 0] }, text: {} },
  });
  const make = (anchor: number, head: number) => {
    const doc = schema.node("doc", null, [schema.node("paragraph", null, [schema.text("hello world")])]);
    return PmState.create({ doc, selection: TextSelection.create(doc, anchor, head) });
  };

  it("collapses a selection to its head without touching the text", () => {
    const state = make(1, 6);
    const tr = pmCollapseToHead(state)!;
    expect(tr).not.toBeNull();
    const next = state.apply(tr);
    expect(next.selection.empty).toBe(true);
    expect(next.selection.head).toBe(6);
    expect(next.doc.textContent).toBe("hello world");
  });

  it("does nothing for a cursor", () => {
    expect(pmCollapseToHead(make(3, 3))).toBeNull();
  });
});
