/**
 * Test-only stand-in for `sourcesIpc` (the Rust commands live in `src-tauri/src/sources/`): sources
 * with a page text, a plain substring quote check, scripted re-check results.
 */
import type { QuoteCheck, RecheckResult, Source } from "./ipc";

export const SRC = "src_0123456789abcdef";
export const SRC2 = "src_fedcba9876543210";
export const QUOTE = "Version 1.0 shipped in March 2019.";
export const DEF = (label: string, source = SRC, quote = QUOTE) => `[^${label}]: [Release notes](https://example.org/notes), accessed 2026-12-02: “${quote}” <!-- amark-cite {"source":"${source}"} -->`;

export function makeSourcesMock() {
  const texts = new Map<string, string>();
  const sources = new Map<string, Source>();
  const last = new Map<string, RecheckResult>();
  const calls = { check: [] as Array<[string, string]>, recheck: [] as string[][], quotes: [] as Array<Record<string, string[]> | undefined> };
  const next = new Map<string, RecheckResult>();
  let changed: ((ids: string[]) => void) | null = null;
  const add = (id: string, text: string, over: Partial<Source> = {}) => {
    texts.set(id, text);
    sources.set(id, { id, url: "https://example.org/notes", final_url: "https://example.org/notes", title: "Release notes", site: "https://example.org", captured_at: "2026-12-02T12:00:00Z", captured_by: "agent", text_sha256: "x", text_len: text.length, has_screenshot: false, ...over });
  };
  const sourcesIpc = {
    capture: async () => sources.values().next().value!,
    get: async (id: string) => sources.get(id) ?? null,
    text: async (id: string) => texts.get(id)!,
    list: async () => [...sources.values()],
    checkQuote: async (id: string, quote: string): Promise<QuoteCheck> => {
      calls.check.push([id, quote]);
      if (quote.length < 12) return { status: "too_short", start: null, end: null };
      const at = texts.get(id)!.toLowerCase().indexOf(quote.toLowerCase());
      return at < 0 ? { status: "missing", start: null, end: null } : { status: "found", start: at, end: at + quote.length };
    },
    recheck: async (ids: string[], quotes?: Record<string, string[]>) => {
      calls.recheck.push(ids);
      calls.quotes.push(quotes);
      return ids.map((id) => {
        const r = next.get(id) ?? { source_id: id, status: "unchanged" as const, new_source_id: null, checked_at: "2026-12-03T08:00:00Z", detail: null };
        last.set(id, r);
        return r;
      });
    },
    lastChecks: async (ids: string[]) => ids.flatMap((id) => (last.has(id) ? [last.get(id)!] : [])),
    remove: async () => undefined,
    screenshotUrl: (id: string) => `amark-source://localhost/${id}/shot.png`,
  };
  return {
    add,
    next,
    last,
    calls,
    /** The capture is deleted. */
    remove: (id: string) => {
      texts.delete(id);
      sources.delete(id);
    },
    emit: (ids: string[]) => changed?.(ids),
    reset: () => {
      texts.clear();
      sources.clear();
      last.clear();
      next.clear();
      calls.check.length = 0;
      calls.recheck.length = 0;
      calls.quotes.length = 0;
    },
    module: {
      sourcesIpc,
      onSourcesChanged: async (cb: (ids: string[]) => void) => {
        changed = cb;
        return () => (changed = null);
      },
    },
  };
}
