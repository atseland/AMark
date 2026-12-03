/**
 * The review bar (boards A3, A13, A4), in the formatting bar's place while a review is open: where
 * the review is (n / N), the ways through it, who wrote what, how far it has come, the two things
 * that decide it all, what it compares with (Review options), and the last action with Undo.
 */
import { useEffect, useState } from "react";
import { formatKey, mainKey } from "../../app/keymap";
import { Icon } from "../../components/Icon";
import { below, useElementWidth } from "../../components/useElementWidth";
import type { Doc } from "../../stores/documents";
import { useLayout } from "../../stores/layout";
import { useFilesView } from "../sidebar/filesView";
import { acceptEverything, changeWord } from "./decide";
import { Confirm, HELD_WHY, useRejectAll } from "./RejectAll";
import type { Letter } from "./ledger";
import { fromOthers } from "./openRule";
import { revealItem } from "./reveal";
import { baselineShort, ReviewOptions } from "./ReviewOptions";
import { decidableItems, leaveReview, positionOf, selectItem, stepTarget, tallyOf, useSelectedId, useSession } from "./session";
import { recompute } from "./service";
import { useReview } from "./store";
import { letterClass, LETTER_WORDS } from "./titles";
import { useWaitingFiles } from "./toReview";
import { dismissUndo, runUndo, UNDO_LIFETIME, useUndo, useUndoInBar } from "./undo";

/** Selects (and shows) the next or previous undecided item. */
export function stepItem(docId: string, dir: 1 | -1): boolean {
  recompute(docId);
  const s = useSession.getState().byDoc[docId];
  const r = useReview.getState().byDoc[docId];
  const next = stepTarget(s?.items ?? [], s?.picked ?? r?.focusedId ?? null, dir);
  if (!next) return false;
  selectItem(docId, next.id);
  revealItem(docId, next);
  return true;
}

function Tags({ doc }: { doc: Doc }) {
  const session = useSession((s) => s.byDoc[doc.id]);
  const selected = useSelectedId(doc.id);
  const items = session?.items ?? [];
  const comments = items.filter((i) => i.kind === "comment");
  // Each button goes to the next open item of its author, so it counts those: a decided item has no
  // place to go to (the meter counts what was decided).
  const open = (letter: Letter) => items.filter((i) => i.kind !== "comment" && i.entry.letter === letter).length;
  const go = (letter: Letter) => {
    const list = items.filter((i) => i.entry.letter === letter);
    const at = list.findIndex((i) => i.id === selected);
    const next = list[(at + 1) % list.length];
    if (!next) return;
    selectItem(doc.id, next.id);
    revealItem(doc.id, next);
  };
  const tag = (letter: "A" | "Y" | "O" | "P" | "C", n: number) => {
    if (!n) return null;
    const who = letter === "C" ? `${n} ${n === 1 ? "comment" : "comments"}` : letter === "P" ? `${n} open ${n === 1 ? "proposal" : "proposals"}` : `${n} open ${n === 1 ? "change" : "changes"} by ${LETTER_WORDS[letter] === "You" ? "you" : LETTER_WORDS[letter] === "Agent" ? "the agent" : "others, outside AMark"}`;
    const cls = letter === "P" ? "proposal" : letterClass(letter);
    return (
      <button key={letter} type="button" className={`am-tag am-tag-btn am-tag-${cls}`} data-testid={`bar-count-${letter}`} aria-label={`${who}: go to the next`} title={who} onClick={() => go(letter)}>
        {letter} {n}
      </button>
    );
  };
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      {tag("A", open("A"))}
      {tag("Y", open("Y"))}
      {tag("O", open("O"))}
      {tag("P", open("P"))}
      {tag("C", comments.length)}
    </span>
  );
}

function LastAction({ docId }: { docId: string }) {
  const offers = useUndo((s) => s.byDoc[docId]);
  const offer = offers?.at(-1);
  // The bar holds the Undo while it is on screen; the toast stands back meanwhile.
  useEffect(() => {
    useUndoInBar.setState((s) => ({ n: s.n + 1 }));
    return () => useUndoInBar.setState((s) => ({ n: s.n - 1 }));
  }, []);
  return (
    <div role="status" aria-live="polite" className="ml-auto flex min-w-0 items-center gap-2 empty:sr-only">
      {offer && (
        <span className="flex min-w-0 items-center gap-2" data-testid="undo-bar" title={UNDO_LIFETIME}>
          <span className="min-w-0 truncate text-faint">{offer.message}</span>
          <button type="button" className="am-btn !h-7" data-testid="undo-run" title={UNDO_LIFETIME} onClick={() => runUndo(docId)}>
            Undo
          </button>
          <button type="button" className="am-btn am-btn-icon am-btn-quiet !h-7" aria-label="Dismiss" title="Dismiss (this action can no longer be undone here)" onClick={() => dismissUndo(docId, offer.id)}>
            <Icon name="close" size={11} />
          </button>
        </span>
      )}
    </div>
  );
}

export function ReviewBar({ doc }: { doc: Doc }) {
  const [bar, width] = useElementWidth<HTMLDivElement>();
  // At 1280 the bar is 788 px wide: it keeps what decides, and the rest goes under More (board A4).
  const narrow = below(width, 800);
  const r = useReview((s) => s.byDoc[doc.id]);
  const session = useSession((s) => s.byDoc[doc.id]);
  const selected = useSelectedId(doc.id);
  const files = useWaitingFiles();
  const filesTab = useLayout((s) => s.sidebarTab === "files");
  const manyFiles = useFilesView((s) => s.view === "review") && filesTab && files.length > 0;
  const { held, ask: rejectAll, dialog: rejectDialog } = useRejectAll(doc);
  const [options, setOptions] = useState<HTMLElement | null>(null);
  const [asking, setAsking] = useState(false);
  if (!r || !session) return null;
  const t = tallyOf(session);
  const { at, total } = positionOf(session, selected);
  const changes = r.changes.length;
  const heldWhy = held ? HELD_WHY : undefined;
  const own = !fromOthers(r.changes) && !r.conflict && !session.items.some((i) => i.kind === "proposal");
  const file = files.findIndex((f) => f.path === doc.path);
  // What the bar shows is what is accepted: a change that arrives meanwhile stays to review.
  const acceptAll = () => (r.audit ? setAsking(true) : acceptEverything(doc.id, r.changes.map((c) => c.id)));
  const steps = decidableItems(session.items).length;
  return (
    <div ref={bar} className="flex min-h-10 shrink-0 flex-wrap items-center gap-2 border-b border-line bg-app px-3 py-1.5 text-[12px]" data-testid="review-bar" role="toolbar" aria-label="Review">
      {manyFiles && file >= 0 && (
        <>
          <b className="shrink-0 tabular-nums" data-testid="bar-file">
            File {file + 1} / {files.length}
          </b>
          <span aria-hidden className="h-[18px] w-px bg-line" />
        </>
      )}
      {/* With nothing chosen yet, the count alone ("10 items"): "– / 10" read as a broken number. */}
      <b
        className="shrink-0 tabular-nums"
        data-testid="bar-position"
        aria-label={at ? `Item ${at} of ${total}` : `${total} ${total === 1 ? "item" : "items"} to review, none selected`}
        title={at ? undefined : `${formatKey(mainKey("change_next"))} goes to the first`}
      >
        {at ? `${at} / ${total}` : `${total} ${total === 1 ? "item" : "items"}`}
      </b>
      <button type="button" className="am-btn am-btn-icon" aria-label="Previous change" title={`Previous change (${formatKey(mainKey("change_prev"))})`} disabled={!steps} onClick={() => stepItem(doc.id, -1)}>
        <Icon name="chevronUp" size={14} />
      </button>
      <button type="button" className="am-btn am-btn-icon" aria-label="Next change" title={`Next change (${formatKey(mainKey("change_next"))})`} disabled={!steps} onClick={() => stepItem(doc.id, 1)}>
        <Icon name="chevronDown" size={14} />
      </button>
      {!manyFiles && <Tags doc={doc} />}
      {!narrow && (
        <>
          <span aria-hidden className="h-[18px] w-px bg-line" />
          <span className="flex shrink-0 items-center gap-2">
            <b data-testid="bar-decided">
              {t.decided} of {t.total} decided
            </b>
            <span className="am-meter w-[70px]" role="progressbar" aria-label="Decided" aria-valuemin={0} aria-valuemax={t.total} aria-valuenow={t.decided}>
              <i style={{ width: `${t.total ? Math.round((100 * t.decided) / t.total) : 0}%` }} />
            </span>
          </span>
        </>
      )}
      {changes > 0 && (
        <button type="button" className={`am-btn ${narrow ? "ml-auto" : "am-btn-primary"}`} data-testid="accept-all" disabled={held} title={heldWhy ?? "Accept every pending change of this file (proposals and conflicts are decided on their cards)"} onClick={acceptAll}>
          {narrow ? "Accept all" : manyFiles ? `Accept all in file (${changes})` : `Accept remaining ${changes}`}
        </button>
      )}
      {!narrow && !manyFiles && rejectAll && (
        <button type="button" className="am-btn" data-testid="reject-all-bar" onClick={rejectAll}>
          Reject all
        </button>
      )}
      <button
        type="button"
        className={`am-btn ${narrow && !changes ? "ml-auto" : ""}`}
        data-testid="review-options-button"
        aria-haspopup="dialog"
        aria-expanded={options !== null}
        aria-label={narrow ? `More: review options, ${baselineShort(r.origin)}` : `${baselineShort(r.origin)}: review options`}
        onClick={(e) => {
          const el = e.currentTarget;
          setOptions((o) => (o ? null : el));
        }}
      >
        {narrow ? "More" : baselineShort(r.origin)}
      </button>
      {own && (
        <button type="button" className="am-btn am-btn-quiet" data-testid="review-leave" title="Close the review: only your own changes are pending" onClick={() => leaveReview(doc.id)}>
          Back to writing
        </button>
      )}
      {!narrow && <LastAction docId={doc.id} />}
      {held && (
        <span className="basis-full text-faint" data-testid="bulk-held">
          {heldWhy}
        </span>
      )}
      {options && <ReviewOptions doc={doc} anchor={options} onClose={() => setOptions(null)} onRejectAll={rejectAll} />}
      {rejectDialog}
      {asking && (
        <Confirm
          testId="accept-all-confirm"
          title={`Accept ${changeWord(changes)}?`}
          text={`Accept ${changes === 1 ? "this change" : `all ${changes} changes`} and mark everything committed as reviewed? AMark cannot move that mark back.`}
          confirm={`Accept ${changeWord(changes)}`}
          onCancel={() => setAsking(false)}
          onConfirm={() => {
            setAsking(false);
            acceptEverything(doc.id);
          }}
        />
      )}
    </div>
  );
}
