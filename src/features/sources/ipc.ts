// Contract for M5c (source trail): typed wrappers for the Rust `sources/` module. Written before the
// streams start; C1 implements the commands, C2 and C3 use them. Change only additively.
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { IpcError } from "../../lib/ipc";

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    if (e && typeof e === "object" && "kind" in e) throw e as IpcError;
    throw { kind: "other", message: typeof e === "string" ? e : String(e) } satisfies IpcError;
  }
}

/** A captured page (see docs/PLAN.md "M5c Source trail"). */
export interface Source {
  /** `src_` + 16 hex. */
  id: string;
  url: string;
  final_url: string;
  title: string;
  /** Scheme + host (+ port), as the per-site read grant names sites. */
  site: string;
  /** RFC 3339. */
  captured_at: string;
  captured_by: "agent" | "user";
  text_sha256: string;
  /** In UTF-16 code units, like the offsets of `QuoteCheck`. */
  text_len: number;
  has_screenshot: boolean;
}

export type QuoteStatus = "found" | "missing" | "too_short";

export interface QuoteCheck {
  status: QuoteStatus;
  /** Character range (UTF-16 code units, for the UI) of the match in the source text when `found`. */
  start: number | null;
  end: number | null;
}

export type RecheckStatus = "unchanged" | "changed_quote_ok" | "changed_quote_missing" | "gone" | "unreachable" | "not_allowed";

export interface RecheckResult {
  source_id: string;
  status: RecheckStatus;
  /** The source captured by the re-check (new text), when the page loaded. */
  new_source_id: string | null;
  checked_at: string;
  /** Human-readable detail (HTTP status, error). */
  detail: string | null;
  /** For a page that changed: whether each quote that was looked for is on the page as it is now. */
  quotes?: Array<{ quote: string; found: boolean }>;
  /** The site the load ended on, which need not be the one asked. */
  landed_site?: string;
}

/** A citation as parsed from a document's footnotes (C2's grammar; C1 parses the same in Rust). */
export interface Citation {
  /** Footnote label without `^`, e.g. `amark-3f2a9c1d`. */
  label: string;
  source_id: string;
  quote: string;
  url: string;
  title: string;
  /** `YYYY-MM-DD`. */
  accessed: string;
}

export type CitationStatus = "verified" | "missing" | "unknown" | "changed" | "gone";

export const sourcesIpc = {
  /** Capture the current page of a browser tab (default: active tab). User-initiated from the UI. */
  capture: (tab?: number) => call<Source>("sources_capture", { tab: tab ?? null }),
  get: (id: string) => call<Source | null>("sources_get", { id }),
  /** Full captured text. */
  text: (id: string) => call<string>("sources_text", { id }),
  list: (ids?: string[]) => call<Source[]>("sources_list", { ids: ids ?? null }),
  checkQuote: (id: string, quote: string) => call<QuoteCheck>("sources_check_quote", { id, quote }),
  /**
   * Re-check sources by loading their URLs again (user-initiated). `quotes`, per source id, are the
   * passages to look for; without it, those that have been found in the source before.
   */
  recheck: (ids: string[], quotes?: Record<string, string[]>) => call<RecheckResult[]>("sources_recheck", { ids, quotes: quotes ?? null }),
  /** Latest re-check result per source, if any. */
  lastChecks: (ids: string[]) => call<RecheckResult[]>("sources_last_checks", { ids }),
  remove: (id: string) => call<void>("sources_delete", { id }),
  /** URL of the screenshot for `<img src>` in the main webview (served by `amark-source://`). */
  screenshotUrl: (id: string) => `amark-source://localhost/${encodeURIComponent(id)}/shot.png`,
};

/** A quote a proposal builds on (`Proposal.citations`), checked against the capture when proposed. */
export interface ProposalCitation {
  source_id: string;
  quote: string;
  /** Of the captured page. */
  url: string;
  title: string;
}

/** Emitted after a capture, a re-check or a delete. */
export function onSourcesChanged(cb: (ids: string[]) => void): Promise<UnlistenFn> {
  return listen<{ ids: string[] }>("amark://sources-changed", (e) => cb(e.payload.ids));
}
