/** Test stand-in for the `sources_*` commands (implemented in Rust by another part of M5c). */
import type { QuoteCheck, RecheckResult, Source } from "./ipc";

export const TEXT = "Release notes\n\nVersion 1.0 shipped in March 2019. It was small.\nVersion 2.0 followed.";
export const QUOTE = "Version 1.0 shipped in March 2019.";

export function source(id = "src_0123456789abcdef", extra: Partial<Source> = {}): Source {
  return {
    id,
    url: "https://example.org/notes",
    final_url: "https://example.org/notes/",
    title: "Release notes",
    site: "https://example.org",
    captured_at: "2026-12-02T10:00:00Z",
    captured_by: "agent",
    text_sha256: "0".repeat(64),
    text_len: TEXT.length,
    has_screenshot: true,
    ...extra,
  };
}

export function check(text: string, quote: string): QuoteCheck {
  if (quote.length < 12) return { status: "too_short", start: null, end: null };
  const at = text.indexOf(quote);
  return at < 0 ? { status: "missing", start: null, end: null } : { status: "found", start: at, end: at + quote.length };
}

export function recheckResult(id: string, extra: Partial<RecheckResult> = {}): RecheckResult {
  return { source_id: id, status: "unchanged", new_source_id: null, checked_at: "2026-12-02T11:00:00Z", detail: null, ...extra };
}

export type Commands = Record<string, (args: Record<string, unknown>) => unknown>;

/** The commands over a few sources, as an `invoke` implementation. */
export function fakeCommands(sources: Record<string, { meta: Source; text: string }>, extra: Commands = {}) {
  const commands: Commands = {
    sources_get: (a) => sources[a.id as string]?.meta ?? null,
    sources_text: (a) => sources[a.id as string]!.text,
    sources_check_quote: (a) => check(sources[a.id as string]!.text, a.quote as string),
    sources_recheck: (a) => (a.ids as string[]).map((id) => recheckResult(id)),
    ...extra,
  };
  return async (cmd: string, args: Record<string, unknown> = {}) => commands[cmd]?.(args);
}
