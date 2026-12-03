/** The words of the status bar. Pure. */
import type { ModeInfo } from "../policy/ipc";
import { MODES } from "../policy/store";
import { isInside } from "../../lib/paths";
import type { Doc } from "../../stores/documents";
import { docTitle } from "../../stores/documents";
import type { StatusView } from "../sources/status";
import { parseUsage } from "../chat/itemState";
import type { SessionRow } from "../chat/types";

export function pathWords(doc: Doc, folder: string | null): string {
  if (!doc.path) return `${docTitle(doc)} (draft)`;
  return folder && isInside(folder, doc.path) ? doc.path.slice(folder.replace(/\/+$/, "").length + 1) : doc.path;
}

/** "Mode: Direct (policy.toml)": the mode, and why it applies. */
export function modeWords(info: ModeInfo | undefined): string {
  if (!info) return "Mode: Direct";
  const label = MODES.find((m) => m.id === info.mode)?.label ?? info.mode;
  const why =
    info.source === "policy" ? "policy.toml" : info.source === "frontmatter" ? "front matter" : info.source === "fallback" ? (info.policy_kept ? "approved policy kept" : "protected by default") : info.policy_error ? "policy file broken" : "default";
  return `Mode: ${label} (${why})`;
}

const short = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** "14.2k tokens": what the last turn of the shown chat read and wrote. */
export function tokenWords(row: SessionRow | undefined): string {
  const u = parseUsage(row);
  if (!u) return "";
  const n = u.inputTokens + u.cacheReadTokens + u.cacheCreationTokens + u.outputTokens;
  return n ? `${short(n)} tokens` : "";
}

/** "Sources: 1 verified · 1 missing" */
export function sourceWords(statuses: ReadonlyArray<StatusView["status"]>): string {
  if (!statuses.length) return "";
  const order: StatusView["status"][] = ["verified", "missing", "changed", "gone", "unknown", "pending"];
  const parts = order.flatMap((s) => {
    const n = statuses.filter((x) => x === s).length;
    return n ? [`${n} ${s === "pending" ? "checking" : s}`] : [];
  });
  return `Sources: ${parts.join(" · ")}`;
}
