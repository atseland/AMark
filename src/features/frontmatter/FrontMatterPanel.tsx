import { useEffect, useMemo, useRef, useState } from "react";
import { useDocuments, type Doc } from "../../stores/documents";
import { useSettings } from "../../stores/settings";
import { splitFrontMatter } from "../editor/fidelity";
import { frontParts, frontSummary, joinFront, validateYaml } from "./yaml";

/**
 * Formatted view: the document's YAML front matter as a collapsible panel above the page. The text
 * is edited as text and checked as YAML; what is typed is always kept (an error only warns), so a
 * half-written line is never lost.
 */
export function FrontMatterPanel({ doc }: { doc: Doc }) {
  const open = useSettings((s) => s.prefs.front_matter_open === true);
  const update = useSettings((s) => s.update);
  const { front, body } = useMemo(() => splitFrontMatter(doc.text), [doc.text]);
  const parts = useMemo(() => frontParts(front), [front]);
  const [text, setText] = useState(parts?.yaml ?? "");
  const written = useRef(parts?.yaml ?? "");

  // Text changed from elsewhere (Source view, an agent, the file on disk): follow it.
  useEffect(() => {
    if (parts && parts.yaml !== written.current) {
      written.current = parts.yaml;
      setText(parts.yaml);
    }
  }, [parts]);

  if (!parts) return null;
  const error = validateYaml(text);
  const rows = Math.min(18, Math.max(3, text.split("\n").length + 1));

  const edit = (next: string) => {
    setText(next);
    written.current = next;
    const current = splitFrontMatter(useDocuments.getState().docs.find((d) => d.id === doc.id)?.text ?? doc.text);
    const p = frontParts(current.front) ?? parts;
    useDocuments.getState().setText(doc.id, joinFront(p, next) + current.body);
  };
  void body;

  return (
    <div data-testid="front-matter" className="amark-column pt-3">
      <div className={`rounded-lg border ${error ? "border-danger/50" : "border-line"} bg-panel`}>
        <button
          className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12px] text-muted hover:text-fg"
          aria-expanded={open}
          onClick={() => void update({ front_matter_open: !open })}
        >
          <span className="inline-block w-3 text-faint">{open ? "▾" : "▸"}</span>
          <span className="font-medium tracking-wide uppercase">Front matter</span>
          {!open && <span className="min-w-0 flex-1 truncate text-faint">{frontSummary(text)}</span>}
          {error && <span className="ml-auto text-danger">{open ? "Invalid YAML" : "!"}</span>}
        </button>
        {open && (
          <div className="border-t border-line px-3 py-2">
            <textarea
              aria-label="Front matter (YAML)"
              value={text}
              rows={rows}
              spellCheck={false}
              onChange={(e) => edit(e.target.value)}
              className="block w-full resize-none rounded-md bg-bg px-2.5 py-2 font-mono text-[12.5px] leading-[1.55] text-fg outline-none focus:ring-1 focus:ring-accent"
            />
            <div role={error ? "alert" : "status"} className={`mt-1.5 text-[11.5px] ${error ? "text-danger" : "text-faint"}`}>
              {error ?? "Valid YAML"}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
