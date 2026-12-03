import type { FindAdapter } from "../find/types";
import type { OutlineNav } from "../outline/types";
import type { LinkTarget, LinkValue } from "../links/linkEdit";
import type { EditorView as PmView } from "@milkdown/kit/prose/view";

/** Editor-agnostic formatting commands (toolbar buttons and shortcuts). */
export type FormatCommand =
  | { type: "bold" }
  | { type: "italic" }
  | { type: "code" }
  | { type: "strike" }
  | { type: "heading"; level: 0 | 1 | 2 | 3 | 4 | 5 | 6 }
  | { type: "bullet" }
  | { type: "ordered" }
  | { type: "quote" }
  | { type: "codeblock" };

/** What each view registers so the toolbar and command bus can drive the active editor. */
export interface EditorHandle {
  exec: (cmd: FormatCommand) => void;
  /**
   * Synchronously publish the editor's current content to the documents store. The Formatted view
   * reports edits debounced; every operation that reads or replaces the document text (save, merge,
   * snapshot, restore, reject, agent edit, close, quit) calls this first so it never sees stale text.
   */
  flush: () => void;
  focus: () => void;
  undo: () => void;
  redo: () => void;
  /** Replace the whole document text through the editor (one undoable step). Used by agent edits. */
  applyText: (markdown: string) => void;
  /**
   * Like {@link applyText} for a change given as its pieces: `edits` (offsets into `before`, the
   * document's current text) turn it into `after`. The Source view touches only those pieces, so the
   * caret, the selection and undo stay put; views without this replace the text (`applyText`).
   */
  applyEdits?: (before: string, edits: Array<{ from: number; to: number; insert: string }>, after: string) => void;
  /** Current selection. Source view also reports Markdown offsets and 1-based line numbers. */
  getSelection: () => EditorSelection;
  /** Insert Markdown at the cursor (the selection's head); an existing selection is kept, never replaced. */
  insertAtCursor: (markdown: string) => void;
  /** Move the cursor to a 1-based line (Source) or to the block containing `needle` (Formatted) and scroll to it. */
  revealLine: (line: number, needle?: string) => void;
  /** The link at the selection, or the selection to make one of; null where a link cannot go. */
  linkAtSelection?: () => LinkTarget | null;
  /** Writes a link over what `linkAtSelection` read (one undo step). False when that text changed meanwhile. */
  setLink?: (target: LinkTarget, value: LinkValue) => boolean;
  /** Move the caret to a point of the page (CSS pixels), as for a file dropped there. False when the point is not on the text. */
  placeCaretAt?: (x: number, y: number) => boolean;
  /** Source view: select the next, or all, occurrences of the selection (⌘D, ⇧⌘L; also the Edit menu). */
  occurrences?: (which: "next" | "all") => void;
  /** Find / replace (M3b). */
  find?: FindAdapter;
  /** Outline navigation and scroll tracking (M3b). */
  outline?: OutlineNav;
  /** Formatted view only: the ProseMirror view (tests, focus / typewriter mode, image and paste handling). */
  pmView?: () => PmView;
  /** Where the end of the selection is in the document's Markdown (after `flush`); null: it cannot be told. */
  cursorOffset?: () => number | null;
}

export interface EditorSelection {
  text: string;
  /** Source view only. */
  from?: number;
  to?: number;
  fromLine?: number;
  toLine?: number;
  cursorLine?: number;
}

const registry = new Map<string, Partial<Record<"formatted" | "source", EditorHandle>>>();

export function registerEditor(docId: string, view: "formatted" | "source", handle: EditorHandle): () => void {
  const entry = registry.get(docId) ?? {};
  entry[view] = handle;
  registry.set(docId, entry);
  return () => {
    const e = registry.get(docId);
    if (e && e[view] === handle) delete e[view];
  };
}

export function getEditor(docId: string, view: "formatted" | "source"): EditorHandle | undefined {
  return registry.get(docId)?.[view];
}

/** Publish pending edits of every mounted view of `docId` to the store (see {@link EditorHandle.flush}). */
export function flushEditors(docId: string): void {
  const e = registry.get(docId);
  if (!e) return;
  for (const h of [e.formatted, e.source]) {
    try {
      h?.flush();
    } catch (err) {
      console.error("editor flush failed", err);
    }
  }
}
