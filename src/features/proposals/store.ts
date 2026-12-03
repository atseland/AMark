/**
 * Proposals and approval state (M5b): the open proposals of every file (from the Rust store), the
 * approval state of the open `propose` / `comment` documents (for the "Changed outside AMark" banner)
 * and the folder scan of such files. Failures are logged, never thrown into the UI.
 */
import { create } from "zustand";
import { errorMessage } from "../../lib/ipc";
import { useDocuments } from "../../stores/documents";
import { useFolder } from "../../stores/folder";
import { isInside } from "../../lib/paths";
import { proposalsIpc, type ApprovalStatus, type Proposal, type ScanEntry } from "./ipc";

interface ProposalsState {
  /** Pending and conflicting proposals, oldest first. */
  open: Proposal[];
  /** Approval state of open documents whose mode is propose / comment, by canonical path. */
  status: Record<string, ApprovalStatus>;
  /** Files of the open folder that are not in their approved state (scan on folder open / focus). */
  unapproved: Record<string, ScanEntry>;
}

export const useProposals = create<ProposalsState>(() => ({ open: [], status: {}, unapproved: {} }));

export function proposalsFor(path: string | null | undefined): Proposal[] {
  return path ? useProposals.getState().open.filter((p) => p.path === path) : [];
}

/** Open proposals under the open folder, per path. */
export function folderCounts(open: Proposal[], folder: string | null): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of open) {
    if (folder && !isInside(folder, p.path)) continue;
    out[p.path] = (out[p.path] ?? 0) + 1;
  }
  return out;
}

export async function refreshProposals(): Promise<void> {
  try {
    const open = await proposalsIpc.list();
    useProposals.setState({ open });
  } catch (e) {
    console.error("proposals list failed", errorMessage(e));
  }
}

const sameStatus = (a: ApprovalStatus | undefined, b: ApprovalStatus) => a !== undefined && a.state === b.state && a.disk_sha256 === b.disk_sha256 && a.approved_sha256 === b.approved_sha256 && a.mode === b.mode;

/** Looks the approval state of one file up. Only `propose` / `comment` files keep an entry. */
export async function refreshStatus(path: string): Promise<ApprovalStatus | null> {
  try {
    const st = await proposalsIpc.status(path);
    if (st.mode !== "propose" && st.mode !== "comment") {
      if (useProposals.getState().status[path]) {
        useProposals.setState((s) => {
          const { [path]: _gone, ...rest } = s.status;
          void _gone;
          return { status: rest };
        });
      }
      return st;
    }
    if (!sameStatus(useProposals.getState().status[path], st)) useProposals.setState((s) => ({ status: { ...s.status, [path]: st } }));
    return st;
  } catch (e) {
    console.error("approval status failed", errorMessage(e));
    return null;
  }
}

export async function refreshOpenStatuses(): Promise<void> {
  const docs = useDocuments.getState().docs.filter((d) => d.kind === "file" && d.path && d.status === "ready");
  await Promise.all(docs.map((d) => refreshStatus(d.path!)));
}

let scanToken = 0;
export async function refreshScan(): Promise<void> {
  const folder = useFolder.getState().folder;
  const token = ++scanToken;
  if (!folder) {
    useProposals.setState({ unapproved: {} });
    return;
  }
  try {
    const list = await proposalsIpc.scan(folder);
    if (token !== scanToken) return;
    useProposals.setState({ unapproved: Object.fromEntries(list.map((e) => [e.path, e])) });
  } catch (e) {
    if (token !== scanToken) return;
    console.error("approval scan failed", errorMessage(e));
  }
}
