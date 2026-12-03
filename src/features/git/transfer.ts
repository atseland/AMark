/**
 * The app's side of `amark cp` / `amark mv` (the command line tool moves the files and their
 * history itself, see `src-tauri/src/history`). Before: save the two files and their review state.
 * After: open tabs follow a move, and a replaced file is reloaded. Neither writes a file other than
 * the ordinary save of the user's own text.
 */
import { ipc } from "../../lib/ipc";
import { basename, isInside, remapPath } from "../../lib/paths";
import { clearOverwriteAuthorization, useDocuments, type Doc } from "../../stores/documents";
import { useFolder } from "../../stores/folder";
import { useUi } from "../../stores/ui";
import { refreshProposals, refreshStatus } from "../proposals/store";
import { refreshAudit } from "../review/auditService";
import { moveAgentReasons } from "../review/reasons";
import { flushReview } from "../review/service";
import { getReview, patchReview } from "../review/store";
import { loadVersions } from "../versions/store";
import { scheduleRefresh } from "./store";

const docsAt = (path: string): Doc[] => useDocuments.getState().docs.filter((d) => d.kind === "file" && d.path === path);
const byId = (id: string) => useDocuments.getState().docs.find((d) => d.id === id);

export async function prepareTransfer(from: string, to: string): Promise<void> {
  for (const d of [...docsAt(from), ...docsAt(to)]) {
    if (d.status !== "ready") throw new Error(`${basename(d.path!)} is still loading in AMark; try again.`);
    const saved = await useDocuments.getState().flush(d.id);
    const cur = byId(d.id);
    if (!saved || (cur && cur.text !== cur.savedText)) {
      throw new Error(`${basename(d.path!)} has text in AMark that could not be saved${cur?.saveError ? ` (${cur.saveError})` : ""}. Resolve that in AMark, then run the command again.`);
    }
    await flushReview(d.id);
  }
}

/** The file at `path` was replaced by another one (with its history): load it afresh in the same place. */
async function reload(d: Doc): Promise<void> {
  const state = useDocuments.getState();
  const index = state.docs.findIndex((x) => x.id === d.id);
  const active = state.activeId;
  // Typing that came in meanwhile is kept as a draft rather than written over the new file.
  await state.pathRemoved(d.path!);
  const id = await useDocuments.getState().openFile(d.path!, { activate: false, view: d.view });
  if (!id) return;
  const at = useDocuments.getState().docs.findIndex((x) => x.id === id);
  useDocuments.getState().move(at, index);
  if (active === d.id) useDocuments.getState().activate(id);
  else if (active && byId(active)) useDocuments.getState().activate(active);
}

export async function followTransfer(operation: "move" | "copy", from: string, to: string): Promise<void> {
  if ((await ipc.pathKind(to)) !== "file") throw new Error(`${to} is not there.`);
  const caseOnly = from.toLowerCase() === to.toLowerCase();
  if (operation === "move" && !caseOnly && (await ipc.pathKind(from)) !== "missing") throw new Error(`${from} is still there; nothing was moved.`);
  const source = operation === "move" ? docsAt(from)[0] : undefined;
  const target = docsAt(to).find((d) => d.id !== source?.id);
  if (source) {
    const wasActive = useDocuments.getState().activeId === target?.id;
    if (target) await useDocuments.getState().pathRemoved(to);
    useDocuments.getState().pathRenamed(from, to);
    clearOverwriteAuthorization(source.id);
    // An autosave that ran between the move and now found the old file gone; it goes to the new one.
    useDocuments.setState((s) => ({ docs: s.docs.map((d) => (d.id === source.id ? { ...d, saveError: null } : d)) }));
    if (wasActive) useDocuments.getState().activate(source.id);
    if (getReview(source.id)) patchReview(source.id, { path: to, missing: false });
    await useDocuments.getState().flush(source.id);
    if (getReview(source.id)?.audit) await refreshAudit(source.id, "pointer");
  } else if (target) {
    await reload(target);
  }
  if (operation === "move") moveAgentReasons(from, to);
  void useFolder.getState().refreshTree().catch(() => undefined);
  void useFolder.getState().loadRecents().catch(() => undefined);
  void loadVersions(to).catch(() => undefined);
  void refreshProposals();
  void refreshStatus(to);
  scheduleRefresh(300);
  useUi.getState().notify(`${operation === "move" ? "Moved" : "Copied"} ${basename(from)} to ${basename(to)} (amark ${operation === "move" ? "mv" : "cp"}).`);
}

/** Open documents under `from` (a file or a folder) save their text and review state before a move. */
export async function prepareMove(from: string): Promise<void> {
  for (const d of useDocuments.getState().docs) {
    if (d.kind !== "file" || !d.path || !isInside(from, d.path)) continue;
    if (d.status !== "ready") throw new Error(`${basename(d.path)} is still loading; try again.`);
    const saved = await useDocuments.getState().flush(d.id);
    const cur = byId(d.id);
    if (!saved || (cur && cur.text !== cur.savedText)) throw new Error(`${basename(d.path)} has text that could not be saved${cur?.saveError ? ` (${cur.saveError})` : ""}.`);
    await flushReview(d.id);
  }
}

/**
 * A file or folder moved from `from` to `to` and its history moved with it (AMark's file tree, or a
 * rename outside AMark that the watcher recognised): open tabs, review state, cached reasons and
 * the side panels follow.
 */
export async function followMove(from: string, to: string): Promise<void> {
  const moved = useDocuments.getState().docs.filter((d) => d.kind === "file" && d.path && isInside(from, d.path));
  useDocuments.getState().pathRenamed(from, to);
  for (const d of moved) {
    const now = remapPath(d.path!, from, to);
    clearOverwriteAuthorization(d.id);
    useDocuments.setState((s) => ({ docs: s.docs.map((x) => (x.id === d.id ? { ...x, saveError: null } : x)) }));
    if (getReview(d.id)) patchReview(d.id, { path: now, missing: false });
    moveAgentReasons(d.path!, now);
    void loadVersions(now).catch(() => undefined);
    void refreshStatus(now);
    if (getReview(d.id)?.audit) void refreshAudit(d.id, "pointer").catch(() => undefined);
  }
  void useFolder.getState().refreshTree().catch(() => undefined);
  void useFolder.getState().loadRecents().catch(() => undefined);
  void refreshProposals();
  scheduleRefresh(300);
}
