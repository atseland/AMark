/**
 * What the user does with proposals and unapproved files (M5b). Every function here is called from
 * a click in the UI; none of them is reachable from an MCP tool (the bridge handlers never import
 * this file), which is what "only the user approves" rests on.
 */
import { errorMessage, ipc, reviewIpc } from "../../lib/ipc";
import { useDocuments } from "../../stores/documents";
import { useUi } from "../../stores/ui";
import { applyThroughEditor } from "../review/apply";
import { acceptOutside, adoptAccepted, adoptAcceptedClosed, expectAccepted, onFileChanged } from "../review/service";
import { merge3 } from "../review/merge3";
import { missingCitations } from "../sources/proposalCitations";
import { proposalsIpc, type ApprovalState, type Proposal } from "./ipc";
import { refreshProposals, refreshScan, refreshStatus, useProposals } from "./store";

export async function sha256Hex(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const notify = (m: string, kind?: "error") => useUi.getState().notify(m, kind);

function openDocFor(path: string) {
  return useDocuments.getState().docs.find((d) => d.kind === "file" && d.path === path && d.status === "ready");
}

/** The text a proposal would produce now: its own text, or rebased onto newer text with the three-way merge. */
export async function rebase(p: Proposal, ours: string): Promise<{ ok: true; text: string; rebased: boolean } | { ok: false }> {
  if (ours === p.base_text) return { ok: true, text: p.proposed_text, rebased: false };
  const m = merge3(p.base_text, ours, p.proposed_text);
  return m.ok ? { ok: true, text: m.text, rebased: true } : { ok: false };
}

/** What an Accept click is bound to: the previewed result and the revisions it was computed from. */
export interface Preview {
  state: ApprovalState;
  /** The approved text the proposal is applied to (never the unapproved text on disk or in the editor). */
  from: string;
  /** The previewed result (the proposed text when it conflicts, so the card can still show it). */
  text: string;
  rebased: boolean;
  conflict: boolean;
  approvedSha: string | null;
  diskSha: string | null;
}

/**
 * The preview of one proposal: the proposal rebased onto the **approved** text. Text on disk or in
 * the editor that is not approved is never part of it, so accepting cannot approve it by accident
 * (while it is there, `state` is `unapproved` and accepting is refused until it is approved or reverted).
 */
export async function buildPreview(p: Proposal): Promise<Preview> {
  const [st, a] = await Promise.all([proposalsIpc.status(p.path), proposalsIpc.approved(p.path)]);
  const from = a.text ?? "";
  const r = await rebase(p, from);
  return {
    state: st.state,
    from,
    approvedSha: st.approved_sha256,
    diskSha: st.disk_sha256,
    ...(r.ok ? { text: r.text, rebased: r.rebased, conflict: false } : { text: p.proposed_text, rebased: false, conflict: true }),
  };
}

/** Brings an open document to `text`, which was written to the file behind the editor's back. */
async function syncOpenDoc(path: string, text: string): Promise<void> {
  const d = openDocFor(path);
  if (!d || d.savedText === text) return;
  if (d.text === d.savedText) {
    // Nothing typed since the revision we checked: replace it (undoable, saved text moves with it).
    useDocuments.setState((s) => ({ docs: s.docs.map((x) => (x.id === d.id ? { ...x, savedText: text } : x)) }));
    applyThroughEditor(d.id, text, "app");
    return;
  }
  // Typing happened meanwhile: the normal outside-write merge decides.
  await onFileChanged({ path, kind: "modified", content: text });
}

/** Re-reads the file and lets the review merge reconcile the open document with it. */
async function syncFromDisk(path: string): Promise<void> {
  try {
    const f = await ipc.readFile(path);
    await onFileChanged({ path, kind: "modified", content: f.content });
  } catch {
    /* the file is gone or unreadable: the next status lookup says so */
  }
}

/**
 * **Accept**: one backend operation bound to the previewed result and to the approved / disk
 * revisions it was computed from. The backend revalidates, writes, approves and records the decision;
 * if anything moved (a watcher merge, an outside write, typing) nothing is written and the card is
 * refreshed. A file with unapproved text cannot be accepted into until that is approved or reverted.
 */
export async function acceptProposal(p: Proposal, preview?: Preview, opts: { allowMissingCitations?: boolean } = {}): Promise<boolean> {
  try {
    // A cited quote that is not on the captured page is only accepted when the user said so.
    if (!opts.allowMissingCitations && (await missingCitations(p)).length > 0) {
      notify("This proposal cites a quote that is not on the captured page. Use “Accept anyway” on its card if you still want it.", "error");
      return false;
    }
    const pv = preview ?? (await buildPreview(p));
    if (pv.state === "unapproved" || pv.state === "unknown") {
      notify("This file has changes that are not approved yet. Approve them or revert to the approved text first (the banner above the document), then accept the proposal.", "error");
      return false;
    }
    if (pv.conflict) {
      await proposalsIpc.decide(p.id, "conflict");
      await refreshProposals();
      notify("The file changed since this was proposed and the changes overlap. The proposal is marked as conflicting: dismiss it and ask for a new one.", "error");
      return false;
    }
    const d = openDocFor(p.path);
    if (d) {
      if (d.text !== d.savedText) {
        // Typing that is not on disk yet: save it, but the card was drawn without it, so ask again.
        const ok = await useDocuments.getState().flush(d.id);
        notify(ok ? "Your typing was saved first. Check the card and accept again." : "Could not save your typing first; nothing was accepted.", "error");
        await Promise.all([refreshProposals(), refreshStatus(p.path)]);
        return false;
      }
      if (pv.diskSha !== null && (await sha256Hex(d.savedText)) !== pv.diskSha) {
        notify("The editor shows a different revision than the file on disk (an outside change is being merged). Try again in a moment.", "error");
        await syncFromDisk(p.path);
        await Promise.all([refreshProposals(), refreshStatus(p.path)]);
        return false;
      }
    }
    // Accepting is the review: the accepted text goes into the review baseline, it is not listed
    // again as a change (see `adoptAccepted`). The text before stays as a version.
    const by = { author: p.author, reason: p.reason };
    // The text before must be safe as a version first: if it cannot be saved, nothing is accepted and
    // the proposal stays pending (A8; an identical version is not stored twice when the user retries).
    if (pv.diskSha !== null) await reviewIpc.snapshotCreate(p.path, pv.from, `before a proposal from ${p.author}`);
    const cancel = expectAccepted(p.path, pv.from, pv.text, by);
    try {
      await proposalsIpc.accept(p.id, { text: pv.text, approved_sha256: pv.approvedSha, disk_sha256: pv.diskSha });
      if (openDocFor(p.path)) {
        if (!adoptAccepted(p.path, pv.text, pv.from, by)) await syncOpenDoc(p.path, pv.text);
      } else if (pv.diskSha !== null) {
        await adoptAcceptedClosed(p.path, pv.from, pv.text, by).catch((e) => console.error("could not update the stored review", errorMessage(e)));
      }
    } finally {
      cancel();
    }
    await Promise.all([refreshProposals(), refreshStatus(p.path), refreshScan()]);
    notify(pv.rebased ? "Proposal accepted (rebased onto the approved text)." : "Proposal accepted.");
    return true;
  } catch (e) {
    notify(`Could not accept: ${errorMessage(e)}`, "error");
    await syncFromDisk(p.path);
    await Promise.all([refreshProposals(), refreshStatus(p.path)]);
    return false;
  }
}

/** **Reject**: goes to the decision log with the user's reason. */
export async function rejectProposal(p: Proposal, reason: string): Promise<boolean> {
  try {
    await proposalsIpc.decide(p.id, "rejected", reason.trim() || null);
    await refreshProposals();
    notify("Proposal rejected.");
    return true;
  } catch (e) {
    notify(`Could not reject: ${errorMessage(e)}`, "error");
    return false;
  }
}

/** **Dismiss** a conflicting proposal (it is not a decision on the text, so it stays out of the decision log). */
export async function dismissProposal(p: Proposal): Promise<boolean> {
  try {
    await proposalsIpc.decide(p.id, "dismissed");
    await refreshProposals();
    return true;
  } catch (e) {
    notify(`Could not dismiss: ${errorMessage(e)}`, "error");
    return false;
  }
}

/**
 * Banner **Approve**: the file as the user saw it (the revision the editor shows, which is what the
 * banner's diff compares) becomes the approved text. If the file on disk is a newer revision the
 * backend refuses and the document is refreshed, so the user looks at the new text first.
 */
export async function approveOutside(path: string): Promise<void> {
  try {
    const d = openDocFor(path);
    if (d && d.text !== d.savedText && !(await useDocuments.getState().flush(d.id))) {
      notify("Could not save your typing first; nothing was approved.", "error");
      return;
    }
    const cur = openDocFor(path);
    const shown = cur ? await sha256Hex(cur.savedText) : (await proposalsIpc.status(path)).disk_sha256;
    if (!shown) {
      notify("The file is gone; nothing was approved.", "error");
      return;
    }
    try {
      await proposalsIpc.recordDisk(path, shown);
    } catch (e) {
      await syncFromDisk(path);
      await refreshStatus(path);
      throw e;
    }
    // The outside text is decided now: the review list does not ask about it again (N2-09).
    acceptOutside(path);
    await Promise.all([refreshStatus(path), refreshScan()]);
    notify("Approved the file as it is.");
  } catch (e) {
    notify(`Could not approve: ${errorMessage(e)}`, "error");
  }
}

/**
 * Banner **Revert to approved**: the revision being replaced is read once, kept as a version (the
 * revert stops if that fails), and replaced with a write guarded by that revision's hash, so text
 * that arrived meanwhile is never discarded.
 */
export async function revertToApproved(path: string): Promise<void> {
  try {
    const a = await proposalsIpc.approved(path);
    if (a.text === null) {
      notify("There is no approved version to go back to (the file was never committed or approved). Use Approve instead.", "error");
      return;
    }
    const d = openDocFor(path);
    if (d && d.text !== d.savedText && !(await useDocuments.getState().flush(d.id))) throw new Error("your typing could not be saved first");
    const disk = await ipc.readFile(path);
    if (disk.content !== a.text) {
      await reviewIpc.snapshotCreate(path, disk.content, "before revert to approved"); // throws: no snapshot, no revert
      const w = await ipc.writeFileIfUnchanged(path, disk.hash, a.text);
      if (!w.written) {
        await syncFromDisk(path);
        throw new Error("the file changed on disk meanwhile; nothing was reverted");
      }
    }
    await syncOpenDoc(path, a.text);
    await Promise.all([refreshStatus(path), refreshScan()]);
    notify("Reverted to the approved text. The text that was there is saved as a version.");
  } catch (e) {
    notify(`Could not revert: ${errorMessage(e)}`, "error");
  }
}

/** For tests and scripted checks. */
export function openProposals(): Proposal[] {
  return useProposals.getState().open;
}

