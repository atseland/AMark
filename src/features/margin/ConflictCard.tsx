/**
 * The conflict with the file on disk as a card of the margin (board A9): both versions of the
 * passage, and the choice between them. The one that is not kept is saved in Versions.
 */
import type { ReactNode } from "react";
import { Icon } from "../../components/Icon";
import type { Doc } from "../../stores/documents";
import { useLayout } from "../../stores/layout";
import { useUi } from "../../stores/ui";
import { diffText } from "../review/diff";
import type { ReviewItem } from "../review/items";
import { resolveConflict } from "../review/service";
import { select } from "./ChangeCards";

/** `text` with what the other side does not have underlined. */
function Marked({ from, to, mark }: { from: string; to: string; mark: boolean }) {
  if (!mark) return <>{to || "(nothing)"}</>;
  const out: ReactNode[] = [];
  let at = 0;
  diffText(from, to).forEach((h, i) => {
    if (h.bFrom > at) out.push(to.slice(at, h.bFrom));
    if (h.bTo > h.bFrom)
      out.push(
        <ins key={i} className="am-ins am-ins-incoming">
          {to.slice(h.bFrom, h.bTo)}
        </ins>,
      );
    at = h.bTo;
  });
  out.push(to.slice(at));
  return <>{to ? out : "(nothing)"}</>;
}

const box = "max-h-40 overflow-y-auto rounded-md bg-surface px-2 py-1.5 break-words whitespace-pre-wrap select-text";

export function ConflictCard({ doc, item, selected, narrow }: { doc: Doc; item: Extract<ReviewItem, { kind: "conflict" }>; selected: boolean; narrow: boolean }) {
  const { passage } = item;
  const when = new Date(item.entry.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const settle = (choice: "theirs" | "mine") =>
    void resolveConflict(doc.id, choice).then((ok) => {
      if (ok) useUi.getState().notify(choice === "theirs" ? "Using the version on disk. Your version is saved in Versions." : "Kept your version. The text that was on disk is saved in Versions.");
    });
  const compact = narrow && !selected;
  return (
    <div className="am-card flex flex-col gap-1.5 !border-2 !border-danger px-2.5 py-2 text-[12px]" data-item={item.id} data-testid="conflict-card" data-selected={selected || undefined} role="group" aria-label="Conflicting outside change" onClick={() => select(doc, item)}>
      <button type="button" className="flex items-center gap-1.5 self-start font-semibold" aria-pressed={selected} onClick={(e) => (e.stopPropagation(), select(doc, item))}>
        <Icon name="alert" size={14} className="text-danger" />
        Conflicting outside change
      </button>
      {!compact && (
        <>
          <div className="text-faint">This file changed outside AMark, in the same place as your edits.</div>
          <div>
            <b>On disk</b> · seen {when}
          </div>
          <div className={box} data-testid="conflict-disk">
            <Marked from={passage.mine} to={passage.theirs} mark />
          </div>
          <div>
            <b>Yours</b> · kept until you choose
          </div>
          <div className={box} data-testid="conflict-yours">
            <Marked from={passage.theirs} to={passage.mine} mark={false} />
          </div>
          <button type="button" className="am-btn self-start" data-testid="conflict-theirs" title="Replace the text in the editor with the text on disk. Yours is saved as a version first." onClick={(e) => (e.stopPropagation(), settle("theirs"))}>
            Use the version on disk
          </button>
          <button type="button" className="am-btn am-btn-primary self-start" data-testid="conflict-mine" title="Save your text over the file. The text on disk is already saved as a version." onClick={(e) => (e.stopPropagation(), settle("mine"))}>
            Keep my version
          </button>
          <div className="text-faint">
            The text you don&apos;t keep is saved in{" "}
            <button type="button" className="text-accent underline" onClick={(e) => (e.stopPropagation(), useLayout.getState().showSide("versions"))}>
              Versions
            </button>
            .
          </div>
        </>
      )}
    </div>
  );
}
