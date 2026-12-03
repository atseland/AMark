import { create } from "zustand";
import type { Change } from "./changes";
import type { Lanes } from "./lanes";
import type { AuditInfo } from "./audit";

export interface BaselineOrigin {
  kind: "file" | "version" | "current" | string;
  ref: string | null;
  label: string | null;
}

export interface ConflictInfo {
  /** The disk content we could not merge. */
  theirs: string;
  at: string;
}

export interface DocReview {
  docId: string;
  path: string;
  baseline: string;
  origin: BaselineOrigin;
  lanes: Lanes;
  changes: Change[];
  focusedId: string | null;
  /** A passage outlined for a moment (where a proposal wants to change something). */
  spot?: { from: number; to: number } | null;
  conflict: ConflictInfo | null;
  /** The file was deleted or moved away on disk. */
  missing: boolean;
  /** Audit mode (M5a): the git state behind the baseline; `null` for every other mode. */
  audit: AuditInfo | null;
  /** The file is in audit mode but git cannot be used (not trusted, error): the review falls back to the normal baseline. */
  auditProblem: { kind: "untrusted" | "error"; message: string } | null;
  /** Bumped on every recompute (decorations key off it). */
  rev: number;
  loaded: boolean;
}

interface ReviewState {
  byDoc: Record<string, DocReview>;
}

export const useReview = create<ReviewState>(() => ({ byDoc: {} }));

export function getReview(docId: string): DocReview | undefined {
  return useReview.getState().byDoc[docId];
}

export function patchReview(docId: string, patch: Partial<DocReview>): void {
  useReview.setState((s) => {
    const cur = s.byDoc[docId];
    return cur ? { byDoc: { ...s.byDoc, [docId]: { ...cur, ...patch } } } : s;
  });
}
