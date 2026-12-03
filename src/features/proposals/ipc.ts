// Typed wrappers for the approval store and proposals (Rust: `proposals/`, `guard/`).
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { IpcError } from "../../lib/ipc";
import type { AgentMode } from "../policy/ipc";
import type { ProposalCitation } from "../sources/ipc";

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    if (e && typeof e === "object" && "kind" in e) throw e as IpcError;
    throw { kind: "other", message: typeof e === "string" ? e : String(e) } satisfies IpcError;
  }
}

export type ProposalStatus = "pending" | "conflict" | "accepted" | "rejected" | "dismissed";

export type { ProposalCitation };

export interface Proposal {
  id: string;
  path: string;
  base_sha256: string;
  base_text: string;
  proposed_text: string;
  proposed_sha256: string;
  reason: string;
  sources: string[];
  /** Quotes from captured pages, checked when proposed (M5c); absent without any. */
  citations?: ProposalCitation[];
  author: string;
  created: string;
  status: ProposalStatus;
  decided: string | null;
  decision_reason: string | null;
  resubmit: boolean;
  /** The agent turn that proposed it, when it came from a chat of AMark's own. */
  turn?: string | null;
}

export type ApprovalState = "approved" | "unapproved" | "missing" | "unknown";

export interface ApprovalStatus {
  path: string;
  mode: AgentMode;
  state: ApprovalState;
  /** `record` (approved by the user), `head` (the file at git HEAD) or `none`. */
  basis: "record" | "head" | "none";
  approved_sha256: string | null;
  disk_sha256: string | null;
}

export interface ScanEntry {
  path: string;
  mode: AgentMode;
  state: ApprovalState;
}

export const proposalsIpc = {
  status: (path: string) => call<ApprovalStatus>("approval_status", { path }),
  approved: (path: string) => call<{ text: string | null; sha256: string | null; basis: string }>("approval_get", { path }),
  /** UI only: records the file on disk as approved, provided its SHA-256 is `expectedSha256` (the revision the user looked at). */
  recordDisk: (path: string, expectedSha256: string) => call<ApprovalStatus>("approval_record_disk", { path, expectedSha256 }),
  scan: (folder: string) => call<ScanEntry[]>("approval_scan", { folder }),
  list: () => call<Proposal[]>("proposals_list"),
  importQueue: () => call<{ imported: string[]; dropped: Array<[string, string]> }>("proposals_import"),
  submit: (args: Record<string, unknown>) => call<{ created: boolean; proposal: Proposal }>("proposal_submit", { args }),
  /** UI only: reject / dismiss / mark as conflicting. */
  decide: (id: string, status: "rejected" | "dismissed" | "conflict" | "pending", reason?: string | null) => call<Proposal>("proposal_decide", { id, status, reason: reason ?? null }),
  /**
   * UI only: accept proposal `id` as one backend operation. `text` is the previewed result; the two
   * hashes are the approved text and the file on disk it was computed from (null: none / no file).
   * The backend revalidates, writes, records the approval and the decision.
   */
  accept: (id: string, request: { text: string; approved_sha256: string | null; disk_sha256: string | null }) => call<Proposal>("proposal_accept", { id, request }),
  decisions: (path?: string | null) => call<Proposal[]>("decisions_list", { path: path ?? null }),
};

export function onProposalsChanged(cb: () => void): Promise<UnlistenFn> {
  return listen("amark://proposals-changed", () => cb());
}
