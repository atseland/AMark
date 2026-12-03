/**
 * A saved version drawn like the Formatted view, read only. react-markdown builds elements (raw HTML
 * and comments are dropped), images are named instead of loaded, links go nowhere.
 */
import { memo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { stripMarkers } from "../comments/markers";
import { splitFrontMatter } from "../editor/fidelity";
import { rehypeMarks, SENTINELS } from "./marked";

const components: Components = {
  a: ({ href, children }) => (
    <a href={href} title={href} onClick={(e) => e.preventDefault()} onAuxClick={(e) => e.preventDefault()}>
      {children}
    </a>
  ),
  img: ({ alt, src }) => (
    <span className="version-image" title={typeof src === "string" ? src : undefined}>
      Image: {alt || (typeof src === "string" ? src : "")}
    </span>
  ),
};

export const RenderedVersion = memo(function RenderedVersion({ text }: { text: string }) {
  const { front, body } = splitFrontMatter(stripMarkers(text));
  const head = front.replace(/^\uFEFF/, "").replace(SENTINELS, "").trim();
  return (
    <div className="version-render" data-testid="version-rendered">
      {head && <pre className="version-front">{head}</pre>}
      {/* Cite comments are bookkeeping (and raw HTML, which is not drawn anyway). */}
      <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeMarks]} components={components}>
        {withoutCiteComments(body)}
      </ReactMarkdown>
    </div>
  );
});

/** Footnotes keep their Markdown (the renderer numbers them); only the cite comments go. */
const withoutCiteComments = (text: string) => (text.includes("amark-cite") ? text.replace(/[ \t]*<!--\s*amark-cite\s+\{[^]*?\}\s*-->/g, "") : text);
