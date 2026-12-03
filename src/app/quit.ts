import { message } from "@tauri-apps/plugin-dialog";
import { errorMessage, ipc } from "../lib/ipc";
import { basename, fileNameFromTitle } from "../lib/paths";
import { docTitle, useDocuments, type Doc } from "../stores/documents";
import { useFolder } from "../stores/folder";
import { useUi } from "../stores/ui";
import { flushWorkspace } from "./persist";

/**
 * What the person last chose to leave behind ("Quit anyway" / saved copies), per document, as the
 * exact text they decided about. A later edit is a new text and is asked about again.
 */
let decision: { at: number; texts: Map<string, string> } = { at: 0, texts: new Map() };
const DECISION_TTL_MS = 15_000;

const KEEP = "Keep editing";
const COPY = "Save a copy…";
const QUIT = "Quit anyway";

/**
 * Writes the unsaved text of every document to a file the person picks. Returns the exact texts
 * that reached disk (id -> text), or null when the person cancelled or a copy failed.
 */
async function saveCopies(docs: Doc[]): Promise<Map<string, string> | null> {
  const saved = new Map<string, string>();
  for (const d of docs) {
    const picked = await ipc.saveFileDialog(fileNameFromTitle(docTitle(d).replace(/\.(md|markdown)$/i, "")), useFolder.getState().folder);
    if (!picked) return null;
    const text = d.text;
    try {
      await ipc.writeFile(picked, text);
    } catch (e) {
      useUi.getState().notify(`Could not save a copy of ${basename(picked)}: ${errorMessage(e)}`, "error");
      return null;
    }
    saved.set(d.id, text);
  }
  return saved;
}

/**
 * Flush every document. Resolves true when it is safe to quit or close the window: everything is
 * saved, or the person chose "Quit anyway" / saved copies for exactly the text that is there now.
 * The check is repeated after every choice (documents are flushed again and compared with what was
 * approved / copied), so text typed while a dialog was open is asked about, never dropped. On
 * failure a dialog says which documents could not be saved; "Keep editing" resolves false.
 */
export async function confirmFlushed(): Promise<boolean> {
  const approved = new Map<string, string>();
  for (;;) {
    const failed = await useDocuments.getState().flushAll();
    if (failed.length === 0) return true;
    // A quit can be asked about twice in a row (Rust asks again when the window is gone): a recent
    // answer about the very same text counts.
    const recent = Date.now() - decision.at < DECISION_TTL_MS ? decision.texts : new Map<string, string>();
    const pending = failed.filter((d) => (approved.get(d.id) ?? recent.get(d.id)) !== d.text);
    if (pending.length === 0) {
      decision = { at: Date.now(), texts: new Map([...recent, ...approved]) };
      return true;
    }
    const names = pending.map((d) => `• ${docTitle(d)}${d.saveError ? ` (${d.saveError})` : ""}`).join("\n");
    const choice = await message(`These documents could not be saved:\n\n${names}\n\nQuitting now would lose their latest text.`, {
      title: "Unsaved changes",
      kind: "warning",
      buttons: { yes: KEEP, no: COPY, cancel: QUIT },
    });
    if (choice === QUIT) {
      for (const d of pending) approved.set(d.id, d.text);
      continue; // flush again and compare before leaving
    }
    if (choice === COPY) {
      const saved = await saveCopies(pending);
      if (saved) for (const [id, text] of saved) approved.set(id, text);
      continue;
    }
    return false;
  }
}

let quitting: Promise<void> | null = null;

/**
 * A quit request (the Quit menu item, the window's close button, or Rust's `amark://quit-requested`:
 * Dock quit, logout): tell Rust the frontend owns the decision (no 3 s force-exit while a dialog is
 * open), flush every document and quit only when that is safe. Anything unexpected keeps the app
 * open: a failed check must never end in silently losing text. A request that arrives while one is
 * being decided joins it (one dialog, one answer for both).
 */
export function requestQuit(): Promise<void> {
  void ipc.quitAck(true).catch(() => undefined);
  quitting ??= decideQuit().finally(() => (quitting = null));
  return quitting;
}

async function decideQuit(): Promise<void> {
  try {
    if (await confirmFlushed()) {
      // The tab order and layout of the last moment (the periodic save is debounced).
      await flushWorkspace().catch(() => undefined);
      await ipc.quitApp();
      return;
    }
  } catch (e) {
    useUi.getState().notify(`Could not check for unsaved text, so AMark stays open: ${errorMessage(e)}`, "error");
  }
  void ipc.quitAck(false).catch(() => undefined);
}
