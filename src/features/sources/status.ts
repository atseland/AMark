/**
 * What is known about cited sources (M5c): metadata, quote checks and the latest re-checks, cached.
 * A captured text never changes (its id is made from it), so a quote check is only redone when the
 * source was unknown before (`onSourcesChanged`, window focus). Failed lookups show as unknown.
 */
import { create } from "zustand";
import { errorMessage } from "../../lib/ipc";
import { sourcesIpc, type CitationStatus, type QuoteCheck, type RecheckResult, type Source } from "./ipc";

export interface CitedQuote {
  source_id: string;
  quote: string;
}

/** `unknown`: the source is not captured on this machine, or could not be asked. */
export type Check = QuoteCheck | "unknown";

export interface SourcesState {
  /** null: not captured on this machine. */
  sources: Record<string, Source | null>;
  checks: Record<string, Check>;
  /** Latest re-check per source; null: never re-checked. */
  rechecks: Record<string, RecheckResult | null>;
  /** Sources being re-checked right now. */
  busy: Record<string, boolean>;
  /** Moves on whenever something was forgotten: whoever shows statuses asks again. */
  generation: number;
}

export const useSources = create<SourcesState>(() => ({ sources: {}, checks: {}, rechecks: {}, busy: {}, generation: 0 }));

export const checkKey = (sourceId: string, quote: string) => `${sourceId}\u0000${quote}`;

export interface StatusView {
  /** `pending`: not looked up yet (shown like unknown). */
  status: CitationStatus | "pending";
  recheck: RecheckResult | null;
  /** The page has changed since the capture (whether or not the quote survived). */
  pageChanged: boolean;
}

/**
 * The status of one citation: the quote against the captured text first (missing / unknown), then
 * what the latest re-check says about the page now. A re-check is per source and a source can be
 * quoted more than once, so whether this quote survived a change is asked of the new capture, else
 * of what the re-check recorded about this very quote. Without either it is pending (not looked up
 * yet) or unknown, never taken from the verdict on the page as a whole.
 */
export function statusOf(state: SourcesState, c: CitedQuote): StatusView {
  const check = state.checks[checkKey(c.source_id, c.quote)];
  const recheck = state.rechecks[c.source_id] ?? null;
  const pageChanged = recheck?.status === "changed_quote_ok" || recheck?.status === "changed_quote_missing";
  const view = (status: StatusView["status"]): StatusView => ({ status, recheck, pageChanged });
  if (check === undefined) return view("pending");
  if (check === "unknown") return view("unknown");
  if (check.status !== "found") return view("missing");
  if (recheck?.status === "gone") return view("gone");
  if (pageChanged) {
    const newId = recheck!.new_source_id;
    const now = newId ? state.checks[checkKey(newId, c.quote)] : undefined;
    const recorded = recheck!.quotes?.find((q) => q.quote === c.quote)?.found;
    const survived = now && now !== "unknown" ? now.status === "found" : recorded;
    if (survived === undefined) return view(newId && now === undefined ? "pending" : "unknown");
    return view(survived ? "verified" : "changed");
  }
  return view("verified");
}

export const STATUS_TEXT: Record<StatusView["status"], string> = {
  pending: "Checking…",
  verified: "Verified: the quote is on the captured page",
  missing: "Missing: the quote is not on the captured page",
  changed: "Changed: the page no longer has the quote",
  gone: "Gone: the page no longer loads",
  unknown: "Unknown: this source is not captured on this machine",
};

export function statusDetail(v: StatusView): string {
  if (v.status === "unknown" && v.pageChanged) return "Unknown: the page has changed, and what it says about this quote now is not on record. Re-check it.";
  const base = STATUS_TEXT[v.status];
  if (!v.recheck) return base;
  const note = v.status === "verified" && v.pageChanged ? "The page has changed since, but still has the quote." : v.recheck.status === "unreachable" ? "The last re-check could not reach the page." : v.recheck.status === "not_allowed" ? "The last re-check was not allowed for this site." : "";
  return note ? `${base}. ${note}` : base;
}

/**
 * What the latest re-check says about one citation. A re-check is per source, so for a changed page
 * its own words and detail ("1 of 2 quoted passages…") are not about this quote: the status is.
 */
export function recheckText(v: StatusView): string {
  if (!v.recheck) return "";
  const { status, detail } = v.recheck;
  if (v.pageChanged) {
    return v.status === "verified" ? "page changed, this quote is still there" : v.status === "changed" ? "page changed, this quote is no longer there" : v.status === "unknown" ? "page changed, not known whether this quote is still there" : "page changed";
  }
  return `${status.replace(/_/g, " ")}${detail ? ` (${detail})` : ""}`;
}

const titleWords = (t: string) => t.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * Does the title a footnote gives its source differ from what the captured page is shown as? The
 * footnote is text in the document (an agent may have written it); "verified" only says that the
 * quote is on the captured page, not that the page is what the footnote calls it. Only the same
 * words (case and punctuation aside) count as the same: a footnote title inside the captured one
 * ("Release notes" in "Release notes and download links") is still the document's own wording
 * (round 2, 6). An empty footnote title says nothing, so it does not differ.
 */
export function titleDiffers(cited: string, captured: string | undefined | null): boolean {
  const a = titleWords(cited);
  return !!a && a !== titleWords(captured ?? "");
}

/**
 * What stands beside a verification mark: only what the capture says, its own title or, without
 * one, its own address. Never the footnote's title, which is the document's claim.
 */
export function capturedName(source: { title?: string | null; final_url?: string | null; url?: string | null } | null | undefined): string | null {
  if (!source) return null;
  return source.title?.trim() || source.final_url || source.url || null;
}

/** The footnote's title, to be shown apart as "cited as …", when it says something else than the capture's name. */
export function citedAs(cited: string | undefined, captured: string | null): string | null {
  return cited && captured && titleDiffers(cited, captured) ? cited.trim() : null;
}

export const needsAttention = (s: StatusView["status"]) => s === "missing" || s === "changed" || s === "gone";

const inFlight = new Map<string, Promise<void>>();
/** Moves on when sources changed: answers asked before that are not stored. */
let epoch = 0;
const sourceEpoch = new Map<string, number>();
const stale = (id: string, at: number) => (sourceEpoch.get(id) ?? 0) > at;

function once(key: string, run: () => Promise<void>): Promise<void> {
  let p = inFlight.get(key);
  if (!p) {
    p = run().finally(() => {
      if (inFlight.get(key) === p) inFlight.delete(key);
    });
    inFlight.set(key, p);
  }
  return p;
}

async function loadSource(id: string): Promise<void> {
  if (useSources.getState().sources[id] !== undefined) return;
  await once(`s:${id}`, async () => {
    const at = epoch;
    try {
      const source = await sourcesIpc.get(id);
      if (!stale(id, at)) useSources.setState((s) => ({ sources: { ...s.sources, [id]: source ?? null } }));
    } catch (e) {
      console.error("source lookup failed", errorMessage(e));
      if (!stale(id, at)) useSources.setState((s) => ({ sources: { ...s.sources, [id]: null } }));
    }
  });
}

async function loadCheck(c: CitedQuote): Promise<void> {
  const key = checkKey(c.source_id, c.quote);
  if (useSources.getState().checks[key] !== undefined) return;
  await once(`c:${key}`, async () => {
    const at = epoch;
    await loadSource(c.source_id);
    let result: Check = "unknown";
    if (useSources.getState().sources[c.source_id]) {
      try {
        result = await sourcesIpc.checkQuote(c.source_id, c.quote);
      } catch (e) {
        console.error("quote check failed", errorMessage(e));
      }
    }
    if (!stale(c.source_id, at)) useSources.setState((s) => ({ checks: { ...s.checks, [key]: result } }));
  });
}

async function loadRechecks(ids: string[]): Promise<void> {
  const want = ids.filter((id) => useSources.getState().rechecks[id] === undefined);
  if (!want.length) return;
  await once(`r:${want.join(",")}`, async () => {
    const at = epoch;
    let list: RecheckResult[] = [];
    try {
      list = (await sourcesIpc.lastChecks(want)) ?? [];
    } catch (e) {
      console.error("last re-checks failed", errorMessage(e));
    }
    const add: Record<string, RecheckResult | null> = {};
    for (const id of want) if (!stale(id, at)) add[id] = list.find((r) => r.source_id === id) ?? null;
    useSources.setState((s) => ({ rechecks: { ...s.rechecks, ...add } }));
  });
}

const LIMIT = 6;

/** Looks up whatever is not known yet about these citations. Never throws. */
export async function ensureStatuses(list: CitedQuote[]): Promise<void> {
  if (!list.length) return;
  const queue = [...new Map(list.map((c) => [checkKey(c.source_id, c.quote), c])).values()];
  const ids = [...new Set(queue.map((c) => c.source_id))];
  const work = async () => {
    for (let c = queue.shift(); c; c = queue.shift()) await loadCheck(c);
  };
  await Promise.all([loadRechecks(ids), ...Array.from({ length: LIMIT }, work)]);
  // A page that changed: ask the new capture whether it still has each quote.
  const state = useSources.getState();
  const again = list.flatMap((c) => {
    const r = state.rechecks[c.source_id];
    return r?.new_source_id && r.status.startsWith("changed") ? [{ source_id: r.new_source_id, quote: c.quote }] : [];
  });
  await Promise.all(again.map(loadCheck));
}

/**
 * Sources were captured, re-checked or deleted: forget what depends on those ids (`null`: whatever
 * may have appeared since, i.e. every unknown one). Returns once it is forgotten; the caller asks again.
 */
export function invalidateSources(ids: string[] | null): void {
  const state = useSources.getState();
  const hit = new Set(ids ?? Object.keys(state.sources).filter((id) => !state.sources[id]));
  if (!hit.size) return;
  epoch++;
  for (const id of hit) sourceEpoch.set(id, epoch);
  inFlight.clear();
  const idOf = (key: string) => key.slice(0, key.indexOf("\u0000"));
  useSources.setState((s) => ({
    generation: s.generation + 1,
    sources: Object.fromEntries(Object.entries(s.sources).filter(([id]) => !hit.has(id))),
    checks: Object.fromEntries(Object.entries(s.checks).filter(([k]) => !hit.has(idOf(k)))),
    rechecks: Object.fromEntries(Object.entries(s.rechecks).filter(([id]) => !hit.has(id))),
  }));
}

/**
 * User-initiated re-check of the sources these citations quote: loads the pages again and looks for
 * exactly these quotes. Throws when the command itself fails.
 */
export async function recheckSources(cited: CitedQuote[]): Promise<RecheckResult[]> {
  const ids = cited.map((c) => c.source_id);
  const want = [...new Set(ids)].filter((id) => !useSources.getState().busy[id]);
  if (!want.length) return [];
  const mark = (on: boolean) => useSources.setState((s) => ({ busy: { ...s.busy, ...Object.fromEntries(want.map((id) => [id, on])) } }));
  mark(true);
  try {
    const quotes = Object.fromEntries(want.map((id) => [id, [...new Set(cited.filter((c) => c.source_id === id).map((c) => c.quote))]]));
    const results = await sourcesIpc.recheck(want, quotes);
    useSources.setState((s) => ({ rechecks: { ...s.rechecks, ...Object.fromEntries(results.map((r) => [r.source_id, r])) } }));
    return results;
  } finally {
    mark(false);
  }
}

/** For tests. */
export function resetSources(): void {
  inFlight.clear();
  sourceEpoch.clear();
  epoch = 0;
  useSources.setState({ sources: {}, checks: {}, rechecks: {}, busy: {}, generation: 0 });
}
