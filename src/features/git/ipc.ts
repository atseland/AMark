// Typed wrappers for the git, tools and `amark` command commands (Rust: git/, tools/, cli/).
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { IpcError } from "../../lib/ipc";

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    if (e && typeof e === "object" && "kind" in e) throw e as IpcError;
    throw { kind: "other", message: typeof e === "string" ? e : String(e) } satisfies IpcError;
  }
}

export interface RepoInfo {
  root: string;
  /** The user enabled git features for this repository; when false nothing else is known. */
  trusted: boolean;
  branch: string | null;
  detached: boolean;
  head: string | null;
  head_subject: string | null;
  has_commits: boolean;
  /** Full refname (`refs/heads/main`). */
  base_branch: string | null;
}

export type StatusKind = "modified" | "added" | "deleted" | "renamed" | "copied" | "untracked" | "conflicted" | "typechange";

export interface StatusEntry {
  path: string;
  abs_path: string;
  kind: StatusKind;
  index: string;
  worktree: string;
  orig_path: string | null;
}

export interface StatusResult {
  root: string;
  entries: StatusEntry[];
  truncated: boolean;
  branch: string | null;
  oid: string | null;
  ahead: number | null;
  behind: number | null;
}

export interface Commit {
  hash: string;
  short: string;
  author: string;
  date: string;
  subject: string;
  /** Repo-relative path of the file at that commit (differs after renames). */
  path: string;
}

export interface ShownFile {
  rev: string;
  hash: string;
  short: string;
  subject: string;
  date: string;
  path: string;
  content: string;
  /** The blob is not valid UTF-8; `content` is lossy and must not be written back. */
  lossy: boolean;
}

export interface RefInfo {
  /** Short display name. */
  name: string;
  /** Full refname; use this for actions and persisted settings. */
  full_name: string;
  kind: "branch" | "tag" | "remote";
  short: string;
  subject: string;
}

export interface RepoSettings {
  repo_root: string;
  base_branch: string | null;
  guessed_base_branch: string | null;
}

export interface ToolInfo {
  name: string;
  path: string | null;
  source: "override" | "env" | "path" | "login" | "known" | null;
  version: string | null;
  override: string | null;
  override_problem: string | null;
}

export interface CliInstall {
  bundled: string | null;
  installed_at: string | null;
  points_to: string | null;
  up_to_date: boolean;
  on_path: boolean;
  message: string | null;
}

export interface FileState {
  root: string;
  /** Repo-relative path. */
  rel: string;
  branch: string | null;
  has_commits: boolean;
  in_head: boolean;
  untracked: boolean;
  ignored: boolean;
  staged: boolean;
  unstaged: boolean;
  conflicted: boolean;
  /** "a merge", "a rebase"...: single files cannot be committed meanwhile. */
  in_progress: string | null;
  /** Old name of a move that is not committed yet. */
  renamed_from: string | null;
  other_staged: string[];
  other_staged_count: number;
  /** Why a commit would be refused by the edit policy. */
  blocked: string | null;
}

export interface CommitOutcome {
  committed: boolean;
  hash: string | null;
  short: string | null;
  /** Not committed: other files have staged changes and the user has not confirmed. */
  needs_confirmation: boolean;
  other_staged: string[];
  other_staged_count: number;
  paths: string[];
}

export interface BlameCommit {
  hash: string;
  short: string;
  author: string;
  /** Seconds since the epoch. */
  time: number;
  subject: string;
  uncommitted: boolean;
}

export interface BlameLine {
  line: number;
  /** Index into `commits`. */
  commit: number;
  text: string;
}

export interface Blame {
  commits: BlameCommit[];
  lines: BlameLine[];
  truncated: boolean;
  unavailable: string | null;
}

export const gitIpc = {
  fileState: (path: string) => call<FileState>("git_file_state", { path }),
  stage: (path: string) => call<void>("git_stage", { path }),
  unstage: (path: string) => call<void>("git_unstage", { path }),
  commit: (path: string, message: string, allowOtherStaged = false) => call<CommitOutcome>("git_commit", { path, message, allowOtherStaged }),
  blame: (path: string) => call<Blame>("git_blame", { path }),
  repo: (path: string) => call<RepoInfo | null>("git_repo", { path }),
  /** Enables git features for the repository containing `path` (UI only; there is no MCP tool for this). */
  trust: (path: string, trusted = true) => call<string | null>("git_trust", { path, trusted }),
  status: (path: string, sinceBase?: string | null) => call<StatusResult | null>("git_status", { path, sinceBase: sinceBase ?? null }),
  log: (path: string, limit?: number) => call<{ root: string; commits: Commit[] } | null>("git_log", { path, limit: limit ?? null }),
  show: (path: string, rev: string, atPath?: string | null) => call<ShownFile>("git_show", { path, rev, atPath: atPath ?? null }),
  refs: (path: string) => call<RefInfo[]>("git_refs", { path }),
  settingsGet: (root: string) => call<RepoSettings>("git_repo_settings_get", { root }),
  settingsSet: (root: string, baseBranch: string | null) => call<void>("git_repo_settings_set", { root, baseBranch }),
};

export const toolsIpc = {
  status: () => call<ToolInfo[]>("tools_status"),
};

/** The index or HEAD changed through AMark. */
export const onGitChanged = (fn: () => void) => listen("amark://git-changed", () => fn());

export const cliIpc = {
  installStatus: () => call<CliInstall>("cli_install_status"),
  install: () => call<CliInstall>("cli_install"),
  /** Tells the CLI endpoint that the UI bridge is listening. */
  uiReady: () => call<void>("cli_ui_ready"),
};
