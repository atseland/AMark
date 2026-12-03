/**
 * The Formatted view's selection menu (board A25), on Crepe's bar over selected text: B, I, S, code,
 * Link, then Comment, Cite and Ask agent, each written as a word or a letter.
 */
import type { Crepe } from "@milkdown/crepe";
import { formatKey, mainKey, matches } from "../../app/keymap";
import { askAboutSelection } from "../chat/askSelection";
import { beginComment } from "../comments/actions";
import { beginCite } from "../sources/cite";

const word = (text: string, look = "") => `<span class="am-tb${look ? ` ${look}` : ""}">${text}</span>`;

type Toolbar = NonNullable<NonNullable<NonNullable<ConstructorParameters<typeof Crepe>[0]>["featureConfigs"]>["toolbar"]>;
type Builder = Parameters<NonNullable<Toolbar["buildToolbar"]>>[0];

export function addSelectionActions(builder: Builder, docId: string): void {
  const actions = builder.getGroup("function");
  // The menu holds what the board lists; maths is written as $…$ or from the "/" menu.
  actions.group.items = actions.group.items.filter((i) => i.key !== "latex");
  actions
    .addItem("comment", { icon: word("Comment"), label: "Comment", shortcut: formatKey(mainKey("comment_new")), active: () => false, onRun: () => beginComment(docId) })
    // After the press has run its course: a dialog opened inside it would take its release.
    .addItem("cite", { icon: word("Cite"), label: "Cite", active: () => false, onRun: () => void setTimeout(() => beginCite(docId), 0) })
    .addItem("ask", { icon: word("Ask agent"), label: "Ask agent", active: () => false, onRun: () => void setTimeout(askAboutSelection, 0) });
}

export function selectionToolbarConfig(docId: string): Toolbar {
  return {
    boldIcon: word("B", "am-tb-bold"),
    italicIcon: word("I", "am-tb-italic"),
    strikethroughIcon: word("S", "am-tb-strike"),
    codeIcon: word("&lt;&gt;", "am-tb-code"),
    linkIcon: word("Link"),
    buildToolbar: (builder) => addSelectionActions(builder, docId),
  };
}

// ---- keyboard: the menu is reached with ⌥F10 (or the Format menu), arrows move in it ----

const ITEM = ".toolbar-item";

function shownMenu(root: ParentNode | null | undefined): HTMLElement | null {
  return root?.querySelector<HTMLElement>('.milkdown-toolbar[data-show="true"]') ?? null;
}

/** Crepe's bar is a row of buttons: named as a toolbar, one tab stop. */
function asToolbar(bar: HTMLElement): HTMLButtonElement[] {
  bar.setAttribute("role", "toolbar");
  bar.setAttribute("aria-label", "Selection");
  const items = Array.from(bar.querySelectorAll<HTMLButtonElement>(ITEM));
  items.forEach((b, i) => (b.tabIndex = i === 0 ? 0 : -1));
  return items;
}

/**
 * Gives the keyboard to the selection menu of a document's Formatted view (the active document by
 * default). False when no menu is shown, that is, when no text is selected there.
 */
export function openSelectionMenu(docId?: string): boolean {
  const id = docId ?? document.querySelector<HTMLElement>(".doc-root[data-doc]")?.dataset.doc;
  if (!id) return false;
  const bar = shownMenu(document.querySelector(`[data-doc="${CSS.escape(id)}"]`));
  if (!bar) return false;
  const first = asToolbar(bar)[0];
  if (!first) return false;
  first.focus();
  return true;
}

/** Crepe runs an item on `pointerdown` only; the keyboard presses it the same way. */
function press(button: HTMLElement): void {
  const init = { bubbles: true, cancelable: true };
  button.dispatchEvent(typeof PointerEvent === "function" ? new PointerEvent("pointerdown", init) : new Event("pointerdown", init));
}

/**
 * Keys of the selection menu, on the Formatted view's root: ⌥F10 in the text opens it; in it the
 * arrows, Home and End move, Enter and Space press, Escape goes back to the text.
 */
export function installSelectionMenuKeys(root: HTMLElement, backToText: () => void): () => void {
  const onKey = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest(".ProseMirror") && matches(e, "selection_menu")) {
      if (openSelectionMenu(root.closest<HTMLElement>("[data-doc]")?.dataset.doc)) {
        e.preventDefault();
        e.stopPropagation();
      }
      return;
    }
    const item = target?.closest<HTMLElement>(ITEM);
    const bar = item?.closest<HTMLElement>(".milkdown-toolbar");
    if (!item || !bar || e.metaKey || e.ctrlKey || e.altKey) return;
    const items = asToolbar(bar);
    const at = items.indexOf(item as HTMLButtonElement);
    const n = items.length;
    const to =
      e.key === "ArrowRight" || e.key === "ArrowDown" ? (at + 1) % n : e.key === "ArrowLeft" || e.key === "ArrowUp" ? (at - 1 + n) % n : e.key === "Home" ? 0 : e.key === "End" ? n - 1 : null;
    if (to !== null) {
      e.preventDefault();
      items.forEach((b, i) => (b.tabIndex = i === to ? 0 : -1));
      items[to]!.focus();
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      press(item);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      backToText();
    }
  };
  root.addEventListener("keydown", onKey);
  return () => root.removeEventListener("keydown", onKey);
}
