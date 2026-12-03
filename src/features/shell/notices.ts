/** Which notices a document has above it, the most pressing first (docs/design/m9/SPEC.md, "at most three bars"). */
import type { Doc } from "../../stores/documents";
import { usePolicy } from "../policy/store";
import { useProposals } from "../proposals/store";
import { useReviewOpen } from "../review/session";
import { useReview } from "../review/store";

/**
 * Notices: what has to be answered or known. The audit and propose bars are not notices: they say
 * how the file works, and stand with the review bar as the second bar (`DocBars`), so that a notice
 * never hides them behind "+1 notice".
 */
export type NoticeId = "conflict" | "policy" | "outside" | "missing";

export const NOTICE_NAMES: Record<NoticeId, string> = {
  conflict: "Conflicting outside change",
  policy: "The agent policy file is broken",
  outside: "Changed outside AMark — not approved",
  missing: "The file was deleted or moved",
};

export function noticeIds(o: { conflict: boolean; policy: boolean; outside: boolean; missing: boolean }): NoticeId[] {
  const on = {
    // With the file also unapproved, that notice says to settle the conflict first (it waits for it).
    conflict: o.conflict && !o.outside,
    policy: o.policy,
    outside: o.outside,
    missing: o.missing,
  };
  return (Object.keys(on) as NoticeId[]).filter((id) => on[id]);
}

export function useNotices(doc: Doc | undefined): NoticeId[] {
  const conflict = useReview((s) => !!doc && !!s.byDoc[doc.id]?.conflict);
  const missing = useReview((s) => !!doc && !!s.byDoc[doc.id]?.missing);
  const outside = useProposals((s) => !!doc?.path && s.status[doc.path]?.state === "unapproved");
  const policy = usePolicy((s) => {
    const info = doc?.path ? s.byPath[doc.path] : undefined;
    return !!info?.policy_error && !!info.policy_file;
  });
  return noticeIds({ conflict, policy, outside, missing });
}

export function useNoticeCount(doc: Doc | undefined): number {
  return useNotices(doc).length;
}

/**
 * The mode bar of a file, if it has one on screen: the audit bar while there are commits to review,
 * the propose bar while a review is open. It stands right above the review (or formatting) bar.
 */
export function useModeBar(doc: Doc | undefined): "audit" | "propose" | null {
  const audit = useReview((s) => !!doc && (s.byDoc[doc.id]?.audit?.totalCommits ?? 0) > 0);
  const reviewing = useReviewOpen(doc?.id);
  const propose = usePolicy((s) => !!doc?.path && s.byPath[doc.path]?.mode === "propose");
  if (audit) return "audit";
  return propose && reviewing ? "propose" : null;
}
