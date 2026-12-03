/**
 * Tab, moved by the app everywhere outside the editors (M9 accessibility). WebKit's own Tab order
 * skips buttons unless macOS is set to "Keyboard navigation", so without this most controls
 * (review bar, cards, pane, popovers) could not be reached with Tab. Modal dialogs keep their own
 * loop (`Dialog`); a popover (`role="dialog"` or `data-tab-scope`) keeps Tab inside itself; menus and the editors
 * (where Tab indents) handle Tab themselves.
 */
import { tabbables } from "./Dialog";

/** Leave Tab alone here: the editors, menus and lists that use Tab, and modal dialogs (their own loop). */
const OWN_TAB = '.ProseMirror, .cm-editor, [role="menu"], [role="listbox"], [aria-modal="true"], [data-own-tab]';

function shown(el: HTMLElement): boolean {
  // `checkVisibility` is WebKit's (and not jsdom's): elements of a closed panel, a `display: none`
  // parent or a zero-size box are not stops.
  const check = (el as HTMLElement & { checkVisibility?: (o?: object) => boolean }).checkVisibility;
  return check ? check.call(el, { visibilityProperty: true }) : true;
}

/** The stops of `root` in document order, as Tab visits them. */
export function tabStops(root: HTMLElement): HTMLElement[] {
  const editable = Array.from(root.querySelectorAll<HTMLElement>('[contenteditable="true"]')).filter((e) => !e.parentElement?.closest('[contenteditable="true"]'));
  const all = [...tabbables(root), ...editable.filter((e) => e.tabIndex < 0 || !e.hasAttribute("tabindex"))];
  const unique = [...new Set(all)].filter((e) => shown(e) && !e.closest("[inert]"));
  return unique.sort((a, b) => (a === b ? 0 : a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
}

/** Where Tab (or Shift-Tab) goes from `from`; null when the browser should do it. */
export function nextStop(from: Element | null, back: boolean, doc: Document = document): HTMLElement | null {
  if (from?.closest(OWN_TAB)) return null;
  // A popover (a non-modal dialog, or marked) keeps Tab inside until it closes (Escape).
  const scope = from?.closest<HTMLElement>('[data-tab-scope], [role="dialog"]') ?? doc.body;
  const list = tabStops(scope);
  if (!list.length) return null;
  const at = from instanceof HTMLElement ? list.indexOf(from) : -1;
  if (at < 0) {
    // From something that is not a stop (the page body, a removed element): the first or last stop
    // after it in document order.
    if (!from || from === doc.body) return back ? list[list.length - 1]! : list[0]!;
    const after = list.findIndex((e) => from.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING);
    if (back) return after <= 0 ? list[list.length - 1]! : list[after - 1]!;
    return after < 0 ? list[0]! : list[after]!;
  }
  return list[(at + (back ? -1 : 1) + list.length) % list.length]!;
}

export function installTabOrder(): () => void {
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Tab" || e.metaKey || e.ctrlKey || e.altKey || e.isComposing || e.defaultPrevented) return;
    const from = document.activeElement;
    const to = nextStop(from, e.shiftKey);
    if (!to) return;
    e.preventDefault();
    to.focus();
  };
  window.addEventListener("keydown", onKey, true);
  return () => window.removeEventListener("keydown", onKey, true);
}
