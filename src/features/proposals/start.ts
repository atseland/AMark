/** Wires proposals and approval state into the app: events, window focus, document changes, folder scans. */
import { useDocuments } from "../../stores/documents";
import { useFolder } from "../../stores/folder";
import { usePolicy } from "../policy/store";
import { onProposalsChanged, proposalsIpc } from "./ipc";
import { acceptProposal, approveOutside, dismissProposal, rejectProposal, revertToApproved } from "./service";
import { refreshOpenStatuses, refreshProposals, refreshScan, refreshStatus, useProposals } from "./store";

export async function startProposals(): Promise<() => void> {
  (window as unknown as { __amarkProposals?: unknown }).__amarkProposals = { useProposals, refreshProposals, refreshScan, refreshOpenStatuses, acceptProposal, rejectProposal, dismissProposal, approveOutside, revertToApproved };
  const refreshAll = () => {
    void proposalsIpc.importQueue().catch(() => undefined).then(() => refreshProposals());
    void refreshOpenStatuses();
    void refreshScan();
  };
  refreshAll();
  const unlisten = await onProposalsChanged(() => {
    void refreshProposals();
    void refreshOpenStatuses();
  });
  // An outside write shows up as a change of the document's saved text (the review merge sets it to the disk text),
  // so the approval state is looked up again whenever that moves, and when a document opens.
  const seen = new Map<string, { path: string; text: string }>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const check = () => {
    const alive = new Set<string>();
    for (const d of useDocuments.getState().docs) {
      if (d.kind !== "file" || !d.path || d.status !== "ready") continue;
      alive.add(d.id);
      // The whole saved text is compared (an edit of equal length or in the middle counts too).
      const prev = seen.get(d.id);
      if (prev && prev.path === d.path && prev.text === d.savedText) continue;
      const first = !prev;
      seen.set(d.id, { path: d.path, text: d.savedText });
      const path = d.path;
      const t = timers.get(d.id);
      if (t) clearTimeout(t);
      timers.set(
        d.id,
        setTimeout(() => {
          timers.delete(d.id);
          void refreshStatus(path);
        }, first ? 0 : 200),
      );
    }
    for (const id of [...seen.keys()]) if (!alive.has(id)) seen.delete(id);
  };
  const unDocs = useDocuments.subscribe(check);
  check();
  // A file that becomes protected (policy file edited, front matter typed, mode menu) gets its approval state at once.
  const unPolicy = usePolicy.subscribe((s, prev) => {
    for (const [path, info] of Object.entries(s.byPath)) {
      if (info.mode !== prev.byPath[path]?.mode && (info.mode === "propose" || info.mode === "comment")) void refreshStatus(path);
    }
  });
  window.addEventListener("focus", refreshAll);
  let lastFolder = useFolder.getState().folder;
  const unFolder = useFolder.subscribe((s) => {
    if (s.folder !== lastFolder) {
      lastFolder = s.folder;
      void refreshScan();
    }
  });
  return () => {
    unlisten();
    unDocs();
    unFolder();
    unPolicy();
    window.removeEventListener("focus", refreshAll);
    for (const t of timers.values()) clearTimeout(t);
  };
}
