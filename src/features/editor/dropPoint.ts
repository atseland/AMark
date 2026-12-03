/** Where files dropped from Finder go: the caret moves to the drop point before they are inserted. */
import { Selection, type EditorState } from "@milkdown/kit/prose/state";
import type { EditorView as PmView } from "@milkdown/kit/prose/view";
import type { EditorView as CmView } from "@codemirror/view";

export interface Point {
  x: number;
  y: number;
}

/**
 * Tauri's drop position in page (CSS) pixels. On macOS wry reports the drag location in view
 * points from the web view's top left (although typed as a physical position), and the webview zoom
 * makes one CSS pixel `zoom` points wide.
 */
export function dropClientPoint(position: Point, zoom: number): Point {
  const z = zoom > 0 ? zoom : 1;
  return { x: position.x / z, y: position.y / z };
}

export function inside(r: { left: number; right: number; top: number; bottom: number }, p: Point): boolean {
  return p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom;
}

/**
 * The caret for a drop at document position `pos`. Inside a code (or maths) block the Markdown
 * would become part of the code, so the caret goes after the block.
 */
export function selectionForDrop(state: EditorState, pos: number): Selection {
  const $pos = state.doc.resolve(Math.max(0, Math.min(pos, state.doc.content.size)));
  for (let depth = $pos.depth; depth > 0; depth--) {
    if ($pos.node(depth).type.spec.code) return Selection.near(state.doc.resolve($pos.after(depth)), 1);
  }
  return Selection.near($pos);
}

/** Formatted view. False when the point is not over the page (the caller keeps the old caret). */
export function pmCaretAtPoint(view: PmView, p: Point): boolean {
  const page = view.dom.getBoundingClientRect();
  // The editor's visible area: its scroll box (the page itself can be shorter or scrolled away).
  const box = (view.dom.closest(".overflow-y-auto") ?? view.dom).getBoundingClientRect();
  if (page.width === 0 || !inside(box, p)) return false;
  const style = getComputedStyle(view.dom);
  const left = page.left + (parseFloat(style.paddingLeft) || 0) + 1;
  const right = page.right - (parseFloat(style.paddingRight) || 0) - 1;
  const first = view.dom.firstElementChild?.getBoundingClientRect();
  const last = view.dom.lastElementChild?.getBoundingClientRect();
  let pos: number;
  if (last && p.y > last.bottom) pos = view.state.doc.content.size;
  else if (first && p.y < first.top) pos = 0;
  else {
    // A drop in the margin belongs to the nearest text of that height.
    const found = view.posAtCoords({ left: Math.min(Math.max(p.x, left), Math.max(left, right)), top: p.y });
    if (!found) return false;
    pos = found.pos;
  }
  view.dispatch(view.state.tr.setSelection(selectionForDrop(view.state, pos)));
  view.focus();
  return true;
}

/** Source view. */
export function cmCaretAtPoint(view: CmView, p: Point): boolean {
  const box = view.scrollDOM.getBoundingClientRect();
  if (box.width === 0 || !inside(box, p)) return false;
  const pos = view.posAtCoords({ x: p.x, y: p.y }, false);
  view.dispatch({ selection: { anchor: pos } });
  view.focus();
  return true;
}
