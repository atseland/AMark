/** Getting images into a document: from the clipboard, from dropped files, from a path or an address. */
import { errorMessage, imageIpc } from "../../lib/ipc";
import { useDocuments } from "../../stores/documents";
import { useUi } from "../../stores/ui";
import { getEditor } from "../editor/formatCommands";
import type { Point } from "../editor/dropPoint";
import { imageMarkdown, isImagePath, isRemoteUrl, usefulName } from "./links";

const NEEDS_FILE = "Save the document first (Cmd-S): pasted images are stored in a folder next to it.";

function docOf(docId: string) {
  return useDocuments.getState().docs.find((d) => d.id === docId);
}

/** Insert Markdown at the caret of whichever view of the document is showing. */
export function insertIntoDocument(docId: string, markdown: string): boolean {
  const doc = docOf(docId);
  if (!doc) return false;
  const handle = getEditor(docId, doc.view) ?? getEditor(docId, doc.view === "formatted" ? "source" : "formatted");
  if (!handle) return false;
  handle.insertAtCursor(markdown);
  return true;
}

/** Image files on a clipboard / drag payload (nothing when the clipboard also carries plain text: that is a text paste). */
export function imageFilesOf(data: DataTransfer | null, opts: { requireNoText?: boolean } = {}): File[] {
  if (!data) return [];
  const files = [...(data.files ?? [])].filter((f) => f.type.startsWith("image/"));
  if (files.length === 0) return [];
  if (opts.requireNoText && data.getData("text/plain").trim() !== "") return [];
  return files;
}

/** Saves image files beside the document: the links to put in it (an unsaved document or a failure is reported to the user and skipped). */
export async function saveImageFiles(docId: string, files: File[]): Promise<Array<{ link: string; alt: string }>> {
  const doc = docOf(docId);
  if (!doc?.path) {
    useUi.getState().notify(NEEDS_FILE, "error");
    return [];
  }
  const out: Array<{ link: string; alt: string }> = [];
  for (const f of files) {
    try {
      const bytes = new Uint8Array(await f.arrayBuffer());
      const name = usefulName(f.name);
      const saved = await imageIpc.save(doc.path, bytes, name);
      out.push({ link: saved.link, alt: name ? name.replace(/\.[^.]+$/, "") : "" });
    } catch (e) {
      useUi.getState().notify(`Could not save the image: ${errorMessage(e)}`, "error");
    }
  }
  return out;
}

/** Same, as Markdown (null: nothing saved). */
export async function importFiles(docId: string, files: File[]): Promise<string | null> {
  const saved = await saveImageFiles(docId, files);
  return saved.length ? saved.map((s) => imageMarkdown(s.link, s.alt)).join("\n\n") : null;
}

/** A path or web address -> Markdown (local files are copied beside the document, web addresses stay links). */
export async function importSource(docId: string, source: string, alt = "", opts: { fetchUrl?: boolean } = {}): Promise<string> {
  const doc = docOf(docId);
  const s = source.trim();
  if (isRemoteUrl(s) && !opts.fetchUrl) return imageMarkdown(s, alt);
  if (!isRemoteUrl(s) && !s.startsWith("/") && !/^file:\/\//i.test(s)) return imageMarkdown(s, alt); // relative: already a link
  if (!doc?.path) throw new Error(NEEDS_FILE);
  const saved = await imageIpc.import(doc.path, s, !!opts.fetchUrl);
  return imageMarkdown(saved.link, alt);
}

/**
 * Dropped file paths (Tauri reports paths, not File objects). Image files are inserted at `at` (the
 * drop point in page pixels; the caret when it is not over the text); returns the paths that were
 * not images.
 */
export async function importDroppedPaths(docId: string, paths: string[], at?: Point): Promise<string[]> {
  const images = paths.filter(isImagePath);
  const rest = paths.filter((p) => !isImagePath(p));
  // Before anything is awaited: the point means the page as it was when the files were let go.
  const doc = docOf(docId);
  if (at && images.length && doc) getEditor(docId, doc.view)?.placeCaretAt?.(at.x, at.y);
  const out: string[] = [];
  for (const p of images) {
    try {
      out.push(await importSource(docId, p));
    } catch (e) {
      useUi.getState().notify(`Could not add ${p.split("/").pop()}: ${errorMessage(e)}`, "error");
    }
  }
  if (out.length) insertIntoDocument(docId, out.join("\n\n"));
  return rest;
}

/** Crepe's image block "Upload" button: saves the file beside the document and returns the link to store as `src`. */
export async function uploadImage(docId: string, file: File): Promise<string> {
  const doc = docOf(docId);
  if (!doc?.path) throw new Error(NEEDS_FILE);
  const saved = await imageIpc.save(doc.path, new Uint8Array(await file.arrayBuffer()), usefulName(file.name));
  return saved.link;
}
