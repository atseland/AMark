import { useEffect } from "react";
import { checkKey, ensureStatuses, statusOf, useSources, type CitedQuote, type StatusView } from "./status";

/** The statuses of some citations, looked up (again) whenever one of them is not known. */
export function useStatuses(list: CitedQuote[]): StatusView[] {
  const state = useSources();
  const views = list.map((c) => statusOf(state, c));
  const waiting = list.filter((_, i) => views[i]!.status === "pending").map((c) => checkKey(c.source_id, c.quote)).join("\u0001");
  const known = list.map((c) => checkKey(c.source_id, c.quote)).join("\u0001");
  useEffect(() => {
    void ensureStatuses(list);
    // The keys say everything about `list`. An answer that was on its way while sources changed is
    // dropped, so a new generation asks again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [known, waiting, state.generation]);
  return views;
}
