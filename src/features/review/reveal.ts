import { getEditor } from "../editor/formatCommands";
import { getCommentBackend } from "../comments/store";
import { useDocuments } from "../../stores/documents";
import type { Change } from "./changes";
import { scrollMotion } from "../../lib/motion";
import { lineOf } from "./blocks";
import type { ReviewItem } from "./items";
import { getReview, patchReview } from "./store";

/** Brings the element a selector names into view, once the decorations have drawn it. */
function scrollToDrawn(docId: string, selector: string): void {
  const tryScroll = (n: number) => {
    const el = [...document.querySelectorAll(`[data-doc="${docId}"] ${selector}`)].find((e) => !e.closest(".hidden"));
    if (el) el.scrollIntoView({ block: "center", behavior: scrollMotion() });
    else if (n > 0) setTimeout(() => tryScroll(n - 1), 80);
  };
  setTimeout(() => tryScroll(5), 60);
}

function revealOffset(docId: string, pos: number): void {
  const d = useDocuments.getState().docs.find((x) => x.id === docId);
  if (d?.view === "source") getEditor(docId, "source")?.revealLine(lineOf(d.text, pos));
}

/** Scroll the editor so the change is on screen. */
export function revealChange(docId: string, c: Change | null | undefined): void {
  if (!c || !useDocuments.getState().docs.some((x) => x.id === docId)) return;
  revealOffset(docId, c.curFrom);
  // Decorations render a `data-change` element in both views.
  scrollToDrawn(docId, `[data-change="${c.id}"], [data-tag-for="${c.id}"]`);
}

/** The same for any item of the review. */
export function revealItem(docId: string, item: ReviewItem | null | undefined): void {
  if (!item) return;
  if (item.kind === "change") return revealChange(docId, item.change);
  const d = useDocuments.getState().docs.find((x) => x.id === docId);
  if (!d) return;
  if (item.kind === "comment") {
    const b = getCommentBackend(docId, d.view);
    const c = b?.comments().find((x) => x.id === item.comment.id);
    if (b && c) b.reveal(c);
    return;
  }
  revealOffset(docId, item.from);
  scrollToDrawn(docId, `button[data-tag="${item.tag}"]`);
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
  scrollToDrawn(docId, "[data-spot]");
  setTimeout(() => {
    if (getReview(docId)?.spot === spot) patchReview(docId, { spot: null });
  }, SPOT_MS);
}
