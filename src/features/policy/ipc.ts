// Typed wrappers for the edit policy and audit commands (Rust: policy/, audit/).
import { invoke } from "@tauri-apps/api/core";
import type { IpcError } from "../../lib/ipc";

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    if (e && typeof e === "object" && "kind" in e) throw e as IpcError;
    throw { kind: "other", message: typeof e === "string" ? e : String(e) } satisfies IpcError;
  }
}

export type AgentMode = "direct" | "audit" | "propose" | "comment";

export interface ModeInfo {
  /** The mode that applies now (`audit` outside git is already `direct`). */
  mode: AgentMode;
  /** What the policy or front matter asked for, before audit's git requirement. */
  requested: AgentMode;
  source: "policy" | "frontmatter" | "default" | "fallback";
  rule: string | null;
  root: string | null;
  rel: string | null;
  in_git: boolean;
  policy_error: string | null;
  /** With `policy_error`: the earlier policy that keeps applying; null or absent: only the default protected files. */
  policy_kept?: "approved" | "last_valid" | null;
  policy_file: string | null;
  frontmatter: AgentMode | null;
  note: string | null;
}

export const policyIpc = {
  /** `head` = start of the editor text, so unsaved front matter counts. */
  mode: (path: string, head?: string | null) => call<ModeInfo>("policy_mode", { path, head: head ?? null }),
  setMode: (path: string, mode: AgentMode, fallbackRoot?: string | null, head?: string | null) =>
    call<ModeInfo>("policy_set_mode", { path, mode, fallbackRoot: fallbackRoot ?? null, head: head ?? null }),
};

export interface AuditCommitRaw {
  hash: string;
  short: string;
  author: string;
  coauthors: string[];
  date: string;
  subject: string;
  text: string;
  /** A rejection AMark itself committed for the user. */
  own?: boolean;
}

export interface AuditStateRaw {
  root: string;
  rel: string;
  head: string | null;
  reviewed: string | null;
  initialised: boolean;
  reset: boolean;
  reviewed_text: string;
  reviewed_missing: boolean;
  head_text: string;
  head_missing: boolean;
  lossy: boolean;
  commits: AuditCommitRaw[];
  total_commits: number;
}

export interface AuditSummary {
  trusted: boolean;
  root: string | null;
  files: Array<{ path: string; new_commits: number }>;
}

export const auditIpc = {
  state: (path: string) => call<AuditStateRaw>("audit_state", { path }),
  head: (path: string) => call<{ head: string | null; reviewed: string | null }>("audit_head", { path }),
  /** Moves the reviewed mark to HEAD only if HEAD is still `expectedHead` (the review on screen); else refused with "HEAD moved". */
  markReviewed: (path: string, expectedHead: string) => call<string | null>("audit_mark_reviewed", { path, expectedHead }),
  /** `head` and `diskHash` (content hash of the saved text) are what the card showed: the backend refuses when either moved. */
  rejectCommit: (path: string, newText: string, reason: string | null | undefined, head: string, diskHash: string) =>
    call<{ hash: string; short: string; message: string }>("audit_reject_commit", { path, newText, reason: reason ?? null, head, diskHash }),
  summary: (folder: string) => call<AuditSummary>("audit_summary", { folder }),
};
