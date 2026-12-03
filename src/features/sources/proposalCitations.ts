/**
 * The citations a proposal brings (M5c): the ones the agent listed with it (`citations`, added to
 * the record by the Rust side; read defensively) and the citation footnotes its text adds. A
 * proposal with a quote that is not on the captured page needs an explicit "Accept anyway".
 */
import type { Proposal } from "../proposals/ipc";
import { addedCitations } from "./citations";
import { checkKey, ensureStatuses, statusOf, useSources, type CitedQuote } from "./status";

export function proposalCitations(p: Pick<Proposal, "base_text" | "proposed_text">): CitedQuote[] {
  const listed = (p as { citations?: unknown }).citations;
  const all: CitedQuote[] = [];
  if (Array.isArray(listed)) {
    for (const c of listed as unknown[]) {
      const v = c as { source_id?: unknown; quote?: unknown } | null;
      if (v && typeof v.source_id === "string" && typeof v.quote === "string") all.push({ source_id: v.source_id, quote: v.quote.replace(/\s+/g, " ").trim() });
    }
  }
  all.push(...addedCitations(p.base_text ?? "", p.proposed_text ?? ""));
  return [...new Map(all.map((c) => [checkKey(c.source_id, c.quote), c])).values()];
}

/** The citations whose quote is not on the captured page. Looks up what is not known yet. */
export async function missingCitations(p: Pick<Proposal, "base_text" | "proposed_text">): Promise<CitedQuote[]> {
  const list = proposalCitations(p);
  await ensureStatuses(list);
  return list.filter((c) => statusOf(useSources.getState(), c).status === "missing");
}
