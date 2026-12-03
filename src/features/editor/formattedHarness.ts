/**
 * Test harness: mounts the real FormattedEditor component (Crepe, comment/review/find plugins, the
 * fidelity sync) in jsdom and records what it reports to the document store. Used by the regression
 * corpus tests; not imported by the app.
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { EditorView } from "@milkdown/kit/prose/view";
import { FormattedEditor } from "./FormattedEditor";
import { getEditor } from "./formatCommands";
import { currentOrigin } from "../review/origin";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom has no layout; ProseMirror's cursor plugins ask for rects.
const rect = () => ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) });
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => rect() as DOMRect;
}
const g = globalThis as unknown as Record<string, unknown>;
class NoopObserver {
  observe(_el?: Element) {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}
// Everything counts as visible: Milkdown mounts code blocks (and with them formulas) lazily, once they scroll into view.
class VisibleObserver extends NoopObserver {
  constructor(private cb: (entries: unknown[], o: unknown) => void) {
    super();
  }
  observe(el: Element) {
    queueMicrotask(() => this.cb([{ isIntersecting: true, target: el, intersectionRatio: 1 }], this));
  }
}
if (!g["IntersectionObserver"]) g["IntersectionObserver"] = VisibleObserver;
if (!g["ResizeObserver"]) g["ResizeObserver"] = NoopObserver;
// Milkdown's upload plugin checks `instanceof ClipboardEvent` / `DragEvent`, which jsdom does not have.
if (!g["ClipboardEvent"]) {
  g["ClipboardEvent"] = class ClipboardEvent extends Event {
    clipboardData: unknown;
    constructor(type: string, init: EventInit & { clipboardData?: unknown } = {}) {
      super(type, init);
      this.clipboardData = init.clipboardData ?? null;
    }
  };
}
if (!g["DragEvent"]) g["DragEvent"] = class DragEvent extends Event {};
if (!document.elementFromPoint) document.elementFromPoint = () => null;

export interface Harness {
  view: EditorView;
  /** Everything the editor reported to `onChange`, in order. */
  reported: string[];
  /** The review origin each report was made under (`currentOrigin()` at the time). */
  origins: string[];
  /** Report pending edits now (what every save does first). */
  flush: () => void;
  /** The text the document would hold after the last report (the opening text if nothing was reported). */
  text: () => string;
  /** Replace the document through the editor handle (an agent edit). */
  applyText: (md: string) => void;
  unmount: () => Promise<void>;
}

let counter = 0;

export async function openFormatted(initial: string, opts: { settle?: number; docId?: string } = {}): Promise<Harness> {
  const docId = opts.docId ?? `h${++counter}`;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const reported: string[] = [];
  const root = createRoot(host);
  const origins: string[] = [];
  const onChange = (t: string) => {
    reported.push(t);
    origins.push(currentOrigin());
  };
  await act(async () => {
    root.render(createElement(FormattedEditor, { docId, value: initial, visible: true, onChange }));
  });
  const deadline = Date.now() + 5000;
  while (!getEditor(docId, "formatted") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  const handle = getEditor(docId, "formatted");
  if (!handle?.pmView) throw new Error("formatted editor did not come up");
  await new Promise((r) => setTimeout(r, opts.settle ?? 350));
  return {
    view: handle.pmView(),
    reported,
    origins,
    flush: () => handle.flush(),
    text: () => (reported.length ? reported[reported.length - 1]! : initial),
    applyText: (md) => handle.applyText(md),
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

/** Position right after `needle` inside the first text node that contains it. */
export function posAfter(view: EditorView, needle: string): number {
  let at = -1;
  view.state.doc.descendants((node, pos) => {
    if (at >= 0) return false;
    if (node.isText && node.text) {
      const i = node.text.indexOf(needle);
      if (i >= 0) at = pos + i + needle.length;
    }
    return true;
  });
  if (at < 0) throw new Error(`needle not found: ${needle}`);
  return at;
}

/** Type `text` right after `needle`. */
export function typeAfter(view: EditorView, needle: string, text: string): void {
  view.dispatch(view.state.tr.insertText(text, posAfter(view, needle)));
}
