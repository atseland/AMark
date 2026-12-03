import { statusDetail, type StatusView } from "./status";
import "./citations.css";

const LABEL: Record<StatusView["status"], string> = { pending: "checking", verified: "verified", missing: "missing", changed: "changed", gone: "gone", unknown: "unknown" };

/** The status glyph with its word, as the editors' marks show it. */
export function StatusMark({ view }: { view: StatusView }) {
  return (
    <span className={`inline-flex items-center gap-1 text-[11px] text-muted amark-cite-${view.status}`} title={statusDetail(view)} data-testid="cite-status" data-status={view.status}>
      <span aria-hidden className="amark-cite-glyph" />
      {LABEL[view.status]}
      {view.status === "verified" && view.pageChanged && <span className="text-faint">· page changed</span>}
    </span>
  );
}
