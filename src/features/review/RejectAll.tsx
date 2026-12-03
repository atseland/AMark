/**
 * "Reject all…": when it is offered and the confirmation that asks first, one for every place that
 * offers it (the review bar, its Review options, and Review options opened from the Review menu), so
 * the same button never means two things. The confirmation names what was on screen when it was
 * asked for, and rejects that: a change that arrives while it is open stays to review. In audit mode
 * the revert is committed, so it takes the same reason as a single card's Reject. The question is
 * bound to the document it was asked about (and names it): when another document becomes active
 * while it is open, it closes, and nothing is reverted.
 */
import { useEffect, useState, type ReactNode } from "react";
import { CancelButton, Dialog, DIALOG_BOX } from "../../components/Dialog";
import { docTitle, type Doc } from "../../stores/documents";
import { useProposals } from "../proposals/store";
import { changeWord, needsApproval, reject, setRejectReason, useRejectReason } from "./decide";
import { hasOutsideText } from "./service";
import { useReview } from "./store";
import type { Change } from "./changes";

export const HELD_WHY = "Some changes came from outside AMark and are not approved. Approve or revert them in the notice above first.";

export function Confirm({ title, text, confirm, testId, onCancel, onConfirm, children }: { title: string; text: string; confirm: string; testId: string; onCancel: () => void; onConfirm: () => void; children?: ReactNode }) {
  return (
    <Dialog label={title} onClose={onCancel} className={DIALOG_BOX} testId={testId}>
      <h2 className="text-[14px] font-semibold">{title}</h2>
      <p>{text}</p>
      {children}
      <div className="flex justify-end gap-2">
        <span data-testid={`${testId}-no`}>
          <CancelButton onClick={onCancel} />
        </span>
        <button type="button" className="am-btn am-btn-primary" data-testid={`${testId}-yes`} onClick={onConfirm}>
          {confirm}
        </button>
      </div>
    </Dialog>
  );
}

/**
 * Whether bulk decisions are held for the "not approved" notice (N2-09), whether Reject all is
 * offered, the function that asks (null when it is not offered), and the confirmation to render.
 */
export function useRejectAll(doc: Doc | undefined): { held: boolean; ask: (() => void) | null; dialog: ReactNode } {
  const r = useReview((s) => (doc ? s.byDoc[doc.id] : undefined));
  const unapproved = useProposals((s) => s.status[doc?.path ?? ""]?.state === "unapproved");
  // The document and the changes on screen, taken together when the question is asked.
  // The changes as listed when it was asked, so the confirmation is checked against what it showed (round 4, item 3).
  const [asked, setAsked] = useState<{ docId: string; ids: string[]; listed: Change[] } | null>(null);
  const stale = !!asked && asked.docId !== doc?.id;
  useEffect(() => {
    if (stale) setAsked(null);
  }, [stale]);
  const reason = useRejectReason((s) => (doc ? (s.byDoc[doc.id] ?? "") : ""));
  const held = !!doc && !!r && unapproved && r.changes.some(hasOutsideText) && needsApproval(doc.id);
  const ask = doc && r && r.changes.length > 0 && !held ? () => setAsked({ docId: doc.id, ids: r.changes.map((c) => c.id), listed: r.changes }) : null;
  if (!doc || !r || !asked || stale) return { held, ask, dialog: null };
  const { docId, ids: shown, listed } = asked;
  const name = docTitle(doc);
  const n = shown.length;
  const yours = r.changes.filter((c) => shown.includes(c.id) && (c.origin === "in-app" || c.authors?.includes("in-app"))).length;
  const close = () => setAsked(null);
  const dialog = (
    <Confirm
      testId="reject-all-confirm"
      title={`Reject ${changeWord(n)} in ${name}?`}
      text={`Revert ${n === 1 ? "this change" : `all ${n} changes`} in ${name}${yours > 0 ? `, ${yours === n ? (n === 1 ? "which has your own typing" : "all with your own typing") : `${yours} of them with your own typing`}` : ""}?${r.audit ? " The revert is committed when the file matches the last commit." : ""}`}
      confirm={`Revert ${changeWord(n)}`}
      onCancel={close}
      onConfirm={() => {
        close();
        void reject(docId, "all", shown, listed);
      }}
    >
      {r.audit && (
        <input
          value={reason}
          onChange={(e) => setRejectReason(docId, e.target.value)}
          placeholder="Reason for rejecting (optional)"
          aria-label="Reason for rejecting these changes"
          data-testid="reject-all-reason"
          title="Goes into the commit message: Rejected in AMark: <reason>"
          className="w-full rounded-md border border-control bg-bg px-2 py-1 outline-none focus:border-accent"
        />
      )}
    </Confirm>
  );
  return { held, ask, dialog };
}
