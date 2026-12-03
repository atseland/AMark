/** The margin while an old version is read (board A10): it pauses, and says why. */
import { useMemo } from "react";
import type { Doc } from "../../stores/documents";
import { decidable } from "../review/ledger";
import { useSession } from "../review/session";
import { commentCount } from "../margin/items";
import { markedMarkdown } from "./marked";
import { useVersions, versionLabel } from "./store";

const many = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

export function VersionPaused({ doc }: { doc: Doc }) {
  const v = useVersions((s) => s.viewing[doc.id]);
  const items = useSession((s) => s.byDoc[doc.id]?.items);
  const differences = useMemo(() => (v ? markedMarkdown(v.snapshot.content, doc.text).differences : 0), [v, doc.text]);
  if (!v) return null;
  const pending = (items ?? []).filter((i) => decidable(i.kind)).length;
  const comments = commentCount(doc.text);
  const waits = [pending ? many(pending, "pending change") : "", comments ? many(comments, "comment") : ""].filter(Boolean).join(" and ");
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-2.5 text-[12px]" data-testid="version-paused">
      <section className="am-card px-2.5 py-2">
        <h3 className="mb-1 font-semibold">{versionLabel(v.snapshot)} → now</h3>
        <p>
          {many(differences, "difference")}. <del className="am-del">Struck through</del> is only in the old version, <ins className="am-ins am-ins-new">underlined</ins> only in the current text.
        </p>
        <p className="mt-1.5 text-faint">Nothing can be accepted or rejected here. To decide change by change, use “Compare with this in review”.</p>
      </section>
      <section className="am-card px-2.5 py-2">
        <h3 className="mb-1 font-semibold">The margin is paused</h3>
        <p className="text-faint">{waits ? `${waits} belong to the current text and come back when you leave this version.` : "It belongs to the current text and comes back when you leave this version."}</p>
      </section>
    </div>
  );
}
