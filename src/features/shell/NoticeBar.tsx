/** One notice above the document; the others are counted ("+1 notice") and can be chosen from there. */
import { useEffect, useState, type ReactNode } from "react";
import { PopupMenu } from "../../components/PopupMenu";
import { Icon } from "../../components/Icon";
import type { Doc } from "../../stores/documents";
import { PolicyBanner } from "../policy/PolicyBanner";
import { OutsideBanner } from "../proposals/OutsideBanner";
import { ConflictNotice, MissingBanner } from "../review/Banners";
import { NOTICE_NAMES, useNotices, type NoticeId } from "./notices";

function Notice({ id, doc }: { id: NoticeId; doc: Doc }): ReactNode {
  if (id === "conflict") return <ConflictNotice doc={doc} />;
  if (id === "policy") return <PolicyBanner doc={doc} />;
  if (id === "outside") return <OutsideBanner doc={doc} />;
  return <MissingBanner doc={doc} />;
}

export function NoticeBar({ doc }: { doc: Doc }) {
  const ids = useNotices(doc);
  const [chosen, setChosen] = useState<NoticeId | null>(null);
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  useEffect(() => setChosen(null), [doc.id]);
  // A conflict comes first whatever was chosen before it arrived: it has to be settled first.
  const conflict = ids.includes("conflict");
  useEffect(() => {
    if (conflict) setChosen(null);
  }, [conflict]);
  if (!ids.length) return null;
  const shown = chosen && ids.includes(chosen) ? chosen : ids[0]!;
  const others = ids.filter((i) => i !== shown);
  return (
    <div className={`max-h-[45vh] shrink-0 overflow-y-auto border-b border-line bg-app pb-1.5`} data-testid="notice-bar" data-notice={shown}>
      <Notice key={`${doc.id}:${shown}`} id={shown} doc={doc} />
      {others.length > 0 && (
        <div className="mx-3 my-1.5 flex">
          <button
            type="button"
            className="am-btn !h-6 !rounded-full"
            data-testid="notice-more"
            aria-haspopup="menu"
            aria-expanded={menu !== null}
            aria-label={`${others.length} more notice${others.length === 1 ? "" : "s"}: ${others.map((i) => NOTICE_NAMES[i]).join(", ")}`}
            onClick={(e) => setMenu(menu ? null : e.currentTarget)}
          >
            +{others.length} notice{others.length === 1 ? "" : "s"}
            <Icon name="chevronDown" size={12} />
          </button>
          {menu && <PopupMenu anchor={menu} label="Other notices" testId="notice-menu" items={others.map((i) => ({ key: i, label: NOTICE_NAMES[i], onSelect: () => setChosen(i) }))} onClose={() => setMenu(null)} />}
        </div>
      )}
    </div>
  );
}
