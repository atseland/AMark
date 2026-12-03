import { useEffect, useMemo, useState } from "react";
import { useDocuments } from "../../stores/documents";
import { useSettings } from "../../stores/settings";
import { getEditor } from "../editor/formatCommands";
import { buildTree, extractHeadings, headingAtLine, type OutlineNode } from "./headings";
import { countsByHeading } from "../review/places";
import { useSession } from "../review/session";

const DEPTHS = [1, 2, 3, 4, 5, 6];

function Row({ node, base, active, onPick, counts }: { node: OutlineNode; base: number; active: number; onPick: (n: OutlineNode) => void; counts: number[] }) {
  const { heading } = node;
  const open = counts[node.index] ?? 0;
  return (
    <>
      <li>
        <button
          type="button"
          onClick={() => onPick(node)}
          title={heading.text}
          aria-current={active === node.index ? "location" : undefined}
          style={{ paddingLeft: 12 + (heading.level - base) * 12 }}
          className={`flex w-full items-center gap-2 py-[3px] pr-3 text-left text-[12.5px] hover:bg-hover hover:text-fg ${
            active === node.index ? "bg-selected font-medium text-fg shadow-[inset_3px_0_0_var(--accent)]" : "text-muted"
          }`}
        >
          <span className="min-w-0 flex-1 truncate">{heading.text}</span>
          {open > 0 && (
            <span className="shrink-0 text-[12px] font-semibold tabular-nums" data-testid="outline-count">
              <span aria-hidden>{open}</span>
              <span className="sr-only">
                , {open} {open === 1 ? "item" : "items"} to review
              </span>
            </span>
          )}
        </button>
      </li>
      {node.children.map((c) => (
        <Row key={c.index} node={c} base={base} active={active} onPick={onPick} counts={counts} />
      ))}
    </>
  );
}

export function OutlineTab() {
  const doc = useDocuments((s) => s.docs.find((d) => d.id === s.activeId));
  const text = doc?.text;
  const docId = doc?.id;
  const view = doc?.view;
  const depth = useSettings((s) => s.prefs.outline_depth) ?? 6;
  const update = useSettings((s) => s.update);
  const headings = useMemo(() => (text !== undefined ? extractHeadings(text) : []), [text]);
  const base = headings.length ? Math.min(...headings.map((h) => h.level)) : 1;
  // Depth counts levels below the shallowest heading present, so a document starting at H2 still shows.
  const tree = useMemo(() => buildTree(headings, base + depth - 1), [headings, base, depth]);
  const [active, setActive] = useState(-1);
  // During a review each heading says how many items sit under it.
  const session = useSession((s) => (docId ? s.byDoc[docId] : undefined));
  const counts = useMemo(() => (session?.open && text !== undefined ? countsByHeading(text, headings.map((h) => h.line), session.items) : []), [session, text, headings]);

  // Track which heading the viewport is in (scroll listener supplied by the visible editor).
  useEffect(() => {
    setActive(-1);
    if (!docId || !view) return;
    let off: (() => void) | undefined;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const attach = (tries: number) => {
      const nav = getEditor(docId, view)?.outline;
      if (!nav) {
        if (tries < 30 && !cancelled) timer = setTimeout(() => attach(tries + 1), 100);
        return;
      }
      off = nav.subscribe((at) => setActive(at.index !== undefined ? at.index : at.line !== undefined ? headingAtLine(headings, at.line) : -1));
    };
    attach(0);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      off?.();
    };
  }, [docId, view, headings]);

  if (!doc) return <p className="p-4 text-center text-[12px] text-faint">No document open.</p>;
  if (!headings.length) return <p className="p-4 text-center text-[12px] text-faint">No headings in this document.</p>;
  const pick = (n: OutlineNode) => {
    setActive(n.index);
    getEditor(doc.id, doc.view)?.outline?.reveal(n.index, n.heading.line);
  };
  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center gap-2 px-3 py-1.5 text-[12px] text-muted">
        <label htmlFor="outline-depth">Show</label>
        <select
          id="outline-depth"
          value={depth}
          onChange={(e) => void update({ outline_depth: Number(e.target.value) })}
          className="rounded border border-control bg-bg px-1 py-0.5 text-[12px] text-fg"
        >
          {DEPTHS.map((d) => (
            <option key={d} value={d}>
              {d} level{d === 1 ? "" : "s"}
            </option>
          ))}
        </select>
      </div>
      <ul className="min-h-0 flex-1 overflow-y-auto py-1" aria-label="Outline">
        {tree.map((n) => (
          <Row key={n.index} node={n} base={base} active={active} onPick={pick} counts={counts} />
        ))}
      </ul>
    </div>
  );
}
