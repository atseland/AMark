/**
 * The mark on the title bar's margin switch: what waits for the user in the margin and behind it,
 * also while the margin is a strip.
 * "Waiting for you" when an agent or another program needs a decision: proposals, files changed
 * outside AMark that are not approved, conflicts, citations that do not hold. Pending changes alone
 * are a plain count.
 */
import { useDocuments } from "../../stores/documents";
import { useFolder } from "../../stores/folder";
import { usePanelBadges, type PanelBadge } from "../../stores/panelBadges";
import { folderCounts, useProposals } from "../proposals/store";
import { useReview } from "../review/store";
import { ensureStatuses, needsAttention, statusOf, useSources } from "../sources/status";
import { citationsOf, useCitations } from "../sources/store";

export interface Waiting {
  /** Changes of the active document. */
  changes: number;
  proposals: number;
  /** How many of the proposals are for the active document (the ones the margin lists). */
  proposalsHere: number;
  /** Files changed outside AMark and not approved. */
  unapproved: number;
  conflicts: number;
  /** Citations of the active document that are missing, changed or gone. */
  citations: number;
}

const some = (n: number, one: string, many: string) => (n ? `${n} ${n === 1 ? one : many}` : "");

/** The switch counts proposals in the whole folder, the margin this file's: say how they split. */
export function proposalsWords(total: number, here: number): string {
  const all = some(total, "proposal", "proposals");
  const elsewhere = total - here;
  if (!all || elsewhere <= 0) return all;
  if (here === 0) return `${all} in other files`;
  return `${all} (${here} in this file, ${elsewhere} in other files)`;
}

export function marginBadge(w: Waiting): PanelBadge {
  const waiting = w.proposals + w.unapproved + w.conflicts + w.citations;
  const needs = [
    proposalsWords(w.proposals, w.proposalsHere),
    some(w.conflicts, "conflict", "conflicts"),
    some(w.unapproved, "file changed outside AMark", "files changed outside AMark"),
    some(w.citations, "citation that needs attention", "citations that need attention"),
  ]
    .filter(Boolean)
    .join(", ");
  const changes = some(w.changes, "change to review", "changes to review");
  const label = waiting ? `Waiting for you: ${needs}${changes ? `; ${changes}` : ""}` : changes;
  return { count: w.changes + waiting, waiting: waiting > 0, label };
}

export function waitingNow(): Waiting {
  const docs = useDocuments.getState();
  const active = docs.docs.find((d) => d.id === docs.activeId);
  const review = useReview.getState().byDoc;
  const proposals = useProposals.getState();
  const counts = folderCounts(proposals.open, useFolder.getState().folder);
  if (active?.path && counts[active.path] === undefined) {
    const own = proposals.open.filter((p) => p.path === active.path).length;
    if (own) counts[active.path] = own;
  }
  const unapproved = new Set([...Object.values(proposals.status), ...Object.values(proposals.unapproved)].filter((s) => s.state === "unapproved").map((s) => s.path));
  const sources = useSources.getState();
  return {
    changes: active ? (review[active.id]?.changes.length ?? 0) : 0,
    proposals: Object.values(counts).reduce((n, c) => n + c, 0),
    proposalsHere: active?.path ? (counts[active.path] ?? 0) : 0,
    unapproved: unapproved.size,
    conflicts: docs.docs.filter((d) => review[d.id]?.conflict).length,
    citations: citationsOf(active?.id).filter((c) => needsAttention(statusOf(sources, c).status)).length,
  };
}

export function startMarginBadge(): () => void {
  const publish = () => usePanelBadges.getState().set("margin", marginBadge(waitingNow()));
  // Quote checks are otherwise only asked for while something shows them.
  let asked = "";
  const check = () => {
    const list = citationsOf(useDocuments.getState().activeId);
    const key = `${useSources.getState().generation}\u0000${list.map((c) => `${c.source_id} ${c.quote}`).join("\u0000")}`;
    if (key === asked) return;
    asked = key;
    void ensureStatuses(list);
  };
  const changed = () => {
    check();
    publish();
  };
  const offs = [useDocuments, useReview, useProposals, useFolder, useCitations, useSources].map((s) => s.subscribe(changed));
  changed();
  return () => {
    offs.forEach((off) => off());
    usePanelBadges.getState().clear("margin");
  };
}
