/**
 * What stands above the document: at most three bars.
 * 1. Notices: one shown, the rest counted ("+1 notice").
 * 2. The review bar while a review is open, otherwise the formatting bar; with the file's mode bar
 *    (audit, propose) on top of it as one group. A mode says how the whole review works, so it is
 *    part of this bar and never hidden behind a notice. A propose file with only proposals to decide
 *    has the propose bar alone. Reading an old version, the version's own bar is this one.
 * 3. Find and replace, while it is open.
 */
import { useEffect, useState } from "react";
import { useDocuments } from "../../stores/documents";
import { FindPanel } from "../find/FindPanel";
import { usePolicy } from "../policy/store";
import { AuditBar, ProposeBar } from "../review/ModeBars";
import { ReviewOptions, useOptionsAsked } from "../review/ReviewOptions";
import { ReviewBar } from "../review/ReviewBar";
import { useRejectAll } from "../review/RejectAll";
import { useReviewOpen } from "../review/session";
import { useReview } from "../review/store";
import { VersionBar } from "../versions/VersionBar";
import { useVersions } from "../versions/store";
import { FormattingBar } from "../workspace/FormattingBar";
import { NoticeBar } from "./NoticeBar";
import { useModeBar } from "./notices";

export function DocBars() {
  const doc = useDocuments((s) => s.docs.find((d) => d.id === s.activeId));
  const reviewing = useReviewOpen(doc?.id);
  const viewing = useVersions((s) => !!doc && !!s.viewing[doc.id]);
  const proposing = usePolicy((s) => !!doc?.path && s.byPath[doc.path]?.mode === "propose");
  const changes = useReview((s) => (doc ? (s.byDoc[doc.id]?.changes.length ?? 0) : 0));
  const mode = useModeBar(doc);
  const [work, setWork] = useState<HTMLDivElement | null>(null);
  const asked = useOptionsAsked((s) => !!doc && s.docId === doc.id);
  // Asked for and then taken away (focus mode, another document): not opened again later by itself.
  useEffect(() => () => useOptionsAsked.setState({ docId: null }), [doc?.id]);
  // Review options asked for from the menu offer Reject all… as the bar's own do, with the same confirmation.
  const rejectAll = useRejectAll(doc);
  const onlyProposals = reviewing && proposing && !changes;
  return (
    <div className="flex shrink-0 flex-col" data-testid="doc-bars">
      {doc && <NoticeBar doc={doc} />}
      {doc && viewing && <VersionBar doc={doc} />}
      {doc && !viewing && (
        <div ref={setWork} tabIndex={-1} className="flex shrink-0 flex-col outline-none" data-testid="work-bar" data-mode={mode ?? undefined}>
          {mode === "audit" && <AuditBar doc={doc} />}
          {mode === "propose" && <ProposeBar doc={doc} />}
          {onlyProposals ? null : reviewing ? <ReviewBar doc={doc} /> : <FormattingBar doc={doc} />}
        </div>
      )}
      {doc && asked && work && <ReviewOptions doc={doc} anchor={work} onClose={() => useOptionsAsked.setState({ docId: null })} onRejectAll={rejectAll.ask} />}
      {rejectAll.dialog}
      <FindPanel />
    </div>
  );
}
