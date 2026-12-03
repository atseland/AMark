/** "Re-check" and "Re-check all", from the list and from the captured copy. */
import { errorMessage } from "../../lib/ipc";
import { useUi } from "../../stores/ui";
import type { RecheckResult } from "./ipc";
import { recheckSources, type CitedQuote, type StatusView } from "./status";

const notify = (m: string, kind?: "error") => useUi.getState().notify(m, kind);

/** A source that is captured here can be loaded again: also one whose changed page leaves a quote unknown. */
export const canCheck = (v: StatusView) => v.status !== "pending" && (v.status !== "unknown" || v.pageChanged);

/** Loads the cited pages again and says how it went. */
export async function recheck(cited: CitedQuote[]): Promise<RecheckResult[]> {
  try {
    const results = await recheckSources(cited);
    const bad = results.filter((r) => r.status === "gone" || r.status === "changed_quote_missing").length;
    const failed = results.filter((r) => r.status === "unreachable" || r.status === "not_allowed").length;
    if (results.length) {
      notify(`Re-checked ${results.length} source${results.length === 1 ? "" : "s"}${bad ? `, ${bad} need attention` : ""}${failed ? `, ${failed} could not be checked` : ""}.`);
    }
    return results;
  } catch (e) {
    notify(`Could not re-check: ${errorMessage(e)}`, "error");
    return [];
  }
}
