import { useEffect, useState } from "react";
import type { Doc } from "../../stores/documents";
import { stripMarkers } from "../comments/markers";
import { useReview } from "../review/store";
import { DiffView } from "./DiffView";
import { proposalsIpc, type ApprovalStatus } from "./ipc";
import { approveOutside, revertToApproved } from "./service";
import { useProposals } from "./store";

const button = "rounded border border-control px-2 py-0.5 hover:bg-hover disabled:opacity-50";

/** What the file on disk changed against the approved text: shown at once, so that nothing is approved unseen. */
function Changes({ doc, st }: { doc: Doc; st: ApprovalStatus }) {
  const [approved, setApproved] = useState<{ text: string } | null>(null);
  useEffect(() => {
    let live = true;
    void proposalsIpc.approved(st.path).then(
      (a) => live && setApproved({ text: a.text ?? "" }),
      () => live && setApproved(null),
    );
    return () => {
      live = false;
    };
  }, [st.path, st.approved_sha256]);
  if (!approved) return <div className="mt-1.5 text-[12px] text-faint">Loading the changes…</div>;
  return (
    <div className="mt-1.5">
      <DiffView from={stripMarkers(approved.text)} to={stripMarkers(doc.savedText)} tone="incoming" className="max-h-48 overflow-auto" testId="outside-diff" />
    </div>
  );
}

/**
 * "Changed outside AMark — not approved": shown above a `propose` / `comment` document whose file
 * on disk is not the approved text. Nothing is reverted automatically. While the merge of an
 * outside change is in conflict (the review's own card) the buttons wait for it.
 */
export function OutsideBanner({ doc }: { doc: Doc }) {
  const st = useProposals((s) => (doc.path ? s.status[doc.path] : undefined));
  const conflict = useReview((s) => s.byDoc[doc.id]?.conflict);
  const [shown, setShown] = useState(true);
  const [busy, setBusy] = useState(false);
  if (!doc.path || !st || st.state !== "unapproved") return null;
  const path = doc.path;
  const run = (fn: () => Promise<void>) => {
    setBusy(true);
    void fn().finally(() => setBusy(false));
  };
  const noBaseline = st.basis === "none";
  return (
    <div className="mx-3 mt-2 rounded-lg border border-danger bg-bg px-3 py-1.5 text-[12.5px]" data-testid="outside-banner" role="group" aria-label="Changed outside AMark, not approved">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-fg">Changed outside AMark — not approved</span>
        <span className="text-muted">{noBaseline ? "This file has never been approved or committed." : "The file on disk is not the text you last approved."}</span>
        <span className="ml-auto flex gap-1">
          <button disabled={busy || !!conflict} className={button} data-testid="outside-approve" title="Record the file as it is on disk as approved" onClick={() => run(() => approveOutside(path))}>
            Approve this text
          </button>
          <button
            disabled={busy || !!conflict || noBaseline}
            className={button}
            data-testid="outside-revert"
            title={noBaseline ? "There is no approved version to go back to" : "Write the approved text back (what is there now is kept as a version)"}
            onClick={() => run(() => revertToApproved(path))}
          >
            Revert to approved
          </button>
          {!conflict && (
            <button className="rounded px-2 py-0.5 text-muted hover:bg-hover" aria-expanded={shown} data-testid="outside-toggle" onClick={() => setShown((v) => !v)}>
              {shown ? "Hide changes" : "Show changes"}
            </button>
          )}
        </span>
      </div>
      {conflict && <div className="mt-1 text-[12px] text-muted">This change overlaps your edits. Resolve the conflict in the margin first.</div>}
      {/* While it waits for the conflict, the two versions stand on the conflict's card. */}
      {shown && !conflict && !noBaseline && <Changes doc={doc} st={st} />}
      {shown && !conflict && noBaseline && <div className="mt-1 text-[12px] text-muted">There is nothing to compare with: read the document below before approving it.</div>}
    </div>
  );
}
