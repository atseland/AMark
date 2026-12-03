import { useEffect, useMemo, useRef, useState } from "react";
import { useDocuments, type Doc } from "../../stores/documents";
import { useSettings } from "../../stores/settings";
import { splitFrontMatter } from "../editor/fidelity";
import { frontLine, frontParts, joinFront, validateYaml } from "./yaml";

/**
 * Formatted view: the document's YAML front matter as a line inside the document, collapsed, that
 * opens into a panel. The text is edited as text and checked as YAML; what is typed is always kept (an error only warns), so a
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

  const toggle = () => void update({ front_matter_open: !open });
  return (
    <div data-testid="front-matter" className="amark-column pt-6 !text-[12px]">
      {!open ? (
        <button
          type="button"
          className={`flex max-w-full items-center gap-1.5 rounded border px-2 py-[3px] text-left font-mono text-[12px] text-faint hover:bg-hover hover:text-fg ${error ? "border-danger" : "border-line"}`}
          aria-expanded={false}
          aria-label={`Front matter${error ? ", invalid YAML" : ""}: ${frontLine(text)}`}
          title="Show the front matter"
          onClick={toggle}
        >
          <span aria-hidden>▸</span>
          <span className="shrink-0 font-sans">Front matter ·</span>
          <span className="min-w-0 truncate">{frontLine(text)}</span>
          {error && <span className="shrink-0 font-sans font-semibold text-danger">invalid YAML</span>}
        </button>
      ) : (
        <div className={`rounded-lg border ${error ? "border-danger" : "border-line"} bg-app`}>
          <button type="button" className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12px] text-muted hover:text-fg" aria-expanded onClick={toggle}>
            <span aria-hidden className="inline-block w-3 text-faint">
              ▾
            </span>
            <span className="font-semibold">Front matter</span>
            {error && <span className="ml-auto text-danger">Invalid YAML</span>}
          </button>
          <div className="border-t border-line px-3 py-2">
            <textarea
              aria-label="Front matter (YAML)"
              value={text}
              rows={rows}
              spellCheck={false}
              onChange={(e) => edit(e.target.value)}
              className="block w-full resize-none rounded-md border border-control bg-bg px-2.5 py-2 font-mono text-[12.5px] leading-[1.55] text-fg outline-none focus:border-accent"
            />
            <div role={error ? "alert" : "status"} className={`mt-1.5 text-[12px] ${error ? "text-danger" : "text-faint"}`}>
              {error ?? "Valid YAML"}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
