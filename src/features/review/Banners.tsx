import { useDocuments, type Doc } from "../../stores/documents";
import { useLayout } from "../../stores/layout";
import { CONFLICT_ID } from "./items";
import { selectItem } from "./session";
import { useReview } from "./store";
import { dismissUndo, runUndo, UNDO_LIFETIME, useUndo } from "./undo";
import { useVersions } from "../versions/store";

const button = "rounded border border-control px-2 py-0.5 hover:bg-hover";

/** A conflict is settled on its card in the margin (board A9); this says so, and takes the user there. */
export function ConflictNotice({ doc }: { doc: Doc }) {
  const conflict = useReview((s) => s.byDoc[doc.id]?.conflict);
  if (!conflict) return null;
  return (
    <div className="mx-3 mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-danger bg-bg px-3 py-1.5 text-[12.5px]" data-testid="conflict-notice" role="group" aria-label="Conflicting outside change">
      <span className="font-medium text-fg">Conflicting outside change</span>
      <span className="text-muted">This file changed outside AMark, in the same place as your edits. Choose a version on the card in the margin.</span>
      <button
        type="button"
        className={`ml-auto ${button}`}
        onClick={() => {
          useLayout.getState().setVisible("margin", true);
          selectItem(doc.id, CONFLICT_ID);
        }}
      >
        Show the conflict
      </button>
    </div>
  );
}

/** The newest "Undo" of a document, and how many earlier ones wait behind it (see `undo.ts`). Drawn with the toasts. */
export function UndoBar({ docId }: { docId: string }) {
  const offers = useUndo((s) => s.byDoc[docId]);
  const offer = offers?.at(-1);
  const reading = useVersions((s) => !!s.viewing[docId]);
  const earlier = (offers?.length ?? 1) - 1;
  return (
    <div role="status" aria-live="polite" className="flex max-w-full justify-end empty:sr-only">
      {offer && (
        <div className="pointer-events-auto flex max-w-[min(30rem,100%)] items-center gap-2 rounded-md border border-line bg-card py-1 pr-1.5 pl-3 text-[12.5px] shadow-lg" data-testid="undo-bar" title={UNDO_LIFETIME}>
          <span className="min-w-0 flex-1 text-fg">
            {offer.message}
            {earlier > 0 && <span className="text-muted" data-testid="undo-earlier">{` · ${earlier} earlier`}</span>}
          </span>
          <span className="hidden shrink-0 text-[12px] text-faint sm:inline">until you close the document</span>
          <button className={`${button} disabled:opacity-40`} data-testid="undo-run" disabled={reading} title={reading ? "Go back to the document (Esc) to undo" : UNDO_LIFETIME} onClick={() => runUndo(docId)}>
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

export function MissingBanner({ doc }: { doc: Doc }) {
  const missing = useReview((s) => s.byDoc[doc.id]?.missing);
  if (!missing) return null;
  return (
    <div className="mx-3 mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-line bg-bg px-3 py-1.5 text-[12.5px]" data-testid="missing-banner" role="alert">
      <span className="text-fg">This file was deleted or moved on disk.</span>
      <span className="text-muted">Your text stays here; saving writes it back to the original path.</span>
      <button className={`ml-auto ${button}`} onClick={() => void useDocuments.getState().flush(doc.id)}>
        Save again
      </button>
    </div>
  );
}
