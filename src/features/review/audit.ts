/**
 * Audit mode (M5a), the pure part: turns the commits `reviewed..HEAD` of a file (oldest first, with
 * the file's text after each) into provenance lanes, so every pending change can be attributed to
 * the commit that last touched it ("blame-like replay"), and uncommitted working-tree changes to
 * `uncommitted`. The lanes machinery is the same one that tells in-app / incoming / agent text
 * apart; commit lanes are `c:<hash>`.
 */
import { applyTextChange, lanesInit, type CommitLane, type Lane, type Lanes } from "./lanes";
import type { Attribution } from "./changes";
import type { AuditStateRaw } from "../policy/ipc";

export interface AuditCommit {
  /** Full hash, or `earlier` for the entry that stands for commits older than the listed ones. */
  hash: string;
  short: string;
  author: string;
  coauthors: string[];
  date: string;
  subject: string;
  /** A rejection AMark itself committed for the user. */
  own?: boolean;
}

export interface AuditInfo {
  root: string;
  rel: string;
  /** Full hash of HEAD at the last look. */
  head: string;
  /** The reviewed pointer (full hash). */
  reviewed: string;
  /** The file at the reviewed pointer (what the baseline was built from). */
  reviewedText: string;
  /** Commits that touched the file since the pointer, oldest first. */
  commits: AuditCommit[];
  totalCommits: number;
  /** The file at HEAD: when the file on disk equals it, a rejection can be committed. */
  headText: string;
  headMissing: boolean;
  /** Some version is not valid UTF-8: rejections stay uncommitted. */
  lossy: boolean;
}

export const EARLIER = "earlier";

export const commitLane = (hash: string): CommitLane => `c:${hash}`;

export function shortHash(h: string): string {
  return h.slice(0, 7);
}

/** Lanes of the file on disk: replay every commit after the pointer, then the working tree. */
export function replayLanes(s: Pick<AuditStateRaw, "reviewed_text" | "commits">, disk: string): Lanes {
  let lanes = lanesInit(s.reviewed_text.length);
  let prev = s.reviewed_text;
  for (const c of s.commits) {
    lanes = applyTextChange(lanes, prev, c.text, commitLane(c.hash));
    prev = c.text;
  }
  if (disk !== prev) lanes = applyTextChange(lanes, prev, disk, "uncommitted");
  return lanes;
}

/** Which commits (in `order`, oldest first) and whether the working tree wrote a range of text. */
export function attribute(lanes: Set<Lane>, order: string[]): Attribution {
  return { commits: order.filter((h) => lanes.has(commitLane(h))), uncommitted: lanes.has("uncommitted") };
}

export function auditInfoFrom(s: AuditStateRaw): AuditInfo | null {
  if (!s.head || !s.reviewed) return null;
  return {
    root: s.root,
    rel: s.rel,
    head: s.head,
    reviewed: s.reviewed,
    reviewedText: s.reviewed_text,
    commits: s.commits.map(({ text: _text, ...c }) => {
      void _text;
      return c;
    }),
    totalCommits: s.total_commits,
    headText: s.head_text,
    headMissing: s.head_missing,
    lossy: s.lossy,
  };
}

/** One line: "Ann, Bob, with Claude". AMark's own rejections say that they are. */
export function commitByline(c: Pick<AuditCommit, "author" | "coauthors" | "own">): string {
  if (c.own) return "Your rejection in AMark";
  const co = c.coauthors.filter((n) => n && n !== c.author);
  return co.length ? `${c.author}, with ${co.join(", ")}` : c.author;
}

/** Why a rejection cannot be committed on its own (`null` = it can). */
export function commitRejectBlocker(a: AuditInfo, text: string, disk: string): string | null {
  if (a.lossy) return "the file is not valid UTF-8";
  if (a.headMissing) return "the file is not tracked at HEAD";
  if (text !== disk) return "the editor has text that is not saved yet";
  if (disk !== a.headText) return "the file has uncommitted changes";
  return null;
}
