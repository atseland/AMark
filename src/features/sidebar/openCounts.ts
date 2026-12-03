/** What is open in each file of the tree: the number beside it, and what it is made of. Pure but for the hook. */
import { useDocuments } from "../../stores/documents";
import { commentCount } from "../margin/items";
import { newCommitsLabel, usePolicy } from "../policy/store";
import { folderCounts, useProposals } from "../proposals/store";
import { useFolder } from "../../stores/folder";
import { useReview } from "../review/store";
import { isInside } from "../../lib/paths";

export interface FileOpen {
  /** Pending changes and comments, of a file that is open here. */
  changes: number;
  comments: number;
  proposals: number;
  /** Commits of an audit file since it was last reviewed. */
  commits: number;
  /** The file on disk is not the text that was approved. */
  unapproved: boolean;
}

export const NOTHING: FileOpen = { changes: 0, comments: 0, proposals: 0, commits: 0, unapproved: false };

/**
 * The open items of a file. Of an open file the review knows its changes (an audit file's commits and
 * outside text are among them); of a closed one the commits and the missing approval are counted.
 */
export function openCount(o: FileOpen): number {
  const known = o.changes + o.comments;
  return o.proposals + (o.changes ? known : known + o.commits + (o.unapproved ? 1 : 0));
}

const many = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export function openWords(o: FileOpen): string {
  const parts = [
    o.changes ? many(o.changes, "change") : "",
    o.comments ? many(o.comments, "comment") : "",
    o.proposals ? `${many(o.proposals, "proposal")} waiting` : "",
    o.unapproved ? "changed outside AMark" : "",
    o.commits ? newCommitsLabel(o.commits) : "",
  ].filter(Boolean);
  return parts.join(", ");
}

/**
 * The open items below a folder, summed over the files the tree knows something about (`known`), so
 * that a closed folder still shows that something waits inside it.
 */
export function folderOpenCount(dir: string, known: Iterable<string>, of: (path: string) => FileOpen): number {
  let n = 0;
  for (const p of new Set(known)) if (isInside(dir, p) && p !== dir) n += openCount(of(p));
  return n;
}

/** Every path `useOpenFiles` can say something about. */
export function useKnownPaths(): string[] {
  const docs = useDocuments((s) => s.docs);
  const proposals = useProposals((s) => s.open);
  const unapproved = useProposals((s) => s.unapproved);
  const statuses = useProposals((s) => s.status);
  const commits = usePolicy((s) => s.auditCounts);
  const folder = useFolder((s) => s.folder);
  return [
    ...docs.flatMap((d) => (d.kind === "file" && d.path ? [d.path] : [])),
    ...Object.keys(folderCounts(proposals, folder)),
    ...Object.keys(commits),
    ...Object.keys(unapproved),
    ...Object.keys(statuses),
  ];
}

export function useOpenFiles(): (path: string) => FileOpen {
  const docs = useDocuments((s) => s.docs);
  const reviews = useReview((s) => s.byDoc);
  const proposals = useProposals((s) => s.open);
  const unapproved = useProposals((s) => s.unapproved);
  const statuses = useProposals((s) => s.status);
  const commits = usePolicy((s) => s.auditCounts);
  const folder = useFolder((s) => s.folder);
  const byFile = folderCounts(proposals, folder);
  const open = new Map(docs.flatMap((d) => (d.kind === "file" && d.path ? [[d.path, d] as const] : [])));
  return (path) => {
    const doc = open.get(path);
    return {
      changes: doc ? (reviews[doc.id]?.changes.length ?? 0) : 0,
      comments: doc ? commentCount(doc.text) : 0,
      proposals: byFile[path] ?? 0,
      commits: commits[path] ?? 0,
      unapproved: !!unapproved[path] || statuses[path]?.state === "unapproved",
    };
  };
}
