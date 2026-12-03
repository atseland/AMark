/** The save state written on every document tab. Pure. */
import type { Doc } from "../../stores/documents";

export type SaveState = "saved" | "saving" | "draft" | "conflict" | "missing" | "failed" | "loading";

export const SAVE_WORDS: Record<SaveState, string> = {
  saved: "saved",
  saving: "saving",
  draft: "draft",
  conflict: "conflict",
  missing: "deleted",
  failed: "save failed",
  loading: "opening",
};

export function saveState(doc: Doc, review?: { conflict?: unknown; missing?: boolean }): SaveState {
  if (doc.status === "loading") return "loading";
  if (review?.conflict) return "conflict";
  if (doc.saveError) return "failed";
  if (review?.missing) return "missing";
  if (doc.kind === "draft") return "draft";
  return doc.text !== doc.savedText ? "saving" : "saved";
}
