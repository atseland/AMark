import type { Doc } from "../../stores/documents";

/**
 * The review model (M3a) owns what counts as a tracked change. It registers a function here that
 * returns the document as Markdown with `<!--amark-ins-->…<!--amark-end-ins-->` and
 * `<!--amark-del-->…<!--amark-end-del-->` markers for the changes against its baseline (or null
 * when there is nothing to show). Until one is registered, the document text is exported as is
 * (markers already in the file are still honoured).
 */
export type TrackChangesProvider = (doc: Doc) => string | null | Promise<string | null>;

let provider: TrackChangesProvider | null = null;

export function registerTrackChangesExporter(fn: TrackChangesProvider | null): void {
  provider = fn;
}

export async function markdownForExport(doc: Doc, includeTrackChanges: boolean): Promise<string> {
  if (includeTrackChanges && provider) {
    const marked = await provider(doc);
    if (marked !== null) return marked;
  }
  return doc.text;
}
