/** What the active document has open: the number on the title bar's margin switch, and whether the margin has anything to show. */
import { useEffect, useMemo, useRef } from "react";
import { useDocuments, type Doc } from "../../stores/documents";
import { pendingCount } from "../chat/queue";
import { useChat } from "../chat/store";
import { useLayout } from "../../stores/layout";
import { hasMarker } from "../comments/markerGrammar";
import { parseComments } from "../comments/markers";
import { useComments } from "../comments/store";
import { useProposals } from "../proposals/store";
import { useReview, type DocReview } from "../review/store";
import { useVersions } from "../versions/store";
import { fromOthers } from "../review/openRule";
import { useReviewOpen } from "../review/session";

export interface OpenItems {
  /** Pending changes against the review baseline. */
  changes: number;
  /** Comment threads in the text. */
  comments: number;
  /** Proposals that wait for an answer. */
  proposals: number;
  total: number;
}

export function commentCount(text: string): number {
  return hasMarker(text) ? parseComments(text).length : 0;
}

/** Changes somebody else made: what the margin opens by itself for. What the user types does not. */
export { fromOthers };

export function openItems(review: DocReview | undefined, comments: number, proposals: number): OpenItems {
  const changes = review?.changes.length ?? 0;
  return { changes, comments, proposals, total: changes + comments + proposals };
}

export function useOpenItems(doc: Doc | undefined): OpenItems {
  const review = useReview((s) => (doc ? s.byDoc[doc.id] : undefined));
  const comments = useMemo(() => (doc ? commentCount(doc.text) : 0), [doc?.text]); // eslint-disable-line react-hooks/exhaustive-deps
  const proposals = useProposals((s) => (doc?.path ? s.open.filter((p) => p.path === doc.path).length : 0));
  return openItems(review, comments, proposals);
}

/**
 * Tells the layout whether the margin has something to show (`margin: "auto"`). It opens for what
 * others did and what is there to answer: changes from the agent or from outside, comments,
 * proposals, a comment being written, a request of the agent that waits. Once open for a document it stays while anything is open
 * there, so that deciding one change does not move the page under the next.
 */
export function useMarginContent(): void {
  const doc = useDocuments((s) => s.docs.find((d) => d.id === s.activeId));
  const items = useOpenItems(doc);
  const review = useReview((s) => (doc ? s.byDoc[doc.id] : undefined));
  const showCards = useComments((s) => s.showCards);
  const composing = useComments((s) => !!doc && s.composer?.docId === doc.id);
  const reviewing = useReviewOpen(doc?.id);
  const viewing = useVersions((s) => !!doc && !!s.viewing[doc.id]);
  const asks = !!review && (reviewing || fromOthers(review.changes) || review.auditProblem !== null || review.conflict !== null);
  // A request stands at the top of the lane (`chat/placement.ts`).
  const requested = useChat((s) => pendingCount(s.pending) > 0);
  const important = composing || viewing || asks || requested || items.proposals > 0 || (showCards && items.comments > 0);
  const opened = useRef(new Set<string>());
  const content = !!doc && (important || (opened.current.has(doc.id) && items.total > 0));
  useEffect(() => {
    if (doc) {
      if (content) opened.current.add(doc.id);
      else opened.current.delete(doc.id);
    }
    useLayout.getState().setContent(content);
  }, [doc?.id, content]); // eslint-disable-line react-hooks/exhaustive-deps
}
