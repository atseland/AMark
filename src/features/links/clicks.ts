/**
 * Mouse handling for links in the two views. A plain click keeps placing the caret; Mod-click
 * follows a heading or document link, and so does a click on the address in the Formatted view's
 * hover tooltip.
 */
import { EditorView } from "@codemirror/view";
import { followLink } from "./follow";
import { isFollowable, linkAt } from "./links";

/** Formatted view: listeners on the editor's root, in the capture phase (before ProseMirror selects the node). */
export function installFormattedLinkClicks(root: HTMLElement, follow: (href: string) => void): () => void {
  const hit = (e: MouseEvent): string | null => {
    const a = (e.target as Element | null)?.closest?.("a[href]");
    if (!a || e.button !== 0) return null;
    const tooltip = a.closest(".milkdown-link-preview");
    if (!tooltip && !(e.metaKey && a.closest(".ProseMirror"))) return null;
    // `getAttribute`: the address as written, not resolved against the app's own page.
    const href = a.getAttribute("href") ?? "";
    return isFollowable(href) ? href : null;
  };
  const down = (e: MouseEvent) => {
    if (hit(e) === null) return;
    e.preventDefault();
    e.stopPropagation();
  };
  const click = (e: MouseEvent) => {
    const href = hit(e);
    if (href === null) return;
    e.preventDefault();
    e.stopPropagation();
    follow(href);
  };
  root.addEventListener("mousedown", down, true);
  root.addEventListener("click", click, true);
  return () => {
    root.removeEventListener("mousedown", down, true);
    root.removeEventListener("click", click, true);
  };
}

/** Source view: Mod-click on a link follows it (elsewhere Mod-click still adds a cursor). */
export function sourceLinkClicks(docId: string) {
  return EditorView.domEventHandlers({
    mousedown(e, view) {
      if (!e.metaKey || e.button !== 0) return false;
      const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
      if (pos === null) return false;
      const href = linkAt(view.state.doc.toString(), pos);
      if (href === null || !isFollowable(href)) return false;
      e.preventDefault();
      void followLink(docId, href);
      return true;
    },
  });
}
