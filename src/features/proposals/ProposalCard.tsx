/**
 * One proposal as a card (board A9): who proposes and why, Accept (which writes the file), and a
 * field for the reason a rejection gives the agent. In the margin the proposed text stands dashed in
 * the document; a card without that (a new file, an out-of-date proposal) shows the difference.
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { formatKey, mainKey } from "../../app/keymap";
import type { Doc } from "../../stores/documents";
import { CitationList } from "../sources/CitationList";
import { proposalCitations } from "../sources/proposalCitations";
import { useStatuses } from "../sources/useStatuses";
import { revealPassage } from "../review/reveal";
import { DiffView } from "./DiffView";
import type { Proposal } from "./ipc";
import { proposalPassage } from "./passage";
import { acceptProposal, buildPreview, dismissProposal, rejectProposal, type Preview } from "./service";
import { useProposals } from "./store";

function when(iso: string): string {
  const d = new Date(iso);
  return `${d.toLocaleDateString()} ${d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
}

function Sources({ list }: { list: string[] }) {
  if (!list.length) return null;
  return (
    <div className="text-faint" data-testid="proposal-sources">
      Sources:
      {list.map((u) => (
        <div key={u} className="truncate" title={u}>
          {u}
        </div>
      ))}
    </div>
  );
}

export interface ProposalCardProps {
  /** The open document the proposal is for, or just its texts (a file that does not exist yet has none). */
  doc: Pick<Doc, "text" | "savedText"> & { id?: string };
  p: Proposal;
  /** Its tag's button, where the proposal is numbered in a review. */
  tag?: ReactNode;
  selected?: boolean;
  /** Only the title (a narrow margin, while the card is not selected). */
  compact?: boolean;
  /** Lines the card's place adds: related items, the thread. */
  children?: ReactNode;
  onSelect?: () => void;
}

export function ProposalCard({ doc, p, tag, selected, compact, children, onSelect }: ProposalCardProps) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [differences, setDifferences] = useState(false);
  // Citations the proposal brings: Accept waits for their quote checks, and a missing one needs "Accept anyway".
  const [anyway, setAnyway] = useState(false);
  const cited = useMemo(() => proposalCitations(p), [p]);
  const cites = useStatuses(cited);
  const checking = cites.some((v) => v.status === "pending");
  const missing = cites.filter((v) => v.status === "missing").length;
  // The diff is the proposal applied to the **approved** text, never to unapproved text on disk or
  // in the editor; Accept is bound to exactly this preview and to the revisions it was computed from.
  // The preview is looked up again whenever the file's approval state or text moves.
  const status = useProposals((s) => s.status[p.path]);
  const [shown, setShown] = useState<Preview | null>(null);
  useEffect(() => {
    let live = true;
    void buildPreview(p).then(
      (pv) => live && setShown(pv),
      () => live && setShown(null),
    );
    return () => {
      live = false;
    };
  }, [p, status?.state, status?.disk_sha256, status?.approved_sha256]);
  const unapproved = shown?.state === "unapproved" || shown?.state === "unknown";
  const conflict = p.status === "conflict" || shown?.conflict === true;
  const run = (fn: () => Promise<unknown>) => {
    setBusy(true);
    void fn().finally(() => setBusy(false));
  };
  const show = () => {
    const range = proposalPassage(p.base_text, p.proposed_text, doc.text);
    if (doc.id && range) revealPassage(doc.id, range);
  };
  const inText = !!tag && !conflict;
  const diffShown = !inText || differences || shown?.rebased === true;
  const reject = () => run(() => rejectProposal(p, reason));
  return (
    <div
      className={`am-card flex flex-col gap-1.5 px-2.5 py-2 text-[12px] ${selected ? "am-card-on" : ""}`}
      data-testid="proposal-card"
      data-proposal-id={p.id}
      data-selected={selected || undefined}
      role="group"
      aria-label={`Proposal from ${p.author}: ${p.reason}`}
      onClick={onSelect}
    >
      <div className="flex flex-wrap items-center gap-1.5" title={`Proposal ${p.id} · ${when(p.created)}`}>
        {tag}
        <span className="min-w-0 font-semibold">
          Proposal from <span data-testid="proposal-author">{p.author}</span>
        </span>
        {conflict && <span className="am-tag am-tag-conflict">out of date</span>}
        {p.resubmit && <span className="am-tag">resubmitted</span>}
        <span className="flex-1" />
        {conflict ? (
          <button type="button" disabled={busy} className="am-btn !h-7" data-testid="proposal-dismiss" title="Remove the card. Nothing is recorded as your decision." onClick={(e) => (e.stopPropagation(), run(() => dismissProposal(p)))}>
            Dismiss
          </button>
        ) : (
          <button
            type="button"
            disabled={busy || !shown || unapproved || checking || missing > 0}
            className={`am-btn !h-7 ${selected ? "am-btn-primary" : ""}`}
            data-testid="proposal-accept"
            aria-keyshortcuts={selected ? "Meta+Alt+A" : undefined}
            title={missing > 0 ? "A cited quote is missing: use Accept anyway" : checking ? "Checking the cited quotes…" : "Write this change into the file and approve it"}
            onClick={(e) => (e.stopPropagation(), shown && run(() => acceptProposal(p, shown)))}
          >
            Accept
            {selected && <kbd className="am-kbd">{formatKey(mainKey("change_accept"))}</kbd>}
          </button>
        )}
      </div>
      {!compact && (
        <>
          <div className="break-words" data-testid="proposal-reason">
            {p.reason}
          </div>
          {!conflict && <div className="text-faint">Accept writes the file. Only a click here can do that.</div>}
          <Sources list={p.sources} />
          <CitationList list={cited} views={cites} />
          {inText && (
            <button type="button" className="self-start text-accent underline" aria-expanded={differences} data-testid="proposal-differences" onClick={(e) => (e.stopPropagation(), setDifferences((v) => !v))}>
              {differences ? "Hide differences" : "Show differences"}
            </button>
          )}
          {diffShown && (
            <div>
              {conflict ? (
                <>
                  <div className="mb-1 text-faint">What the agent asked to change, in the text as it was then:</div>
                  <DiffView from={p.base_text} to={p.proposed_text} />
                </>
              ) : shown ? (
                <DiffView from={shown.from} to={shown.text} />
              ) : (
                <div className="text-faint">Loading…</div>
              )}
              {!conflict && shown?.rebased && <div className="mt-0.5 text-faint">The approved text changed after this was proposed; this shows the proposal applied on top of it.</div>}
            </div>
          )}
          {doc.id && !tag && (
            <button type="button" className="self-start text-accent underline" data-testid="proposal-show" onClick={(e) => (e.stopPropagation(), show())}>
              Show in document
            </button>
          )}
          {unapproved && !conflict && (
            <div className="text-danger" data-testid="proposal-unapproved">
              This file has changes that are not approved yet (the notice above the document). Approve or revert those before accepting.
            </div>
          )}
          {conflict && (
            <div className="text-danger" data-testid="proposal-conflict">
              The text has changed since this was proposed, in the same place, so it cannot be applied. Dismiss removes the card. Reject also tells the agent why, so it can propose again on the current text.
            </div>
          )}
          {missing > 0 && !conflict && (
            <div className="text-danger" data-testid="proposal-missing-citation">
              {missing === 1 ? "A quote this proposal cites is" : `${missing} quotes this proposal cites are`} not on the captured page{missing === 1 ? "" : "s"}.
            </div>
          )}
          {!conflict && missing > 0 && !anyway && (
            <button type="button" disabled={busy || !shown || unapproved || checking} className="am-btn self-start !text-danger" data-testid="proposal-accept-anyway" onClick={(e) => (e.stopPropagation(), setAnyway(true))}>
              Accept anyway…
            </button>
          )}
          {anyway && missing > 0 && !conflict && (
            <div className="flex flex-col gap-1" data-testid="proposal-anyway" onClick={(e) => e.stopPropagation()}>
              <div>Accept it anyway? The text goes into the file with {missing === 1 ? "a citation that does not hold" : "citations that do not hold"}.</div>
              <div className="flex gap-1">
                <button type="button" disabled={busy || !shown || unapproved || checking} className="am-btn !border-danger !text-danger" data-testid="proposal-anyway-confirm" onClick={() => shown && run(() => acceptProposal(p, shown, { allowMissingCitations: true }).then(() => setAnyway(false)))}>
                  Yes, accept anyway
                </button>
                <button type="button" className="am-btn am-btn-quiet" onClick={() => setAnyway(false)}>
                  Cancel
                </button>
              </div>
            </div>
          )}
          <hr className="border-line" />
          <label className="flex flex-col gap-1 font-semibold" onClick={(e) => e.stopPropagation()}>
            Reject, with a reason for the agent
            <span className="am-field flex items-center gap-1.5 rounded-lg border border-control bg-bg py-1 pr-1 pl-2 font-normal">
              <input
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    reject();
                  }
                }}
                placeholder="Reason (optional)"
                aria-label="Reason for rejecting the proposal"
                data-testid="proposal-reject-reason"
                className="min-w-0 flex-1 bg-transparent outline-none"
              />
              <button type="button" disabled={busy} className="am-btn !h-7" data-testid="proposal-reject" onClick={reject}>
                Reject
              </button>
            </span>
          </label>
          {children}
        </>
      )}
    </div>
  );
}
