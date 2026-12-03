/**
 * MCP tool handlers for git (M4b): git_status, git_log, git_show, set_baseline_to_git_ref. The
 * tool entries are in `src-tauri/src/mcp/registry.rs`; `bridge/handlers.ts` spreads `gitHandlers`.
 * Shared helpers (`repoPathFor`, `gitText`) are also used by the CLI handlers.
 */
import { useFolder } from "../../stores/folder";
import { activeDoc, useDocuments } from "../../stores/documents";
import { NO_CTX, resolvePath, type Args, type Handler } from "../../bridge/handlers";
import { tracked } from "../../bridge/reviewHandlers";
import { gateAccept } from "../../bridge/policyGate";
import { setBaselineToGitRef } from "./actions";
import { blameGroups } from "./file";
import { gitIpc } from "./ipc";

/** Same wording as `git::NOT_TRUSTED` in Rust (the other commands refuse with it). */
const NOT_TRUSTED = "git features are off for this repository: it has not been trusted. Git can run programs configured inside a repository, so only the user can trust it (Files sidebar > Trust). The agent cannot do that.";

const str = (a: Args, k: string) => (typeof a[k] === "string" && a[k] !== "" ? (a[k] as string) : undefined);
const num = (a: Args, k: string) => (typeof a[k] === "number" ? (a[k] as number) : undefined);

/** A path to ask git about: the argument (a tab id works too), else the active file, else the open folder. */
function anyPath(args: Args): string {
  const p = str(args, "path");
  if (p) {
    const byId = useDocuments.getState().docs.find((d) => d.id === p);
    if (byId) {
      if (!byId.path) throw new Error("That tab is an unsaved draft; git works on saved files.");
      return byId.path;
    }
    return resolvePath(p);
  }
  const d = activeDoc();
  if (d?.kind === "file" && d.path) return d.path;
  const folder = useFolder.getState().folder;
  if (!folder) throw new Error("No folder or document is open. Pass a path.");
  return folder;
}

export const git_status: Handler = async (args) => {
  const path = anyPath(args);
  const base = args.since_base === true;
  const repo = await gitIpc.repo(path);
  if (!repo) return { git: false, message: `${path} is not inside a git repository (or git is not installed; see Settings > Tools).` };
  if (!repo.trusted) throw new Error(NOT_TRUSTED);
  let baseName: string | null = null;
  if (base) {
    baseName = repo.base_branch ?? (await gitIpc.settingsGet(repo.root)).guessed_base_branch;
    if (!baseName) throw new Error("This repository has no base branch (main, master or develop) to compare with; the user can set one in the review margin.");
  }
  const st = await gitIpc.status(path, baseName);
  return {
    git: true,
    root: repo.root,
    branch: repo.branch,
    detached_head: repo.detached,
    head: repo.head,
    ahead: st?.ahead ?? null,
    behind: st?.behind ?? null,
    base_branch: baseName,
    truncated: st?.truncated ?? false,
    files: (st?.entries ?? []).map((e) => ({ path: e.path, abs_path: e.abs_path, state: e.kind, renamed_from: e.orig_path })),
  };
};

export const git_log: Handler = async (args) => {
  const path = anyPath(args);
  const res = await gitIpc.log(path, Math.min(num(args, "limit") ?? 30, 200));
  if (!res) return { git: false, message: `${path} is not inside a git repository.` };
  return {
    git: true,
    document: path,
    root: res.root,
    commits: res.commits.map((c) => ({ hash: c.hash, short: c.short, author: c.author, date: c.date, subject: c.subject, path_in_repo: c.path })),
  };
};

export const git_show: Handler = async (args) => {
  const path = anyPath(args);
  const rev = str(args, "rev");
  if (!rev) throw new Error("rev is required (HEAD, HEAD~1, a branch, a commit hash).");
  const f = await gitIpc.show(path, rev);
  return `${path} at ${f.rev} (${f.short} ${f.subject}, ${f.date})\n---\n${f.content}`;
};

export const set_baseline_to_git_ref: Handler = async (args, ctx = NO_CTX) => {
  const path = anyPath(args);
  const rev = str(args, "rev");
  if (!rev) throw new Error("rev is required (HEAD, HEAD~1, a branch, a commit hash).");
  ctx.throwIfCancelled();
  const d = await tracked(str(args, "path"));
  await gateAccept(d, "set_baseline_to_git_ref");
  ctx.throwIfCancelled();
  const f = await setBaselineToGitRef(d.id, rev, undefined, ctx);
  return `Review baseline of ${path} is now ${f.rev} (${f.short} ${f.subject}). list_changes shows what differs from it.`;
};

export const git_blame: Handler = async (args) => {
  const path = anyPath(args);
  const b = await gitIpc.blame(path);
  if (b.unavailable) return { document: path, blame: null, message: b.unavailable };
  return {
    document: path,
    truncated: b.truncated,
    commits: b.commits.map((c) => ({ hash: c.uncommitted ? null : c.short, uncommitted: c.uncommitted, author: c.author, date: c.uncommitted ? null : new Date(c.time * 1000).toISOString(), subject: c.subject })),
    // Consecutive lines of one commit, by index into `commits`.
    lines: blameGroups(b).map((g) => ({ from: g.lines[0]!.line, to: g.lines[g.lines.length - 1]!.line, commit: b.commits.indexOf(g.commit) })),
  };
};

/**
 * An agent's commit: the same Rust command as the Versions view's button (only this file, the edit policy
 * applies), and it never confirms over the user's other staged files.
 */
export const git_commit: Handler = async (args, ctx = NO_CTX) => {
  const path = anyPath(args);
  const message = str(args, "message");
  if (!message?.trim()) throw new Error("message is required.");
  const open = useDocuments.getState().docs.find((d) => d.path === path);
  if (open) {
    const ok = await useDocuments.getState().flush(open.id);
    const cur = useDocuments.getState().docs.find((d) => d.id === open.id);
    if (!ok || (cur && cur.text !== cur.savedText)) throw new Error("The text in the open tab could not be saved, so nothing was committed.");
  }
  ctx.throwIfCancelled();
  const out = await gitIpc.commit(path, message, false);
  if (out.needs_confirmation) {
    throw new Error(`Not committed: ${out.other_staged_count} other file(s) have staged changes (${out.other_staged.slice(0, 5).join(", ")}). Only the user decides about committing next to them; ask the user.`);
  }
  return `Committed ${out.paths.join(" and ")} as ${out.short}.`;
};

export const gitHandlers: Record<string, Handler> = { git_status, git_log, git_show, git_blame, git_commit, set_baseline_to_git_ref };
