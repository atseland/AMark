/**
 * The review margin beside the document: a lane, or a 56 px strip of markers. It never disappears.
 *
 * The lane has two slots from the top: `waiting`, for a request that waits for the user, and the
 * review (`ReviewMargin`): the cards of changes, proposals, the conflict and the comment threads,
 * aligned with their text. The strip counts them and names each undecided one; the selected one is
 * a popover over the document (`ItemPopover`).
 */
import type { ReactNode } from "react";
import { Icon } from "../../components/Icon";
import { useDocuments, type Doc } from "../../stores/documents";
import { fitOf, useLayout } from "../../stores/layout";
import { useHandOn } from "../layout/handOn";
import { useComments } from "../comments/store";
import { itemName, tagClass } from "../review/decor";
import { decidableItems, selectItem, useSelectedId, useSession } from "../review/session";
import { select } from "./ChangeCards";
import { useOpenItems, type OpenItems } from "./items";
import { ReviewMargin } from "./ReviewMargin";
import { useMargin } from "./store";

function Lane({ doc, waiting, width }: { doc: Doc | undefined; waiting: ReactNode; width: number }) {
  // Collapsed, or empty after the last decision: the keyboard goes to the strip.
  const region = useHandOn<HTMLElement>("margin");
  return (
    <aside ref={region} data-panel="margin" data-margin="lane" aria-label="Review margin" tabIndex={-1} className="flex h-full min-h-0 flex-col overflow-hidden border-l border-line bg-app" style={{ width }}>
      <div data-slot="waiting" className="shrink-0 empty:hidden">
        {waiting}
      </div>
      <ReviewMargin doc={doc} />
    </aside>
  );
}

function Mark({ label, onClick, children, testId, pressed }: { label: string; onClick: () => void; children: ReactNode; testId?: string; pressed?: boolean }) {
  return (
    <button type="button" aria-label={label} title={label} aria-pressed={pressed} data-testid={testId} onClick={onClick} className="flex w-12 shrink-0 flex-col items-center gap-0.5 rounded-md py-1.5 text-[12px] leading-tight tabular-nums hover:bg-hover">
      {children}
    </button>
  );
}

/** One marker per undecided item, under the counts: the tag, which opens it at its text. */
function Markers({ doc }: { doc: Doc }) {
  const items = useSession((s) => s.byDoc[doc.id]?.items);
  const selected = useSelectedId(doc.id);
  const list = decidableItems(items ?? []);
  if (!list.length) return null;
  return (
    <ul className="flex min-h-0 w-full flex-col items-center gap-1 overflow-y-auto py-1" aria-label="Undecided items" data-testid="strip-markers">
      {list.map((i) => (
        <li key={i.id}>
          <button type="button" className={`am-tag am-tag-btn ${tagClass(i)}`} aria-pressed={selected === i.id} aria-label={itemName(i)} title={itemName(i)} onClick={() => (selected === i.id ? selectItem(doc.id, null) : select(doc, i))}>
            {i.tag === "conflict" ? "!" : i.tag}
          </button>
        </li>
      ))}
    </ul>
  );
}

function Strip({ doc, items, waiting, width }: { doc: Doc | undefined; items: OpenItems; waiting: ReactNode; width: number }) {
  const onWeb = useLayout((s) => fitOf(s).tenant === "web");
  const open = (what: "changes" | "comments" | null) => {
    if (what === "changes") useMargin.getState().setChanges(true);
    if (what === "comments" && !useComments.getState().showCards) useComments.getState().toggleCards();
    useLayout.getState().setVisible("margin", true);
  };
  return (
    <aside data-panel="margin" data-margin="strip" aria-label="Review margin, collapsed" tabIndex={-1} className="flex h-full min-h-0 flex-col items-center gap-1.5 overflow-hidden border-l border-line bg-surface px-1 py-2" style={{ width }}>
      <div data-slot="waiting" className="empty:hidden">
        {waiting}
      </div>
      <Mark label={`Changes: ${items.changes + items.proposals}`} testId="strip-changes" onClick={() => open("changes")}>
        <Icon name="plusMinus" size={16} />
        {items.changes + items.proposals}
      </Mark>
      <Mark label={`Comments: ${items.comments}`} testId="strip-comments" onClick={() => open("comments")}>
        <Icon name="comment" size={16} />
        {items.comments}
      </Mark>
      {!onWeb && (
        <Mark label="Show the browser" testId="strip-web" onClick={() => useLayout.getState().setVisible("browser", true)}>
          <Icon name="globe" size={16} />
        </Mark>
      )}
      {doc && <Markers doc={doc} />}
      <span className="flex-1" />
      <Mark label={`Expand the margin${items.total ? `, ${items.total} open` : ""}`} testId="strip-expand" onClick={() => open(null)}>
        <Icon name="back" size={16} />
        {items.total || ""}
      </Mark>
    </aside>
  );
}

/** `waiting`: what goes in the lane's top slot, and its marker for the strip (requests, `chat/RequestCards`). */
export function Margin({ waiting = null, waitingMarker = null }: { waiting?: ReactNode; waitingMarker?: ReactNode }) {
  const doc = useDocuments((s) => s.docs.find((d) => d.id === s.activeId));
  const lane = useLayout((s) => fitOf(s).lane);
  const width = useLayout((s) => fitOf(s).margin);
  const items = useOpenItems(doc);
  return lane ? <Lane doc={doc} waiting={waiting} width={width} /> : <Strip doc={doc} items={items} waiting={waitingMarker} width={width} />;
}
