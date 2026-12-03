import { useEffect, useMemo, useState } from "react";
import { errorMessage, ipc } from "../../lib/ipc";
import { basename } from "../../lib/paths";
import { useDocuments, type Doc } from "../../stores/documents";
import { useFolder } from "../../stores/folder";
import { useLayout } from "../../stores/layout";
import { useUi } from "../../stores/ui";
import { proposalCitations } from "../sources/proposalCitations";
import { CitationList } from "../sources/CitationList";
import { useStatuses } from "../sources/useStatuses";
import { revealPassage } from "../review/reveal";
import { DiffView } from "./DiffView";
import { proposalPassage } from "./passage";
import type { Proposal } from "./ipc";
import { acceptProposal, buildPreview, dismissProposal, rejectProposal, type Preview } from "./service";
import { folderCounts, useProposals } from "./store";

function when(iso: string): string {
  const d = new Date(iso);
  return `${d.toLocaleDateString()} ${d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
}

function Sources({ list }: { list: string[] }) {
  if (!list.length) return null;
  return (
    <div className="mt-1 text-[11.5px] text-muted" data-testid="proposal-sources">
      Sources:
      {list.map((u) => (
        <div key={u} className="truncate text-faint" title={u}>
          {u}
        </div>
      ))}
    </div>
  );
}

/** `doc` is the open document the proposal is for, or just its texts (a file that does not exist yet has none). */
function ProposalCard({ doc, p }: { doc: Pick<Doc, "text" | "savedText"> & { id?: string }; p: Proposal }) {
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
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
  return (
    <div className="border-b border-line px-3 py-2" data-testid="proposal-card" data-proposal-id={p.id} role="group" aria-label={`Proposal from ${p.author}: ${p.reason}`}>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[11px] text-faint" title={`Proposal ${p.id}`}>
        <span className="rv-badge rv-badge-agent" data-testid="proposal-author">{p.author}</span>
        <span>{when(p.created)}</span>
        {conflict && <span className="rounded bg-danger/15 px-1 text-danger">out of date</span>}
        {p.resubmit && <span className="rounded bg-selected px-1 text-accent">resubmitted</span>}
        {doc.id && (
          <button type="button" className="ml-auto rounded px-1.5 text-[11.5px] text-accent hover:bg-hover" data-testid="proposal-show" title="Scroll to the passage this proposal is about" onClick={show}>
            Show in document
          </button>
        )}
      </div>
      <div className="mt-1 text-[12.5px] text-fg" data-testid="proposal-reason">
        {p.reason}
      </div>
      <Sources list={p.sources} />
      <CitationList list={cited} views={cites} />
      {/* A click on the change shows where it is (the keyboard uses "Show in document"). */}
      <div className={`mt-1.5 ${doc.id ? "cursor-pointer" : ""}`} onClick={doc.id ? show : undefined}>
        {conflict ? (
          <>
            <div className="mb-1 text-[11.5px] text-muted">What the agent asked to change, in the text as it was then:</div>
            <DiffView from={p.base_text} to={p.proposed_text} />
          </>
        ) : shown ? (
          <DiffView from={shown.from} to={shown.text} />
        ) : (
          <div className="text-[12px] text-faint">Loading…</div>
        )}
        {!conflict && shown?.rebased && <div className="mt-0.5 text-[11px] text-faint">The approved text changed after this was proposed; this shows the proposal applied on top of it.</div>}
      </div>
      {unapproved && !conflict && (
        <div className="mt-1.5 text-[12px] text-danger" data-testid="proposal-unapproved">
          This file has changes that are not approved yet (the banner above the document). Approve or revert those before accepting.
        </div>
      )}
      {conflict && (
        <div className="mt-1.5 text-[12px] text-danger" data-testid="proposal-conflict">
          The text has changed since this was proposed, in the same place, so it cannot be applied. <span className="text-muted">Dismiss removes the card. Reject also tells the agent why, so it can propose again on the current text.</span>
        </div>
      )}
      {missing > 0 && !conflict && (
        <div className="mt-1.5 text-[12px] text-danger" data-testid="proposal-missing-citation">
          {missing === 1 ? "A quote this proposal cites is" : `${missing} quotes this proposal cites are`} not on the captured page{missing === 1 ? "" : "s"}.
        </div>
      )}
      {anyway && missing > 0 && !conflict && !rejecting ? (
        <div className="mt-1.5 flex flex-col gap-1" data-testid="proposal-anyway">
          <div className="text-[12px] text-fg">Accept it anyway? The text goes into the file with {missing === 1 ? "a citation that does not hold" : "citations that do not hold"}.</div>
          <div className="flex gap-1">
            <button disabled={busy || !shown || unapproved || checking} className="rounded bg-danger-solid px-2 py-0.5 text-[12px] text-danger-fg disabled:opacity-50" data-testid="proposal-anyway-confirm" onClick={() => shown && run(() => acceptProposal(p, shown, { allowMissingCitations: true }).then(() => setAnyway(false)))}>
              Yes, accept anyway
            </button>
            <button className="rounded px-2 py-0.5 text-[12px] text-muted hover:bg-hover" onClick={() => setAnyway(false)}>
              Cancel
            </button>
          </div>
        </div>
      ) : rejecting ? (
        <div className="mt-1.5 flex flex-col gap-1">
          <input
            autoFocus
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") run(() => rejectProposal(p, reason).then(() => setRejecting(false)));
              if (e.key === "Escape") setRejecting(false);
            }}
            placeholder="Reason (optional, shown to the agent)"
            aria-label="Reason for rejecting the proposal"
            data-testid="proposal-reject-reason"
            className="w-full rounded border border-control bg-bg px-2 py-0.5 text-[12px] outline-none focus:border-accent"
          />
          <div className="flex gap-1">
            <button disabled={busy} className="rounded bg-primary px-2 py-0.5 text-[12px] text-primary-fg" data-testid="proposal-reject-confirm" onClick={() => run(() => rejectProposal(p, reason).then(() => setRejecting(false)))}>
              Reject
            </button>
            <button className="rounded px-2 py-0.5 text-[12px] text-muted hover:bg-hover" onClick={() => setRejecting(false)}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="mt-1.5 flex flex-wrap gap-1">
          {conflict ? (
            <button disabled={busy} className="rounded border border-control px-2 py-0.5 text-[12px] hover:bg-hover" data-testid="proposal-dismiss" title="Remove the card. Nothing is recorded as your decision." onClick={() => run(() => dismissProposal(p))}>
              Dismiss
            </button>
          ) : (
            <button disabled={busy || !shown || unapproved || checking || missing > 0} className="rounded bg-primary px-2 py-0.5 text-[12px] text-primary-fg disabled:opacity-50" data-testid="proposal-accept" title={missing > 0 ? "A cited quote is missing: use Accept anyway" : checking ? "Checking the cited quotes…" : "Write this change into the file and approve it"} onClick={() => shown && run(() => acceptProposal(p, shown))}>
              Accept
            </button>
          )}
          {!conflict && missing > 0 && (
            <button disabled={busy || !shown || unapproved || checking} className="rounded border border-danger/50 px-2 py-0.5 text-[12px] text-danger hover:bg-hover disabled:opacity-50" data-testid="proposal-accept-anyway" onClick={() => setAnyway(true)}>
              Accept anyway…
            </button>
          )}
          <button disabled={busy} className="rounded border border-control px-2 py-0.5 text-[12px] hover:bg-hover" data-testid="proposal-reject" title="Turn it down; your reason goes to the agent" onClick={() => setRejecting(true)}>
            Reject…
          </button>
        </div>
      )}
    </div>
  );
}

/** The Proposals list of the active document, and a count of what waits in other files of the folder. */
export function ProposalsSection({ doc }: { doc: Doc }) {
  const open = useProposals((s) => s.open);
  const folder = useFolder((s) => s.folder);
  const mine = useMemo(() => open.filter((p) => p.path === doc.path), [open, doc.path]);
  const others = useMemo(() => {
    const counts = folderCounts(open, folder);
    return Object.entries(counts).filter(([path]) => path !== doc.path);
  }, [open, folder, doc.path]);
  // Proposals for a file that does not exist yet have no document to sit in: they get their own cards.
  const [missing, setMissing] = useState<ReadonlySet<string>>(new Set());
  const otherKey = others.map(([p]) => p).join("\u0000");
  useEffect(() => {
    let live = true;
    void Promise.all(others.map(([path]) => ipc.pathKind(path).then((k) => (k === "missing" ? path : null), () => null))).then((list) => {
      if (live) setMissing(new Set(list.filter((x): x is string => x !== null)));
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [otherKey, open]);
  if (!mine.length && !others.length) return null;
  const present = others.filter(([path]) => !missing.has(path));
  const total = present.reduce((n, [, c]) => n + c, 0);
  return (
    <div data-testid="proposals-section">
      {mine.length > 0 && (
        <>
          <div className="flex items-center gap-2 border-b border-line bg-panel px-3 py-1 text-[11.5px] font-medium text-muted">
            Proposals <span className="rounded-full bg-primary px-1.5 text-[10.5px] text-primary-fg">{mine.length}</span>
            <span className="font-normal text-faint">not in the file until you accept</span>
          </div>
          {mine.map((p) => (
            <ProposalCard key={p.id} doc={doc} p={p} />
          ))}
        </>
      )}
      {[...missing].map((path) => (
        <div key={path} data-testid="proposals-new-file">
          <div className="border-b border-line bg-panel px-3 py-1 text-[11.5px] font-medium text-muted">New file {basename(path)} (does not exist yet)</div>
          {open.filter((p) => p.path === path).map((p) => (
            <ProposalCard key={p.id} doc={{ text: "", savedText: "" }} p={p} />
          ))}
        </div>
      ))}
      {present.length > 0 && (
        <div className="border-b border-line px-3 py-1.5 text-[11.5px] text-muted" data-testid="proposals-elsewhere">
          {total} more proposal{total === 1 ? "" : "s"} in {present.length} other file{present.length === 1 ? "" : "s"}:
          {present.map(([path, n]) => (
            <button
              key={path}
              className="ml-1 rounded px-1 text-accent hover:bg-hover"
              onClick={() => {
                void useDocuments
                  .getState()
                  .openFile(path)
                  .then(() => {
                    useLayout.getState().setDrawerTab("review");
                    useLayout.getState().setVisible("drawer", true);
                  })
                  .catch((e) => useUi.getState().notify(errorMessage(e), "error"));
              }}
            >
              {basename(path)} ({n})
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
