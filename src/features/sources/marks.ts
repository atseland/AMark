/** What the status marks of both editors share: the class names, the tooltip, opening the viewer. */
import type { Citation } from "./ipc";
import { statusDetail, statusOf, useSources } from "./status";
import { openSourceViewer } from "./viewer";

export function markOf(c: Citation): { status: string; title: string } {
  const view = statusOf(useSources.getState(), c);
  const status = view.status === "pending" ? "unknown" : view.status;
  const head = c.title ? `${c.title}: “${c.quote}”` : `“${c.quote}”`;
  return { status, title: `${head.length > 300 ? head.slice(0, 300) + "…" : head}\n${statusDetail(view)}\nClick to see the captured source.` };
}

export function openCitation(c: Pick<Citation, "source_id" | "quote" | "label">): void {
  openSourceViewer({ sourceId: c.source_id, quote: c.quote, label: c.label });
}
