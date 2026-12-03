/**
 * ⌥Enter on a link follows it, in both views (the keyboard's way to do what Mod-click does). A
 * heading or document link goes where Mod-click goes; a web address opens in the browser pane.
 */
import { ask } from "@tauri-apps/plugin-dialog";
import { matches } from "../../app/keymap";
import { activeDoc, docTitle, useDocuments } from "../../stores/documents";
import { useLayout } from "../../stores/layout";
import { useUi } from "../../stores/ui";
import { browserIpc, errorMessage, type LinkDestination } from "../../lib/ipc";
import { getEditor } from "../editor/formatCommands";
import { followLink } from "./follow";
import { isFollowable, linkAt } from "./links";

/** What ⌥Enter does with an address: follow it in AMark, open it in the browser pane, or nothing. */
export function followKind(href: string): "follow" | "web" | null {
  const h = href.trim();
  if (!h) return null;
  if (isFollowable(h)) return "follow";
  return /^https?:\/\//i.test(h) ? "web" : null;
}

/** The address of the link at the cursor of a document's shown view, or null. */
export function linkAtCursor(docId: string, view: "formatted" | "source"): string | null {
  const editor = getEditor(docId, view);
  if (!editor) return null;
  if (view === "source") {
    // Any link form of the source (inline, reference, autolink), at the caret.
    editor.flush();
    const text = useDocuments.getState().docs.find((d) => d.id === docId)?.text;
    const at = editor.cursorOffset?.();
    return text === undefined || at == null ? null : linkAt(text, at);
  }
  const target = editor.linkAtSelection?.();
  return target?.existing && target.href ? target.href : null;
}

const SHOWN_URL = 300;
const clip = (url: string) => (url.length > SHOWN_URL ? `${url.slice(0, SHOWN_URL)}… (${url.length} characters)` : url);

/** Asks before a document's link opens a site the browser panel has not shown. Replaceable in tests. */
let confirmWeb = (dest: LinkDestination, fromTitle: string): Promise<boolean> =>
  ask(`A link in ${fromTitle} opens a page at\n\n${dest.host}\n\n${clip(dest.url)}\n\nAMark asks because ${dest.ask}. Open it in the browser panel?`, {
    title: `Open ${dest.host}?`,
    kind: "warning",
    okLabel: "Open",
    cancelLabel: "Cancel",
  });
export function setConfirmWeb(fn: typeof confirmWeb): void {
  confirmWeb = fn;
}

/**
 * A web link of a document, in the browser pane. The link's words are whoever wrote them (an agent,
 * perhaps) and the Formatted view hides the address, so the host is said before the page opens, and
 * a site the panel has not shown, or an address that can carry data, is asked about first. The
 * site never counts as "opened by the user" for the agent's navigation policy (security review M1).
 */
export async function followWebLink(docId: string, href: string): Promise<void> {
  const ui = useUi.getState();
  try {
    const dest = await browserIpc.linkDestination(href.trim());
    const from = useDocuments.getState().docs.find((d) => d.id === docId);
    if (dest.ask !== null) {
      if (!(await confirmWeb(dest, from ? docTitle(from) : "this document"))) return;
    } else ui.notify(`Opening ${dest.host} in the browser panel.`);
    useLayout.getState().setVisible("browser", true);
    await browserIpc.followLink(href.trim(), dest.ask !== null);
  } catch (e) {
    ui.notify(errorMessage(e), "error");
  }
}

/** Follows `href` of document `docId`. False when it is not something ⌥Enter follows. */
export function followHref(docId: string, href: string): boolean {
  const kind = followKind(href);
  if (kind === "follow") void followLink(docId, href);
  else if (kind === "web") void followWebLink(docId, href);
  else return false;
  return true;
}

/**
 * When an editor last let ⌥Enter through (no link at the cursor). WebKit hands a key the page did not
 * take on to the native menu, whose Follow Link item would then say "no link" for every ⌥Enter typed.
 */
let passedAt = -Infinity;
const PASS_WINDOW_MS = 400;
function passed(): false {
  passedAt = performance.now();
  return false;
}

/** The menu's Follow Link: the link at the active document's cursor. */
export function followLinkAtCursor(): boolean {
  const d = activeDoc();
  if (!d) return false;
  if (performance.now() - passedAt < PASS_WINDOW_MS) return false;
  const href = linkAtCursor(d.id, d.view);
  if (href !== null && followHref(d.id, href)) return true;
  useUi.getState().notify(href === null ? "Put the cursor in a link to follow it." : "This link cannot be followed from AMark.");
  return false;
}

/**
 * ⌥Enter in an editor of `docId` (capture phase on its root, before the editor would split the
 * line). Without a link at the cursor the key is left alone, and the menu item says why.
 */
export function installFollowKey(root: HTMLElement, docId: string, view: "formatted" | "source" = "formatted"): () => void {
  const onKey = (e: KeyboardEvent) => {
    if (e.isComposing || !matches(e, "follow_link")) return;
    if (!(e.target as Element | null)?.closest?.(".ProseMirror, .cm-content")) return;
    const href = linkAtCursor(docId, view);
    if (href === null || !followHref(docId, href)) return void passed();
    e.preventDefault();
    e.stopPropagation();
  };
  root.addEventListener("keydown", onKey, true);
  return () => root.removeEventListener("keydown", onKey, true);
}

/** ⌥Enter in the Source view (its keymap): true when there was a link to follow. */
export function followSourceLink(docId: string): boolean {
  const href = linkAtCursor(docId, "source");
  return (href !== null && followHref(docId, href)) || passed();
}
