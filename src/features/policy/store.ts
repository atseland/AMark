/**
 * Agent edit policy state (M5a): the mode of every open file document, and the per-file "N new
 * commits since reviewed" counts of the audit files in the open folder. Everything comes from the
 * Rust `policy_*` / `audit_summary` commands; failures are values here, never exceptions.
 */
import { create } from "zustand";
import { errorMessage } from "../../lib/ipc";
import { useDocuments } from "../../stores/documents";
import { useFolder } from "../../stores/folder";
import { useUi } from "../../stores/ui";
import { auditIpc, policyIpc, type AgentMode, type ModeInfo } from "./ipc";

interface PolicyState {
  /** Mode info per canonical file path. */
  byPath: Record<string, ModeInfo>;
  /** Audit files of the open folder: new commits since the reviewed pointer, per path. */
  auditCounts: Record<string, number>;
  /** Git features are not enabled for the open folder's repository (no counts then). */
  auditUntrusted: boolean;
  /** Moves on whenever modes may have changed: whoever shows them for closed files asks again. */
  generation: number;
}

export const usePolicy = create<PolicyState>(() => ({ byPath: {}, auditCounts: {}, auditUntrusted: false, generation: 0 }));

export const MODES: Array<{ id: AgentMode; label: string; hint: string }> = [
  { id: "direct", label: "Direct", hint: "Agents write freely; you review each run's changes afterwards." },
  { id: "audit", label: "Audit", hint: "Agents write and commit; you review git commits since your last review." },
  { id: "propose", label: "Propose", hint: "Agents may only propose edits; nothing changes until you approve." },
  { id: "comment", label: "Comment", hint: "Agents may only add comments and replies; the text stays yours." },
];

export function modeInfo(path: string | null | undefined): ModeInfo | undefined {
  return path ? usePolicy.getState().byPath[path] : undefined;
}

/** The mode of a file; `direct` until it has been looked up (and for drafts). */
export function modeOf(path: string | null | undefined): AgentMode {
  return modeInfo(path)?.mode ?? "direct";
}

/**
 * Mirrors `policy::FRONT_MATTER_LIMIT` (16 KiB, bytes) in Rust, which cuts every text it parses at
 * that limit itself: the UI sends at least that much (characters are never fewer than bytes / 4,
 * so the first 16384 characters always cover the first 16384 bytes), and a front matter block
 * behind the limit counts nowhere (app, MCP bridge, hook, `amark check`).
 */
export const FRONT_MATTER_LIMIT = 16 * 1024;

/** The start of the editor text, where front matter is: a document without it sends nothing to parse. */
export function frontMatterHead(text: string): string {
  const t = text.startsWith("﻿") ? text.slice(1) : text;
  return t.startsWith("---") ? text.slice(0, FRONT_MATTER_LIMIT) : "";
}

const same = (a: ModeInfo | undefined, b: ModeInfo) => a !== undefined && JSON.stringify(a) === JSON.stringify(b);

/** Looks the mode of a file up (policy file + the text's own front matter) and stores it. */
export async function refreshMode(path: string, text: string): Promise<ModeInfo | null> {
  try {
    const info = await policyIpc.mode(path, frontMatterHead(text));
    if (!same(usePolicy.getState().byPath[path], info)) usePolicy.setState((s) => ({ byPath: { ...s.byPath, [path]: info } }));
    return info;
  } catch (e) {
    console.error("policy lookup failed", errorMessage(e));
    return null;
  }
}

/** Mode of a file for code that cannot wait for the store (the review service while tracking). */
export async function ensureMode(path: string, text: string): Promise<ModeInfo | null> {
  return refreshMode(path, text);
}

/** The user's choice in the "Agent mode" menu: writes `.amark/policy.toml` (a human action). */
export async function setMode(docId: string, mode: AgentMode): Promise<ModeInfo | null> {
  const d = useDocuments.getState().docs.find((x) => x.id === docId);
  if (!d || d.kind !== "file" || !d.path) {
    useUi.getState().notify("Save the draft as a file first: the agent mode is set per file.", "error");
    return null;
  }
  try {
    const info = await policyIpc.setMode(d.path, mode, useFolder.getState().folder, frontMatterHead(d.text));
    usePolicy.setState((s) => ({ byPath: { ...s.byPath, [d.path!]: info } }));
    void refreshAuditSummary();
    // Other open files may be covered by the same rule.
    void refreshAllModes();
    return info;
  } catch (e) {
    useUi.getState().notify(errorMessage(e), "error");
    return null;
  }
}

export async function refreshAllModes(): Promise<void> {
  usePolicy.setState((s) => ({ generation: s.generation + 1 }));
  const docs = useDocuments.getState().docs.filter((d) => d.kind === "file" && d.path && d.status === "ready");
  await Promise.all(docs.map((d) => refreshMode(d.path!, d.text)));
}

let summaryToken = 0;
let summaryTimer: ReturnType<typeof setTimeout> | undefined;

/** Re-counts the new commits of the audit files in the open folder (cheap: one `git log` per distinct pointer). */
export async function refreshAuditSummary(): Promise<void> {
  const folder = useFolder.getState().folder;
  const token = ++summaryToken;
  if (!folder) {
    usePolicy.setState({ auditCounts: {}, auditUntrusted: false });
    return;
  }
  try {
    const res = await auditIpc.summary(folder);
    if (token !== summaryToken) return;
    usePolicy.setState({ auditCounts: Object.fromEntries(res.files.map((f) => [f.path, f.new_commits])), auditUntrusted: !res.trusted && res.root !== null });
  } catch (e) {
    if (token !== summaryToken) return;
    console.error("audit summary failed", errorMessage(e));
    usePolicy.setState({ auditCounts: {} });
  }
}

export function scheduleAuditSummary(ms = 1500): void {
  clearTimeout(summaryTimer);
  summaryTimer = setTimeout(() => void refreshAuditSummary(), ms);
}

/** Short text for the badge: "3 new commits since reviewed". */
export function newCommitsLabel(n: number): string {
  return `${n} new commit${n === 1 ? "" : "s"} since reviewed`;
}
