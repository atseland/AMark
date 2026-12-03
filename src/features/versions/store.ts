import { create } from "zustand";
import { errorMessage, reviewIpc, type Snapshot, type SnapshotMeta } from "../../lib/ipc";
import { useDocuments } from "../../stores/documents";
import { useUi } from "../../stores/ui";
import { applyThroughEditor } from "../review/apply";
import type { Lane } from "../review/lanes";
import { flushEditors } from "../editor/formatCommands";
import { getReview } from "../review/store";
import { setBaseline } from "../review/service";

interface Viewing {
  snapshot: Snapshot;
  /** Set when the text is a git commit's version of the file (the snapshot is synthetic, id -1). */
  git?: { hash: string; short: string; lossy?: boolean };
}

interface VersionsState {
  /** Version list per file path. */
  byPath: Record<string, SnapshotMeta[]>;
  /** Version currently shown read-only in place of the editor, per document id. */
  viewing: Record<string, Viewing>;
}

export const useVersions = create<VersionsState>(() => ({ byPath: {}, viewing: {} }));

/** Said when a command that writes into the document is used while an old version is read. */
export const READING_VERSION = "You are reading an old version, which is read only. Go back to the document (Esc) first.";

/**
 * Whether an old version stands in this document's place. Commands that change the document are
 * refused meanwhile: the live text is behind the view, out of sight.
 */
export function viewingVersion(docId: string | null | undefined): boolean {
  return !!docId && !!useVersions.getState().viewing[docId];
}

export async function loadVersions(path: string): Promise<SnapshotMeta[]> {
  const list = await reviewIpc.snapshotList(path);
  useVersions.setState((s) => ({ byPath: { ...s.byPath, [path]: list } }));
  return list;
}

function docOf(docId: string) {
  const d = useDocuments.getState().docs.find((x) => x.id === docId);
  if (!d) throw new Error("Document is not open.");
  return d;
}

/** Mod-S: write the file and keep a (optionally named) version of it. */
export async function saveVersion(docId: string, name?: string): Promise<SnapshotMeta> {
  let d = docOf(docId);
  if (d.kind !== "file" || !d.path) throw new Error("Save the draft as a file first; versions belong to files.");
  flushEditors(docId);
  await useDocuments.getState().flush(docId);
  d = docOf(docId);
  const meta = await reviewIpc.snapshotCreate(d.path!, d.text, "manual", name?.trim() || null);
  if (!meta) throw new Error("Could not create the version.");
  await loadVersions(d.path!);
  return meta;
}

/** Called by the Mod-S command: failures are shown, not thrown. */
export async function saveVersionActive(): Promise<void> {
  const { activeId } = useDocuments.getState();
  const d = activeId ? useDocuments.getState().docs.find((x) => x.id === activeId) : undefined;
  if (!d || d.kind !== "file") return;
  try {
    await saveVersion(d.id);
    useUi.getState().notify("Version saved");
  } catch (e) {
    useUi.getState().notify(errorMessage(e), "error");
  }
}

export async function renameVersion(path: string, id: number, name: string): Promise<void> {
  await reviewIpc.snapshotRename(id, name.trim() || null);
  await loadVersions(path);
}

export async function deleteVersion(path: string, id: number): Promise<void> {
  await reviewIpc.snapshotDelete(id);
  await loadVersions(path);
}

export async function showVersion(docId: string, id: number): Promise<Snapshot> {
  const snapshot = await reviewIpc.snapshotGet(id);
  useVersions.setState((s) => ({ viewing: { ...s.viewing, [docId]: { snapshot } } }));
  return snapshot;
}

export function closeVersionView(docId: string): void {
  useVersions.setState((s) => {
    const { [docId]: gone, ...rest } = s.viewing;
    void gone;
    return { viewing: rest };
  });
}

/**
 * Replace the document with `text` after keeping the current text as a version. The editors are
 * flushed first (their pending typing is part of "current"), and the text is re-verified after the
 * checkpoint was written: if it moved meanwhile, the newer text is checkpointed too, so what is
 * replaced is always exactly what was saved.
 */
async function checkpointThenApply(docId: string, text: string, lane: Lane, beforeApply?: () => void): Promise<string> {
  for (let attempt = 0; attempt < 4; attempt++) {
    flushEditors(docId);
    const d = docOf(docId);
    if (!d.path) throw new Error("Only saved files have versions.");
    const checkpointed = d.text;
    await reviewIpc.snapshotCreate(d.path, checkpointed, "before restore");
    flushEditors(docId);
    if (docOf(docId).text === checkpointed) {
      beforeApply?.(); // e.g. a cancelled agent request must not apply late
      applyThroughEditor(docId, text, lane);
      return d.path;
    }
  }
  throw new Error("The document keeps changing; try the restore again.");
}

/**
 * Restore a version: the current text is kept as a version first, and the change is one undo step.
 * `lane` writes it (round 7, Fable A): an agent's restore is that agent call's edit; the user's is
 * Writer not known (`unknown`): a version is no proof of who wrote the text it holds, so a restore
 * never makes text yours.
 */
export async function restoreVersion(docId: string, id: number, beforeApply?: () => void, lane: Lane = "unknown"): Promise<void> {
  const snap = await reviewIpc.snapshotGet(id);
  const path = await checkpointThenApply(docId, snap.content, lane, beforeApply);
  closeVersionView(docId);
  await loadVersions(path);
}

/** Restore text shown in a read-only pane (a git commit's version): same safety copy and undo step as `restoreVersion`. */
export async function restoreText(docId: string, text: string): Promise<void> {
  const path = await checkpointThenApply(docId, text, "unknown");
  closeVersionView(docId);
  await loadVersions(path);
}

export function setBaselineFromVersion(docId: string, snap: Pick<Snapshot, "id" | "name" | "content">): void {
  if (!getReview(docId)) throw new Error("This document is not tracked for review.");
  setBaseline(docId, snap.content, { kind: "version", ref: String(snap.id), label: snap.name ?? `Version ${snap.id}` });
}

export function versionLabel(m: SnapshotMeta): string {
  if (m.name) return m.name;
  switch (m.cause) {
    case "manual":
      return "Saved version";
    case "first opened":
      return "First opened";
    case "outside write":
      return "Before an outside change";
    case "before restore":
      return "Before restore";
    case "outside-write (conflict)":
      return "Text from disk (conflict, kept)";
    case "outside write (on disk)":
      return "On disk, before a merge";
    default:
      // The other side of a conflict (the stored cause names both sides in git's words).
      if (m.cause.startsWith("outside-write (conflict):")) return "Your text, before using the version on disk";
      return m.cause.charAt(0).toUpperCase() + m.cause.slice(1);
  }
}
