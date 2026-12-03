/**
 * Where the margin is a strip, the selected change, proposal or conflict is a card over the
 * document, below its text. (Comments have a popover of their own.) Escape closes it.
 */
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { Doc } from "../../stores/documents";
import { stripShown, useLayout } from "../../stores/layout";
import { ProposalCard } from "../proposals/ProposalCard";
import { blockIndex, blocksOf } from "../review/blocks";
import { decidable } from "../review/ledger";
import { selectItem, useSelectedId, useSession } from "../review/session";
import { useVersions } from "../versions/store";
import { anchorOf } from "./anchors";
import { CardTag, ChangeCard, RelatedLine } from "./ChangeCards";
import { ConflictCard } from "./ConflictCard";

export function ItemPopover({ doc, host }: { doc: Doc; host: RefObject<HTMLElement | null> }) {
  // Only in place of a strip that is on screen: focus mode has no margin at all, so no card with decisions over the text.
  const strip = useLayout(stripShown);
  const selected = useSelectedId(doc.id);
  const item = useSession((s) => s.byDoc[doc.id]?.items.find((i) => i.id === selected));
  const viewing = useVersions((s) => !!s.viewing[doc.id]);
  const open = strip && !viewing && !!item && decidable(item.kind);
  const layer = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(8);

  // Runs after every render on purpose; the state changes only when the number does.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    if (!open) return;
    const base = layer.current?.getBoundingClientRect().top ?? 0;
    const y = anchorOf(doc.id, item!.from);
    const height = box.current?.offsetHeight || 180;
    const room = host.current?.clientHeight || 600;
    const next = Math.max(8, Math.min((y === null ? 0 : y - base) + 28, room - height - 8));
    if (Math.abs(next - top) > 1) setTop(next);
  });

  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) selectItem(doc.id, null);
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [open, doc.id]);

  if (!open) return null;
  const it = item!;
  const tag = <CardTag doc={doc} item={it} selected />;
  return (
    <div ref={layer} className="pointer-events-none absolute inset-0 z-20">
      <div ref={box} className="pointer-events-auto absolute right-3 max-h-[calc(100%-16px)] overflow-y-auto rounded-lg shadow-[var(--shadow-pop)]" style={{ top, width: "min(340px, calc(100% - 24px))" }} data-testid="item-popover" data-tab-scope>
        {it.kind === "change" ? (
          <ChangeCard doc={doc} item={it} selected narrow={false} line={doc.view === "source"} block={blocksOf(doc.text)[blockIndex(blocksOf(doc.text), it.from)]} />
        ) : it.kind === "conflict" ? (
          <ConflictCard doc={doc} item={it} selected narrow={false} />
        ) : it.kind === "proposal" ? (
          <ProposalCard doc={doc} p={it.proposal} selected tag={tag}>
            <RelatedLine doc={doc} item={it} />
          </ProposalCard>
        ) : null}
        <button type="button" className="am-btn w-full !rounded-t-none" onClick={() => selectItem(doc.id, null)}>
          Close <kbd className="am-kbd">Esc</kbd>
        </button>
      </div>
    </div>
  );
}
