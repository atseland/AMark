/**
 * Proposals that have no place in the open document: those for files that do not exist yet (they get
 * their cards at the top of the margin), and, with `withMine`, the open document's own as a plain
 * list (where they are not numbered in a review).
 */
import { useEffect, useMemo, useState } from "react";
import { ipc } from "../../lib/ipc";
import { basename } from "../../lib/paths";
import type { Doc } from "../../stores/documents";
import { useFolder } from "../../stores/folder";
import { ProposalCard } from "./ProposalCard";
import { folderCounts, useProposals } from "./store";

export function ProposalsSection({ doc, withMine = true }: { doc?: Doc; withMine?: boolean }) {
  const open = useProposals((s) => s.open);
  const folder = useFolder((s) => s.folder);
  const mine = useMemo(() => (withMine && doc ? open.filter((p) => p.path === doc.path) : []), [open, doc, withMine]);
  const others = useMemo(() => Object.keys(folderCounts(open, folder)).filter((path) => path !== doc?.path), [open, folder, doc?.path]);
  // Proposals for a file that does not exist yet have no document to sit in: they get their own cards.
  const [missing, setMissing] = useState<ReadonlySet<string>>(new Set());
  const otherKey = others.join("\u0000");
  useEffect(() => {
    let live = true;
    void Promise.all(others.map((path) => ipc.pathKind(path).then((k) => (k === "missing" ? path : null), () => null))).then((list) => {
      if (live) setMissing(new Set(list.filter((x): x is string => x !== null)));
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [otherKey, open]);
  if (!mine.length && !missing.size) return null;
  return (
    <div className="flex flex-col gap-2" data-testid="proposals-section">
      {doc && mine.map((p) => <ProposalCard key={p.id} doc={doc} p={p} />)}
      {[...missing].map((path) => (
        <div key={path} className="flex flex-col gap-1" data-testid="proposals-new-file">
          <div className="text-[12px] font-semibold">New file {basename(path)} (does not exist yet)</div>
          {open
            .filter((p) => p.path === path)
            .map((p) => (
              <ProposalCard key={p.id} doc={{ text: "", savedText: "" }} p={p} />
            ))}
        </div>
      ))}
    </div>
  );
}
