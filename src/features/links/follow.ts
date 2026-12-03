/** Following a link of a document: to a heading, or to another Markdown file (and its heading). */
import { ask } from "@tauri-apps/plugin-dialog";
import { errorMessage, ipc } from "../../lib/ipc";
import { basename, dirname, isInside } from "../../lib/paths";
import { canonical, docTitle, useDocuments } from "../../stores/documents";
import { useFolder } from "../../stores/folder";
import { useUi } from "../../stores/ui";
import { getEditor } from "../editor/formatCommands";
import { extractHeadings } from "../outline/headings";
import { findSlug, resolveLink } from "./links";

const WAIT_STEP_MS = 50;
const WAIT_STEPS = 120; // a Formatted editor of a large file takes a while to be created

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const find = (id: string) => useDocuments.getState().docs.find((d) => d.id === id);

/** Puts the heading `fragment` names at the top of the document's visible view. */
export async function revealHeading(docId: string, fragment: string): Promise<boolean> {
  for (let i = 0; i < WAIT_STEPS; i++) {
    const d = find(docId);
    if (!d) return false;
    const handle = d.status === "ready" ? getEditor(d.id, d.view) : undefined;
    if (handle?.outline) {
      if (fragment === "") {
        handle.revealLine(1);
        return true;
      }
      const headings = extractHeadings(d.text);
      const index = findSlug(headings, fragment);
      if (index < 0) {
        useUi.getState().notify(`No heading “#${fragment}” in ${docTitle(d)}.`, "error");
        return false;
      }
      // A view that has only just been shown or created needs a layout before it can scroll.
      if (i > 0) await sleep(WAIT_STEP_MS);
      handle.focus();
      handle.outline.reveal(index, headings[index]!.line);
      return true;
    }
    await sleep(WAIT_STEP_MS);
  }
  return false;
}

/**
 * Does following a link to `target` leave what the user has opened? A document says where its
 * links go, and the text of a link need not match its address: `[notes](../../../.ssh/config.md)`.
 * Inside: the open folder, the folder of the document the link is in, and files already open.
 * Paths are canonical (a link through a symlink counts by where it ends up).
 */
export function leavesWorkspace(target: string, from: string, folder: string | null, open: readonly string[]): boolean {
  if (open.includes(target)) return false;
  if (folder && isInside(folder, target)) return false;
  return !isInside(dirname(from), target);
}

/** Asks before a link opens a file outside the workspace. Replaceable in tests. */
let confirmOutside = (path: string, fromTitle: string): Promise<boolean> =>
  ask(`A link in ${fromTitle} points to a file outside the folder you have open:\n\n${path}\n\nOpen it in AMark?`, { title: "Open linked file?", kind: "warning", okLabel: "Open", cancelLabel: "Cancel" });
export function setConfirmOutside(fn: typeof confirmOutside): void {
  confirmOutside = fn;
}

export async function followLink(docId: string, href: string): Promise<void> {
  const from = find(docId);
  if (!from) return;
  const target = resolveLink(href, from.path, useFolder.getState().folder);
  if (target.kind === "other") return;
  if (target.kind === "unsaved") {
    useUi.getState().notify("Save the document first (Cmd-S) to follow links to other files.", "error");
    return;
  }
  if (target.kind === "anchor") {
    await revealHeading(docId, target.slug);
    return;
  }
  try {
    if ((await ipc.pathKind(target.path)) !== "file") {
      useUi.getState().notify(`The linked file ${basename(target.path)} does not exist.`, "error");
      return;
    }
  } catch (e) {
    useUi.getState().notify(`Could not follow the link: ${errorMessage(e)}`, "error");
    return;
  }
  // The document chose this path: outside what the user opened, the user decides (and sees the real path).
  try {
    const [dest, origin] = await Promise.all([canonical(target.path), canonical(from.path!)]);
    const folder = useFolder.getState().folder;
    const open = useDocuments.getState().docs.flatMap((d) => (d.path ? [d.path] : []));
    if (leavesWorkspace(dest, origin, folder, open) && !(await confirmOutside(dest, docTitle(from)))) return;
  } catch (e) {
    useUi.getState().notify(`Could not follow the link: ${errorMessage(e)}`, "error");
    return;
  }
  const known = new Set(useDocuments.getState().docs.map((d) => d.id));
  const id = await useDocuments.getState().openFile(target.path);
  if (!id) return;
  if (!known.has(id)) {
    // A newly opened tab goes next to the one the link was in.
    const { docs, move } = useDocuments.getState();
    const source = docs.findIndex((d) => d.id === docId);
    if (source >= 0) move(docs.findIndex((d) => d.id === id), source + 1);
  }
  if (target.slug !== null) await revealHeading(id, target.slug);
}
