/**
 * Git state for the UI: the repository of the open folder, its changed files, and the commits
 * touching each open document. Everything comes from the Rust `git_*` commands (shelling out to
 * the user's git); failures and "not a repository" are values here, never exceptions.
 */
import { create } from "zustand";
import { errorMessage } from "../../lib/ipc";
import { dirname } from "../../lib/paths";
import { activeDoc, useDocuments } from "../../stores/documents";
import { useFolder } from "../../stores/folder";
import { useUi } from "../../stores/ui";
import { gitIpc, type Commit, type RepoInfo, type StatusEntry, type StatusResult } from "./ipc";

export type ChangesMode = "working" | "base";

/** `refs/heads/main` -> `main`, `refs/tags/v1` -> `tag v1`, `refs/remotes/origin/x` -> `origin/x`. */
export function shortRef(ref: string | null | undefined): string {
  if (!ref) return "";
  if (ref.startsWith("refs/heads/")) return ref.slice(11);
  if (ref.startsWith("refs/tags/")) return `tag ${ref.slice(10)}`;
  if (ref.startsWith("refs/remotes/")) return ref.slice(13);
  return ref;
}

export interface CommitList {
  root: string;
  commits: Commit[];
}

interface GitState {
  /** Repository of the open folder (`null` = not a repository / no folder / git missing). */
  repo: RepoInfo | null;
  status: StatusResult | null;
  mode: ChangesMode;
  loading: boolean;
  error: string | null;
  /** Bumped on window focus and after saves; effects that list commits key off it. */
  epoch: number;
  /** Repository roots whose "Trust this repository?" banner was dismissed with "Not now" (this session). */
  trustDeferred: Record<string, true>;
  /** Commits per document path. `null` = the file is not in a repository. */
  commits: Record<string, CommitList | null>;
  commitsError: Record<string, string | undefined>;
}

export const useGit = create<GitState>(() => ({
  repo: null,
  status: null,
  mode: "working",
  loading: false,
  error: null,
  epoch: 0,
  trustDeferred: {},
  commits: {},
  commitsError: {},
}));

const MARKDOWN_LIKE = /\.(md|markdown|mdown|mkd|mdx|txt)$/i;
export const isTextDoc = (p: string): boolean => MARKDOWN_LIKE.test(p);

let refreshToken = 0;

/** Re-reads repository info and the changed files of the open folder. */
export async function refreshGit(): Promise<void> {
  const folder = useFolder.getState().folder;
  const token = ++refreshToken;
  if (!folder) {
    useGit.setState({ repo: null, status: null, loading: false, error: null });
    return;
  }
  useGit.setState({ loading: true });
  try {
    const repo = await gitIpc.repo(folder);
    if (token !== refreshToken) return;
    if (!repo) {
      useGit.setState({ repo: null, status: null, loading: false, error: null });
      return;
    }
    if (!repo.trusted) {
      // Untrusted: git may not be run beyond finding the root. The sidebar shows the trust banner.
      useGit.setState({ repo, status: null, loading: false, error: null });
      return;
    }
    const { mode } = useGit.getState();
    const base = mode === "base" ? (repo.base_branch ?? (await gitIpc.settingsGet(repo.root)).guessed_base_branch) : null;
    const status = await gitIpc.status(folder, base);
    if (token !== refreshToken) return;
    useGit.setState({ repo, status, loading: false, error: null });
  } catch (e) {
    if (token !== refreshToken) return;
    useGit.setState({ loading: false, error: errorMessage(e) });
  }
}

/** The user's answer to the trust banner. */
export async function trustRepo(folder: string): Promise<void> {
  await gitIpc.trust(folder, true);
  await refreshGit();
}

export function deferTrust(root: string): void {
  useGit.setState((s) => ({ trustDeferred: { ...s.trustDeferred, [root]: true } }));
}

let timer: ReturnType<typeof setTimeout> | undefined;
export function scheduleRefresh(ms = 1200): void {
  clearTimeout(timer);
  timer = setTimeout(() => {
    useGit.setState((s) => ({ epoch: s.epoch + 1 }));
    void refreshGit();
  }, ms);
}

export function setChangesMode(mode: ChangesMode): void {
  useGit.setState({ mode });
  void refreshGit();
}

/** Loads the commits that touched `path` (git log --follow). */
export async function loadCommits(path: string, limit = 50): Promise<CommitList | null> {
  const repo = useGit.getState().repo;
  if (repo && !repo.trusted && path.startsWith(`${repo.root}/`)) return null; // untrusted: no git
  try {
    const res = await gitIpc.log(path, limit);
    useGit.setState((s) => ({ commits: { ...s.commits, [path]: res }, commitsError: { ...s.commitsError, [path]: undefined } }));
    return res;
  } catch (e) {
    useGit.setState((s) => ({ commitsError: { ...s.commitsError, [path]: errorMessage(e) } }));
    return null;
  }
}

/** Changed files that can be opened in the editor, in list order. */
export function openableChanges(status: StatusResult | null): StatusEntry[] {
  return (status?.entries ?? []).filter((e) => e.kind !== "deleted" && isTextDoc(e.path));
}

/** Opens the next / previous changed file (wraps around). */
export async function stepChangedFile(dir: 1 | -1): Promise<void> {
  if (!useGit.getState().status) await refreshGit();
  const list = openableChanges(useGit.getState().status);
  if (list.length === 0) {
    useUi.getState().notify(useGit.getState().repo ? "No changed Markdown files." : "The open folder is not a git repository.");
    return;
  }
  const cur = activeDoc()?.path;
  const idx = cur ? list.findIndex((e) => e.abs_path === cur) : -1;
  const next = idx < 0 ? (dir === 1 ? 0 : list.length - 1) : (idx + dir + list.length) % list.length;
  const target = list[next]!;
  try {
    await useDocuments.getState().openFile(target.abs_path);
  } catch (e) {
    useUi.getState().notify(errorMessage(e), "error");
  }
}

/** Directory used to ask git about a document. */
export const repoDirOf = (path: string): string => dirname(path);

export function statusLetter(kind: StatusEntry["kind"]): string {
  switch (kind) {
    case "modified":
      return "M";
    case "added":
      return "A";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
    case "copied":
      return "C";
    case "untracked":
      return "U";
    case "conflicted":
      return "!";
    default:
      return "T";
  }
}
