import { getEditor } from "../editor/formatCommands";
import { useDocuments } from "../../stores/documents";
import type { Change } from "./changes";
import { scrollMotion } from "../../lib/motion";
import { getReview, patchReview } from "./store";

/** Scroll the editor so the change is on screen. */
export function revealChange(docId: string, c: Change | null | undefined): void {
  if (!c) return;
  const d = useDocuments.getState().docs.find((x) => x.id === docId);
  if (!d) return;
  if (d.view === "source") {
    const line = d.text.slice(0, c.curFrom).split("\n").length;
    getEditor(docId, "source")?.revealLine(line);
  }
  // Decorations render a `data-change` element in both views; wait a frame for them to update.
  const tryScroll = (n: number) => {
    const el = document.querySelector(`[data-doc="${docId}"] [data-change="${c.id}"]`);
    if (el) el.scrollIntoView({ block: "center", behavior: scrollMotion() });
    else if (n > 0) setTimeout(() => tryScroll(n - 1), 80);
  };
  setTimeout(() => tryScroll(5), 60);
}

/** How long a spotlighted passage stays outlined. */
export const SPOT_MS = 4000;

const plainLine = (line: string) => line.replace(/\r$/, "").replace(/^\s{0,3}(?:#{1,6}|[-*+>]|\d+[.)])\s+/, "");

/** Scrolls to a passage of the document and outlines it for a moment. */
export function revealPassage(docId: string, range: { from: number; to: number }): void {
  const d = useDocuments.getState().docs.find((x) => x.id === docId);
  if (!d) return;
  const line = d.text.slice(0, range.from).split("\n").length;
  getEditor(docId, d.view)?.revealLine(line, plainLine(d.text.split("\n")[line - 1] ?? "").trim());
  if (!getReview(docId)) return;
  const spot = { ...range };
  patchReview(docId, { spot });
  const tryScroll = (n: number) => {
    const el = document.querySelector(`[data-doc="${docId}"] [data-spot]`);
    if (el) el.scrollIntoView({ block: "center", behavior: scrollMotion() });
    else if (n > 0) setTimeout(() => tryScroll(n - 1), 80);
  };
  setTimeout(() => tryScroll(5), 60);
  setTimeout(() => {
    if (getReview(docId)?.spot === spot) patchReview(docId, { spot: null });
  }, SPOT_MS);
}
