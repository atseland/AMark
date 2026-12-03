/**
 * Git for the current file (the Versions drawer): state, stage / unstage / commit and blame. The
 * rules (trust, edit policy, "only this file") live in Rust (`git/actions.rs`); here pending
 * typing is saved before git looks at the file, and the panel state is kept per path.
 */
import { create } from "zustand";
import { errorMessage } from "../../lib/ipc";
import { useDocuments } from "../../stores/documents";
import { gitIpc, type Blame, type CommitOutcome, type FileState } from "./ipc";
import { refreshGit, useGit } from "./store";

interface FileGit {
  /** `null`: not in a repository, or git features are not enabled. */
  state: Record<string, FileState | null>;
  error: Record<string, string | undefined>;
  message: Record<string, string>;
  /** A commit waiting for "other files are staged" to be confirmed. */
  confirm: Record<string, CommitOutcome | undefined>;
  blame: Record<string, Blame | undefined>;
  busy: boolean;
}

export const useFileGit = create<FileGit>(() => ({ state: {}, error: {}, message: {}, confirm: {}, blame: {}, busy: false }));

const set = <K extends "state" | "error" | "message" | "confirm" | "blame">(key: K, path: string, value: FileGit[K][string]) =>
  useFileGit.setState((s) => ({ [key]: { ...s[key], [path]: value } }) as Partial<FileGit>);

const quiet = (e: unknown) => /not been trusted|not in a git repository/.test(errorMessage(e));

export async function loadFileState(path: string): Promise<void> {
  try {
    set("state", path, await gitIpc.fileState(path));
    set("error", path, undefined);
  } catch (e) {
    set("state", path, null);
    set("error", path, quiet(e) ? undefined : errorMessage(e));
  }
}

export async function loadBlame(path: string): Promise<void> {
  try {
    set("blame", path, await gitIpc.blame(path));
  } catch (e) {
    set("blame", path, { commits: [], lines: [], truncated: false, unavailable: errorMessage(e) });
  }
}

export const closeBlame = (path: string) => set("blame", path, undefined);
export const setMessage = (path: string, message: string) => set("message", path, message);
export const cancelConfirm = (path: string) => set("confirm", path, undefined);

/** What is on screen is saved first: git looks at the file on disk. */
async function saved(docId: string): Promise<string> {
  const ok = await useDocuments.getState().flush(docId);
  const d = useDocuments.getState().docs.find((x) => x.id === docId);
  if (!d || d.kind !== "file" || !d.path) throw new Error("Save the draft as a file first; git works on files.");
  if (!ok || d.text !== d.savedText) throw new Error("The latest text could not be saved, so nothing was done in git.");
  return d.path;
}

async function afterChange(path: string): Promise<void> {
  useGit.setState((s) => ({ epoch: s.epoch + 1 }));
  await Promise.all([loadFileState(path), refreshGit(), useFileGit.getState().blame[path] ? loadBlame(path) : undefined]);
}

async function busy<T>(fn: () => Promise<T>): Promise<T> {
  if (useFileGit.getState().busy) throw new Error("A git action is still running.");
  useFileGit.setState({ busy: true });
  try {
    return await fn();
  } finally {
    useFileGit.setState({ busy: false });
  }
}

export const stageFile = (docId: string) =>
  busy(async () => {
    const path = await saved(docId);
    await gitIpc.stage(path);
    await afterChange(path);
  });

export const unstageFile = (docId: string) =>
  busy(async () => {
    const path = await saved(docId);
    await gitIpc.unstage(path);
    await afterChange(path);
  });

/**
 * Commits only this file with the typed message. When other files have staged changes nothing is
 * committed until the user confirms (`confirmed`).
 */
export const commitFile = (docId: string, confirmed = false) =>
  busy(async () => {
    const path = await saved(docId);
    const message = (useFileGit.getState().message[path] ?? "").trim();
    if (!message) throw new Error("Write a commit message first.");
    const out = await gitIpc.commit(path, message, confirmed);
    if (out.needs_confirmation) {
      set("confirm", path, out);
      return out;
    }
    set("confirm", path, undefined);
    set("message", path, "");
    await afterChange(path);
    return out;
  });

/** One line saying where the file stands. */
export function stateLine(s: FileState): string {
  if (s.ignored) return "Ignored by git";
  if (s.conflicted) return "Merge conflicts";
  const parts: string[] = [];
  if (s.renamed_from) parts.push(`Renamed from ${s.renamed_from}`);
  if (s.untracked && !s.renamed_from) parts.push("New file, not tracked");
  else if (s.staged && s.unstaged) parts.push("Partly staged");
  else if (s.staged) parts.push("Staged");
  else if (s.unstaged) parts.push("Changed, not staged");
  return parts.join(" · ") || "No uncommitted changes";
}

export const hasChanges = (s: FileState) => !s.ignored && (s.staged || s.unstaged || s.untracked || s.renamed_from !== null);

export interface BlameGroup {
  commit: Blame["commits"][number];
  lines: Blame["lines"];
}

/** Consecutive lines of one commit, shown under one heading. */
export function blameGroups(b: Blame): BlameGroup[] {
  const out: BlameGroup[] = [];
  let last = -1;
  for (const l of b.lines) {
    if (l.commit !== last) {
      out.push({ commit: b.commits[l.commit]!, lines: [] });
      last = l.commit;
    }
    out[out.length - 1]!.lines.push(l);
  }
  return out;
}
