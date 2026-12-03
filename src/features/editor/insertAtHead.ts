/**
 * "Insert at the cursor" for agents: the text goes in at the selection's head and the selection is
 * NOT replaced (an agent that asks to insert must never delete what the user has selected).
 */
import type { EditorState as CmState, TransactionSpec } from "@codemirror/state";
import type { EditorState as PmState, Transaction } from "@milkdown/kit/prose/state";
import { Selection } from "@milkdown/kit/prose/state";

/** CodeMirror: insert `md` at the main selection's head; the cursor ends after it. */
export function cmInsertAtHead(state: CmState, md: string): TransactionSpec {
  const head = state.selection.main.head;
  return { changes: { from: head, insert: md }, selection: { anchor: head + md.length }, userEvent: "input.agent" };
}

/** ProseMirror: a transaction that collapses a non-empty selection to its head, or null if already a cursor. */
export function pmCollapseToHead(state: PmState): Transaction | null {
  const sel = state.selection;
  if (sel.empty) return null;
  return state.tr.setSelection(Selection.near(state.doc.resolve(sel.head)));
}
