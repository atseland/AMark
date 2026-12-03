/** The extra bar of an audit file (board A11) and of a propose file (board A9). */
import { errorMessage } from "../../lib/ipc";
import type { Doc } from "../../stores/documents";
import { useUi } from "../../stores/ui";
import { usePolicy } from "../policy/store";
import { EARLIER } from "./audit";
import { markReviewed } from "./auditService";
import { tallyOf, useSession } from "./session";
import { useReview } from "./store";

const bar = "flex min-h-10 shrink-0 flex-wrap items-center gap-2 border-b border-line bg-app px-3 py-1.5 text-[12px]";

export function AuditBar({ doc }: { doc: Doc }) {
  const audit = useReview((s) => s.byDoc[doc.id]?.audit);
  if (!audit) return null;
  const n = audit.totalCommits;
  const authors = [...new Set(audit.commits.filter((c) => c.hash !== EARLIER && !c.own).flatMap((c) => [c.author, ...c.coauthors]))];
  const fail = (e: unknown) => useUi.getState().notify(errorMessage(e), "error");
  return (
    <div className={bar} role="group" aria-label="Audit mode" data-testid="audit-bar">
      <span className="am-tag" aria-hidden>
        A
      </span>
      <b>Audit mode</b>
      <span className="min-w-0 text-faint" data-testid="audit-header">
        {n === 0 ? "No new commits since you last reviewed." : `${n} new commit${n === 1 ? "" : "s"} since you last reviewed`}
        {n > 0 && authors.length > 0 ? ` · ${authors.slice(0, 4).join(", ")}${authors.length > 4 ? "…" : ""}` : ""}
      </span>
      <span className="flex-1" />
      {n > 0 && (
        <button
          type="button"
          className="am-btn !h-7"
          data-testid="audit-mark-reviewed"
          title="Everything up to the last commit counts as reviewed. Changes that are not committed stay pending."
          onClick={() => void markReviewed(doc.id).then((moved) => moved && useUi.getState().notify("Everything committed is marked as reviewed."), fail)}
        >
          Mark everything committed as reviewed
        </button>
      )}
    </div>
  );
}

export function ProposeBar({ doc }: { doc: Doc }) {
  const info = usePolicy((s) => (doc.path ? s.byPath[doc.path] : undefined));
  const session = useSession((s) => s.byDoc[doc.id]);
  const t = tallyOf(session);
  const rule = info?.source === "policy" && info.rule ? `Rule: “${info.rule}” in policy.toml` : info?.source === "frontmatter" ? "Set by the document's front matter" : "Protected by default";
  return (
    <div className={bar} role="group" aria-label="Propose mode" data-testid="propose-bar">
      <span className="am-tag" aria-hidden>
        P
      </span>
      <b>Propose mode</b>
      <span className="min-w-0 text-faint">
        The file holds only approved text. {rule}
      </span>
      <span className="flex-1" />
      {t.total > 0 && (
        <b data-testid="propose-decided">
          {t.decided} of {t.total} decided
        </b>
      )}
    </div>
  );
}
