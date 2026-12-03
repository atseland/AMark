/**
 * Many files (M9, board A13): the files of the open folder that wait for the user, in one order,
 * with the way from one to the next (⌥⌘] / ⌥⌘[). Open files answer from their review; closed ones
 * from what is stored of theirs (`pending.ts`).
 */
import { useMemo } from "react";
import { create } from "zustand";
import { errorMessage, reviewIpc, type PendingRow } from "../../lib/ipc";
import { isInside } from "../../lib/paths";
import { activeDoc, useDocuments, type Doc } from "../../stores/documents";
import { useFolder } from "../../stores/folder";
import { useSettings } from "../../stores/settings";
import { useUi } from "../../stores/ui";
import { usePolicy } from "../policy/store";
import { useProposals } from "../proposals/store";
import type { Proposal, ScanEntry, ApprovalStatus } from "../proposals/ipc";
import type { Granularity } from "./changes";
import type { ReviewItem } from "./items";
import { decidable, type Tally } from "./ledger";
import { reviewIsOpen } from "./openRule";
import { reviewOfFile, type FileReview } from "./pending";
import { revealItem } from "./reveal";
import { getSession, openProposals, selectItem, stepTarget, tallyOf, useSession, type Session } from "./session";
import { useReview, type DocReview } from "./store";

export interface ReviewFile {
  path: string;
  /** As shown: relative to the folder. */
  rel: string;
  /** Its tab, when it is open. */
  docId: string | null;
  tally: Tally;
  items: ReviewItem[];
  text: string;
  /** Things to decide that are still open. */
  undecided: number;
  commits: number;
  unapproved: boolean;
  conflict: boolean;
}

export interface WaitingInput {
  folder: string | null;
  docs: readonly Doc[];
  reviews: Record<string, DocReview>;
  sessions: Record<string, Session>;
  /** Stored reviews of tracked files below the folder. */
  rows: readonly PendingRow[];
  proposals: readonly Proposal[];
  unapproved: Record<string, ScanEntry>;
  status: Record<string, ApprovalStatus>;
  commits: Record<string, number>;
  granularity: Granularity;
}

export const relativeTo = (folder: string | null, path: string): string => (folder && isInside(folder, path) ? path.slice(folder.replace(/\/+$/, "").length + 1) : path);

const closedCache = new WeakMap<PendingRow, { key: string; review: FileReview }>();

function closedReview(path: string, row: PendingRow | null, proposals: Proposal[], granularity: Granularity): FileReview {
  if (!row) return reviewOfFile(path, null, proposals, granularity, 0);
  const key = `${granularity}\u0000${proposals.map((p) => `${p.id}:${p.status}`).join(",")}`;
  const hit = closedCache.get(row);
  if (hit && hit.key === key) return hit.review;
  const review = reviewOfFile(path, row, proposals, granularity, Date.now());
  closedCache.set(row, { key, review });
  return review;
}

/** The files with something to decide, in the order of their paths. */
export function waitingFiles(o: WaitingInput): ReviewFile[] {
  const open = new Map(o.docs.flatMap((d) => (d.kind === "file" && d.path ? [[d.path, d] as const] : [])));
  const rows = new Map(o.rows.map((r) => [r.path, r]));
  const unapprovedPaths = new Set([...Object.values(o.unapproved), ...Object.values(o.status)].filter((s) => s.state === "unapproved").map((s) => s.path));
  const inFolder = (p: string) => !o.folder || isInside(o.folder, p);
  const paths = new Set<string>([...rows.keys(), ...unapprovedPaths, ...Object.entries(o.commits).filter(([, n]) => n > 0).map(([p]) => p)]);
  for (const p of o.proposals) if (p.status === "pending" || p.status === "conflict") paths.add(p.path);
  for (const [path] of open) paths.add(path);
  const out: ReviewFile[] = [];
  for (const path of paths) {
    const doc = open.get(path);
    // An open file counts wherever it is; a closed one only inside the open folder.
    if (!doc && !inFolder(path)) continue;
    const review = doc ? o.reviews[doc.id] : undefined;
    const commits = o.commits[path] ?? 0;
    const unapproved = unapprovedPaths.has(path);
    const mine = openProposals(path, o.proposals);
    let file: Pick<ReviewFile, "tally" | "items" | "text" | "conflict" | "docId">;
    let asks: boolean;
    if (doc && review?.loaded) {
      const s = o.sessions[doc.id];
      file = { docId: doc.id, tally: tallyOf(s), items: s?.items ?? [], text: doc.text, conflict: !!review.conflict };
      asks = !!s?.open;
    } else {
      const r = closedReview(path, rows.get(path) ?? null, mine, o.granularity);
      const conflict = r.items.some((i) => i.kind === "conflict");
      file = { docId: doc?.id ?? null, tally: r.tally, items: r.items, text: r.text, conflict };
      asks = reviewIsOpen({ changes: r.changes, proposals: mine.length, conflict, entered: false });
    }
    if (!asks && !commits && !unapproved) continue;
    const undecided = asks ? file.items.filter((i) => decidable(i.kind)).length : 0;
    out.push({ path, rel: relativeTo(o.folder, path), ...file, undecided: undecided || commits || (unapproved ? 1 : 0), commits, unapproved });
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

export interface Summary {
  files: number;
  items: number;
  decided: number;
  undecided: number;
}

export function summaryOf(files: readonly ReviewFile[]): Summary {
  const decided = files.reduce((n, f) => n + f.tally.decided, 0);
  const undecided = files.reduce((n, f) => n + f.undecided, 0);
  return { files: files.length, items: decided + undecided, decided, undecided };
}

/** "Review: 3 files · 12 undecided". */
export const summaryWords = (s: Summary) => `Review: ${s.files} ${s.files === 1 ? "file" : "files"} · ${s.undecided} undecided`;

/** What a file's card and its welcome row say besides the counts. */
export function fileNotes(f: ReviewFile): string[] {
  const out: string[] = [];
  const outside = f.tally.by.O;
  if (f.unapproved) out.push(outside ? `${outside} not approved (outside)` : "changed outside AMark, not approved");
  if (f.commits) out.push(`Audit: ${f.commits} new commit${f.commits === 1 ? "" : "s"} since you last reviewed`);
  return out;
}

/** The file after (before) `current` in the list; the first (last) one when `current` is not in it. */
export function nextFile(files: readonly ReviewFile[], current: string | null, dir: 1 | -1): ReviewFile | null {
  if (!files.length) return null;
  const at = files.findIndex((f) => f.path === current);
  if (at >= 0) return files.length === 1 ? null : files[(at + dir + files.length) % files.length]!;
  if (current === null) return dir === 1 ? files[0]! : files[files.length - 1]!;
  const after = files.filter((f) => f.rel.localeCompare(relativeTo(null, current)) > 0);
  return dir === 1 ? (after[0] ?? files[0]!) : files[files.length - 1]!;
}

// ---- the live list ----

export const usePending = create<{ folder: string | null; rows: PendingRow[] }>(() => ({ folder: null, rows: [] }));

let token = 0;
export async function refreshPending(): Promise<void> {
  const folder = useFolder.getState().folder;
  const mine = ++token;
  if (!folder) {
    usePending.setState({ folder: null, rows: [] });
    return;
  }
  try {
    const rows = (await reviewIpc.pending(folder)) ?? [];
    if (mine === token) usePending.setState({ folder, rows });
  } catch (e) {
    if (mine === token) console.error("could not list what waits for review", errorMessage(e));
  }
}

const inputNow = (): WaitingInput => {
  const p = useProposals.getState();
  const folder = useFolder.getState().folder;
  const pending = usePending.getState();
  return {
    folder,
    docs: useDocuments.getState().docs,
    reviews: useReview.getState().byDoc,
    sessions: useSession.getState().byDoc,
    rows: pending.folder === folder ? pending.rows : [],
    proposals: p.open,
    unapproved: p.unapproved,
    status: p.status,
    commits: usePolicy.getState().auditCounts,
    granularity: useSettings.getState().prefs.diff_granularity ?? "sentence",
  };
};

export const filesNow = (): ReviewFile[] => waitingFiles(inputNow());

export function useWaitingFiles(): ReviewFile[] {
  const folder = useFolder((s) => s.folder);
  const docs = useDocuments((s) => s.docs);
  const reviews = useReview((s) => s.byDoc);
  const sessions = useSession((s) => s.byDoc);
  const pending = usePending();
  const proposals = useProposals((s) => s.open);
  const unapproved = useProposals((s) => s.unapproved);
  const status = useProposals((s) => s.status);
  const commits = usePolicy((s) => s.auditCounts);
  const granularity = useSettings((s) => s.prefs.diff_granularity) ?? "sentence";
  return useMemo(
    () => waitingFiles({ folder, docs, reviews, sessions, rows: pending.folder === folder ? pending.rows : [], proposals, unapproved, status, commits, granularity }),
    [folder, docs, reviews, sessions, pending, proposals, unapproved, status, commits, granularity],
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Opens a file that waits and goes to its first undecided item (or to `tag`). */
export async function openReviewFile(path: string, tag?: string): Promise<void> {
  try {
    const id = await useDocuments.getState().openFile(path);
    if (!id) return;
    for (let i = 0; i < 40; i++) {
      const s = getSession(id);
      const item = tag ? s?.items.find((x) => x.tag === tag) : s ? stepTarget(s.items, null, 1) : null;
      if (item) {
        selectItem(id, item.id);
        // The editor is drawn after the tab: reveal once it is there.
        await sleep(120);
        revealItem(id, item);
        return;
      }
      await sleep(60);
    }
  } catch (e) {
    useUi.getState().notify(errorMessage(e), "error");
  }
}

/** ⌥⌘] / ⌥⌘[: the next or previous file with undecided items. */
export function stepFile(dir: 1 | -1): void {
  const files = filesNow();
  const next = nextFile(files, activeDoc()?.path ?? null, dir);
  if (!next) {
    useUi.getState().notify(files.length ? "No other file has undecided items." : "No files wait for review.");
    return;
  }
  void openReviewFile(next.path);
}

/** Keeps the list of closed files that wait up to date. */
export function startPending(onFileChanged: (fn: () => void) => Promise<() => void>): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const soon = (ms = 500) => {
    clearTimeout(timer);
    timer = setTimeout(() => void refreshPending(), ms);
  };
  const offs = [
    useFolder.subscribe((s, before) => {
      if (s.folder !== before.folder) soon(50);
    }),
    // A file that was closed (or opened) changes which of the two answers for it.
    useDocuments.subscribe((s, before) => {
      if (s.docs.length !== before.docs.length) soon(900);
    }),
    useProposals.subscribe((s, before) => {
      if (s.open !== before.open) soon();
    }),
  ];
  let unlisten: (() => void) | undefined;
  let stopped = false;
  void onFileChanged(() => soon(1000)).then((u) => {
    if (stopped) u();
    else unlisten = u;
  });
  const onFocus = () => soon(200);
  window.addEventListener("focus", onFocus);
  soon(100);
  return () => {
    stopped = true;
    clearTimeout(timer);
    unlisten?.();
    window.removeEventListener("focus", onFocus);
    offs.forEach((off) => off());
  };
}
