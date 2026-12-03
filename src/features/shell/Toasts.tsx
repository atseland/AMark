/**
 * Toasts, bottom right of the document column and above the agent line, never over the web page:
 * the way back from the last review action, what the window had no room for, and the app's messages.
 * They stand in a row of their own under the page, never over it: laid over the page, the Undo toast
 * covered the document's last lines until it was dismissed. The row takes room only while a toast
 * is shown (`data-shown`).
 */
import { useLayoutEffect, useRef } from "react";
import { useDocuments } from "../../stores/documents";
import { HiddenNotice } from "../layout/HiddenNotice";
import { Notices } from "../notices/Notices";
import { UndoBar } from "../review/Banners";
import { Announcer } from "../review/announce";
import { useUndoInBar } from "../review/undo";

export function Toasts() {
  const activeId = useDocuments((s) => s.activeId);
  // While the review bar shows the last action it holds its Undo; otherwise (no review, a narrow
  // bar, only proposals, an old version, focus mode) the toast does.
  const inBar = useUndoInBar((s) => s.n > 0);
  const stack = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = stack.current;
    if (!el) return;
    // Every toast that is shown takes the pointer (the regions around them do not).
    const check = () => el.toggleAttribute("data-shown", !!el.querySelector(".pointer-events-auto"));
    check();
    const mo = new MutationObserver(check);
    mo.observe(el, { childList: true, subtree: true });
    return () => mo.disconnect();
  }, []);
  return (
    <div
      ref={stack}
      data-testid="toasts"
      className="pointer-events-none relative z-[60] flex max-h-[45%] shrink-0 flex-col items-end justify-end gap-2 overflow-y-auto px-3 data-[shown]:py-2"
    >
      <HiddenNotice />
      {activeId && !inBar && <UndoBar docId={activeId} />}
      <Announcer />
      <Notices />
    </div>
  );
}
