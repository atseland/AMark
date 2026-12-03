// @vitest-environment jsdom
/**
 * M9 fixes from phase 6, 4: while agent edits arrive, the highlights and tags of the other changes
 * stay on screen. An agent edit reached the Formatted view as a replacement of the whole document,
 * which mapped every review decoration away until the next rebuild (about 0.3 s later).
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/ipc", () => ({ ipc: {}, reviewIpc: {}, errorMessage: String }));

import { useDocuments } from "../../stores/documents";
import { openFormatted, type Harness } from "../editor/formattedHarness";
import { computeChanges } from "./changes";
import { lanesInit } from "./lanes";
import { useReview } from "./store";
import { addCommentRaw } from "../comments/markers";
import { TextSelection } from "@milkdown/kit/prose/state";
import { undo } from "@milkdown/kit/prose/history";

const BASE = "# Plan\n\nThe quick brown fox jumps over the lazy dog.\n\nA second paragraph stays.\n\nThe last one.\n";
const CUR = BASE.replace("quick brown", "slow red");

let h: Harness | null = null;
afterEach(async () => {
  await h?.unmount();
  h = null;
});

describe("an agent edit in the Formatted view", () => {
  it("keeps the highlights of changes it does not touch", async () => {
    const docId = "flicker";
    const { changes } = computeChanges({ baseline: BASE, current: CUR, originOf: () => "agent" });
    useDocuments.setState({ docs: [{ id: docId, kind: "file", path: "/x/f.md", text: CUR, savedText: CUR, view: "formatted", status: "ready", saveError: null }], activeId: docId });
    useReview.setState({
      byDoc: { [docId]: { docId, path: "/x/f.md", baseline: BASE, origin: { kind: "file", ref: null, label: null }, lanes: lanesInit(CUR.length), changes, focusedId: null, conflict: null, missing: false, audit: null, auditProblem: null, rev: 1, loaded: true } },
    });
    h = await openFormatted(CUR, { docId });
    const marked = () => [...h!.view.dom.querySelectorAll(".am-ins")].map((e) => e.textContent).join("|");
    expect(marked()).toContain("slow red");
    const before = h.view.state.doc;

    // The agent edits the last paragraph; nothing has been recomputed yet.
    h.applyText(CUR.replace("The last one.", "The last one, edited."));
    expect(h.view.state.doc.textContent).toContain("edited");
    expect(marked()).toContain("slow red");
    // Only the edited block was replaced: the first paragraph is the same node.
    expect(h.view.state.doc.child(1)).toBe(before.child(1));
  });
});

describe("M9 fixes from phase 6, round 2, D12: an edit of two blocks apart", () => {
  it("replaces only those two: the block between keeps its node, caret, highlight and comment, and one Undo takes both back", async () => {
    const docId = "d12";
    const BASE2 = "# Plan\n\nFirst para.\n\nThe middle quick brown fox.\n\nLast para.\n";
    const CUR2 = addCommentRaw(BASE2.replace("quick brown", "slow red"), BASE2.indexOf("middle"), BASE2.indexOf("middle") + 6, { author: "A", time: "t", body: "c" }).text;
    const { changes } = computeChanges({ baseline: BASE2, current: CUR2, originOf: () => "agent" });
    useDocuments.setState({ docs: [{ id: docId, kind: "file", path: "/x/g.md", text: CUR2, savedText: CUR2, view: "formatted", status: "ready", saveError: null }], activeId: docId });
    useReview.setState({
      byDoc: { [docId]: { docId, path: "/x/g.md", baseline: BASE2, origin: { kind: "file", ref: null, label: null }, lanes: lanesInit(CUR2.length), changes, focusedId: null, conflict: null, missing: false, audit: null, auditProblem: null, rev: 1, loaded: true } },
    });
    h = await openFormatted(CUR2, { docId });
    const view = h.view;
    const marked = () => [...view.dom.querySelectorAll(".am-ins")].map((e) => e.textContent).join("|");
    expect(marked()).toContain("slow red");
    const before = view.state.doc;
    const middle = before.child(2);
    let caret = -1;
    before.descendants((n, pos) => {
      if (n.isText && caret < 0 && n.text!.includes("fox")) caret = pos + n.text!.indexOf("fox");
    });
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, caret)));
    h.applyText(CUR2.replace("First para.", "First paragraph, edited.").replace("Last para.", "Last paragraph, edited."));
    const after = view.state.doc;
    expect(after.textContent).toContain("First paragraph, edited.");
    expect(after.textContent).toContain("Last paragraph, edited.");
    expect(after.child(2)).toBe(middle);
    expect(view.state.selection.from).toBe(view.state.selection.to);
    expect(after.textBetween(view.state.selection.from, view.state.selection.from + 3)).toBe("fox");
    expect(marked()).toContain("slow red");
    expect(view.dom.querySelectorAll(".am-anchor").length).toBe(1);
    expect(undo(view.state, view.dispatch)).toBe(true);
    expect(view.state.doc.textContent).toContain("First para.");
    expect(view.state.doc.textContent).toContain("Last para.");
  });
});

describe("M9 fixes from phase 6, round 3, 11: large edits far apart", () => {
  it("1,003 paragraphs, all but the middle one rewritten: the middle keeps its node and the caret", async () => {
    const docId = "d11";
    const N = 1003;
    const paras = Array.from({ length: N }, (_, i) => `Paragraph number ${i} of the long text.`);
    const TEXT = paras.join("\n\n") + "\n";
    useDocuments.setState({ docs: [{ id: docId, kind: "file", path: "/x/h.md", text: TEXT, savedText: TEXT, view: "formatted", status: "ready", saveError: null }], activeId: docId });
    useReview.setState({
      byDoc: {
        [docId]: {
          docId,
          path: "/x/h.md",
          baseline: TEXT,
          origin: { kind: "file", ref: null, label: null },
          lanes: lanesInit(TEXT.length),
          changes: [],
          focusedId: null,
          conflict: null,
          missing: false,
          audit: null,
          auditProblem: null,
          rev: 1,
          loaded: true,
        },
      },
    });
    h = await openFormatted(TEXT, { docId });
    const view = h.view;
    const mid = (N - 1) / 2;
    const before = view.state.doc;
    const middle = before.child(mid);
    let caret = -1;
    before.descendants((n, pos) => {
      if (n.isText && caret < 0 && n.text === paras[mid]) caret = pos + 10;
    });
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, caret)));
    h.applyText(paras.map((p, i) => (i === mid ? p : `${p} Edited.`)).join("\n\n") + "\n");
    const after = view.state.doc;
    expect(after.child(0).textContent).toContain("Edited.");
    expect(after.child(N - 1).textContent).toContain("Edited.");
    expect(after.child(mid)).toBe(middle);
    let now = -1;
    after.descendants((n, pos) => {
      if (n.isText && now < 0 && n.text === paras[mid]) now = pos + 10;
    });
    // The caret moved with its paragraph (the ones above grew), and is still in the same place in it.
    expect(view.state.selection.from).toBe(now);
  }, 30000);
});
