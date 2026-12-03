import { useEffect, useMemo, useState } from "react";
import { useDocuments } from "../../stores/documents";
import { useSettings } from "../../stores/settings";
import { getEditor } from "../editor/formatCommands";
import { buildTree, extractHeadings, headingAtLine, type OutlineNode } from "./headings";

const DEPTHS = [1, 2, 3, 4, 5, 6];

function Row({ node, base, active, onPick }: { node: OutlineNode; base: number; active: number; onPick: (n: OutlineNode) => void }) {
  const { heading } = node;
  return (
    <>
      <li>
        <button
          type="button"
          onClick={() => onPick(node)}
          title={heading.text}
          aria-current={active === node.index ? "location" : undefined}
          style={{ paddingLeft: 12 + (heading.level - base) * 12 }}
          className={`block w-full truncate py-[3px] pr-3 text-left text-[12.5px] hover:bg-hover hover:text-fg ${
            active === node.index ? "bg-selected font-medium text-fg" : "text-muted"
          }`}
        >
          {heading.text}
        </button>
      </li>
      {node.children.map((c) => (
        <Row key={c.index} node={c} base={base} active={active} onPick={onPick} />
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
      <div className="flex shrink-0 items-center gap-2 px-3 py-1.5 text-[11.5px] text-muted">
        <label htmlFor="outline-depth">Show</label>
        <select
          id="outline-depth"
          value={depth}
          onChange={(e) => void update({ outline_depth: Number(e.target.value) })}
          className="rounded border border-control bg-bg px-1 py-0.5 text-[11.5px] text-fg"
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
          <Row key={n.index} node={n} base={base} active={active} onPick={pick} />
        ))}
      </ul>
    </div>
  );
}
