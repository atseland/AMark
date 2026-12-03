import { useState } from "react";
import { formatKey, keysOf } from "../../app/keymap";
import { useDocuments, type Doc } from "../../stores/documents";
import { useLayout } from "../../stores/layout";
import { useUi } from "../../stores/ui";
import { DiffView } from "../proposals/DiffView";
import { stripMarkers } from "../comments/markers";
import { commitByline, EARLIER, type AuditInfo } from "./audit";
import type { Change } from "./changes";
import { accept, DECIDE_IN_BANNER, reject, setRejectReason, useRejectReason } from "./decide";
import { revealChange } from "./reveal";
import { focusChange, hasOutsideText, resolveConflict, stepChange } from "./service";
import { useProposals } from "../proposals/store";
import { useReview, type DocReview } from "./store";
import { dismissUndo, runUndo, UNDO_LIFETIME, useUndo } from "./undo";
import { originClass, originHint, originLabel, splitCoauthors } from "./words";

/** " (⌥⌘A)" for a command that has a key. */
export function keyHint(id: string): string {
  const k = keysOf(id)[0];
  return k ? ` (${formatKey(k)})` : "";
}

const button = "rounded border border-control px-2 py-0.5 hover:bg-hover";

function ConflictCard({ doc, r }: { doc: Doc; r: DocReview }) {
  const [diff, setDiff] = useState(true);
  const settle = (choice: "theirs" | "mine") =>
    void resolveConflict(doc.id, choice).then((ok) => {
      if (ok) useUi.getState().notify(choice === "theirs" ? "Using the version on disk. Your version is saved in Versions." : "Kept your version. The text that was on disk is saved in Versions.");
    });
  return (
    <div className="mx-3 mt-2 rounded-lg border border-danger/40 bg-panel px-3 py-2 text-[12.5px]" data-testid="conflict-card" role="group" aria-label="Conflicting outside change">
      <div className="font-medium text-fg">This file changed outside AMark, in the same place as your edits.</div>
      <div className="text-muted">Your text is in the editor for now. Choose which version to keep; the other one stays in the version history, so nothing is lost.</div>
      {diff && (
        <div className="mt-2">
          <div className="mb-1 text-[11.5px] text-muted">
            <del className="am-del">Struck through</del>: only in your version. <ins className="am-ins am-ins-incoming">Highlighted</ins>: only in the version on disk.
          </div>
          <DiffView from={stripMarkers(doc.text)} to={stripMarkers(r.conflict!.theirs)} tone="incoming" className="max-h-56 overflow-auto" testId="conflict-diff" />
        </div>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        <button className={button} data-testid="conflict-theirs" title="Replace the text in the editor with the text on disk. Yours is saved as a version first." onClick={() => settle("theirs")}>
          Use the version on disk
        </button>
        <button className={button} data-testid="conflict-mine" title="Save your text over the file. The text on disk is already saved as a version." onClick={() => settle("mine")}>
          Keep my version
        </button>
        <button className="rounded px-2 py-0.5 text-muted hover:bg-hover" aria-expanded={diff} onClick={() => setDiff((v) => !v)}>
          {diff ? "Hide differences" : "Show differences"}
        </button>
        <button
          className="rounded px-2 py-0.5 text-muted hover:bg-hover"
          title="Open the version history, where the text from disk is saved"
          onClick={() => {
            useLayout.getState().setDrawerTab("versions");
            useLayout.getState().setVisible("drawer", true);
          }}
        >
          Open Versions
        </button>
      </div>
    </div>
  );
}

/** Audit mode: who wrote the focused change, in one line. */
function Byline({ c, audit }: { c: Change; audit: AuditInfo }) {
  const a = c.attribution;
  if (!a) return null;
  const named = a.commits.map((h) => audit.commits.find((x) => x.hash === h)).filter((x) => !!x);
  const last = named[named.length - 1];
  const who = splitCoauthors(last?.coauthors ?? []);
  const earlier = named.length > 1 ? ` (+${named.length - 1} earlier)` : "";
  const words = [last ? (last.hash === EARLIER ? last.subject : `${last.short} · ${commitByline({ ...last, coauthors: who.people })}${earlier}`) : "", a.uncommitted ? (last ? "and not committed yet" : "Not committed yet") : ""].filter(Boolean).join(" ");
  if (!words) return null;
  return (
    <span className="flex min-w-0 items-center gap-1.5" data-testid="change-byline" title={named.map((x) => `${x.short} ${x.subject}\n${commitByline(x)}`).join("\n\n")}>
      <span className="min-w-0 truncate text-muted">{words}</span>
      {who.agents.length > 0 && <span className="rv-badge rv-badge-agent shrink-0">with {who.agents.join(", ")}</span>}
    </span>
  );
}

function ChangeBar({ doc, r, index }: { doc: Doc; r: DocReview; index: number }) {
  const c = r.changes[index]!;
  const reason = useRejectReason((s) => s.byDoc[doc.id] ?? "");
  const inBanner = useProposals((s) => s.status[doc.path ?? ""]?.state === "unapproved") && hasOutsideText(c);
  return (
    <div className="mx-3 mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-line bg-panel px-3 py-1 text-[12.5px]" data-testid="change-bar">
      <span className="shrink-0 text-fg">
        Change {index + 1} of {r.changes.length}
      </span>
      <span className={`rv-badge rv-badge-${originClass(c)}`} title={`${originHint(c)}\n${c.id} · ${c.kind}`} data-testid="change-origin">
        {originLabel(c)}
      </span>
      {r.audit && <Byline c={c} audit={r.audit} />}
      <span className="ml-auto flex shrink-0 items-center gap-1">
        <button className="rounded px-2 py-0.5 hover:bg-hover" aria-label="Previous change" title={`Previous change${keyHint("change_prev")}`} onClick={() => revealChange(doc.id, stepChange(doc.id, -1))}>
          ‹
        </button>
        <button className="rounded px-2 py-0.5 hover:bg-hover" aria-label="Next change" title={`Next change${keyHint("change_next")}`} onClick={() => revealChange(doc.id, stepChange(doc.id, 1))}>
          ›
        </button>
        {inBanner ? (
          <span className="text-[11.5px] text-muted" data-testid="change-in-banner" title={DECIDE_IN_BANNER}>
            Approve or revert in the banner above
          </span>
        ) : (
          <>
            <button className="rounded bg-primary px-2 py-0.5 text-primary-fg" data-testid="change-accept" title={`Accept${keyHint("change_accept")}`} onClick={() => accept(doc.id, c.id)}>
              Accept
            </button>
            <button className={button} data-testid="change-reject" title={`${r.audit ? "Reject: reverts the text and commits it when the file matches the last commit" : "Reject: put the earlier text back"}${keyHint("change_reject")}`} onClick={() => void reject(doc.id, c.id)}>
              Reject
            </button>
          </>
        )}
        <button className="rounded px-1.5 py-0.5 text-muted hover:bg-hover" aria-label="Close the change bar" title="Close" onClick={() => focusChange(doc.id, null)}>
          ×
        </button>
      </span>
      {r.audit && (
        <input
          value={reason}
          onChange={(e) => setRejectReason(doc.id, e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) void reject(doc.id, c.id);
          }}
          placeholder="Reason for rejecting (optional)"
          aria-label="Reason for rejecting"
          data-testid="change-reason"
          title="Goes into the commit message: Rejected in AMark: <reason>"
          className="mb-0.5 w-full rounded border border-control bg-bg px-2 py-0.5 text-[12px] outline-none focus:border-accent"
        />
      )}
    </div>
  );
}

/** The newest "Undo" of a document, and how many earlier ones wait behind it (see `undo.ts`). */
function UndoBar({ docId }: { docId: string }) {
  const offers = useUndo((s) => s.byDoc[docId]);
  const offer = offers?.at(-1);
  const earlier = (offers?.length ?? 1) - 1;
  return (
    <div role="status" aria-live="polite">
      {offer && (
        <div className="mx-3 mt-2 flex items-center gap-2 rounded-lg border border-line bg-panel px-3 py-1 text-[12.5px]" data-testid="undo-bar" title={UNDO_LIFETIME}>
          <span className="min-w-0 flex-1 text-fg">
            {offer.message}
            {earlier > 0 && <span className="text-muted" data-testid="undo-earlier">{` · ${earlier} earlier`}</span>}
          </span>
          <span className="hidden shrink-0 text-[11.5px] text-faint sm:inline">until you close the document</span>
          <button className={button} data-testid="undo-run" title={UNDO_LIFETIME} onClick={() => runUndo(docId)}>
            Undo
          </button>
          <button className="rounded px-1.5 py-0.5 text-muted hover:bg-hover" aria-label="Dismiss" title="Dismiss (this action can no longer be undone here)" onClick={() => dismissUndo(docId, offer.id)}>
            ×
          </button>
        </div>
      )}
    </div>
  );
}

/** Conflict card, deleted-file banner, the focused-change bar and Undo, shown above the editor. */
export function DocBanners({ doc }: { doc: Doc }) {
  const r = useReview((s) => s.byDoc[doc.id]);
  const idx = r?.focusedId ? r.changes.findIndex((c) => c.id === r.focusedId) : -1;
  return (
    <>
      {r?.missing && (
        <div className="mx-3 mt-2 flex items-center gap-2 rounded-lg border border-line bg-panel px-3 py-1.5 text-[12.5px]" data-testid="missing-banner">
          <span className="text-fg">This file was deleted or moved on disk.</span>
          <span className="text-muted">Your text stays here; saving writes it back to the original path.</span>
          <button className={`ml-auto ${button}`} onClick={() => void useDocuments.getState().flush(doc.id)}>
            Save again
          </button>
        </div>
      )}
      {r?.conflict && <ConflictCard doc={doc} r={r} />}
      {r && idx >= 0 && <ChangeBar doc={doc} r={r} index={idx} />}
      <UndoBar docId={doc.id} />
    </>
  );
}
