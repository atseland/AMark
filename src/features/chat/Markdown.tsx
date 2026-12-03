import { memo } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { browserIpc } from "../../lib/ipc";

/** Host of a URL for display, or null when it is not an absolute http(s) URL. */
export function imageHost(src: string): string | null {
  try {
    const u = new URL(src);
    return u.protocol === "http:" || u.protocol === "https:" ? u.host : null;
  } catch {
    return null;
  }
}

/**
 * Chat Markdown comes from the model, which may have read hostile pages: an image URL is a
 * request to a server of its choosing (it can carry data). So remote images are never loaded in
 * the app (the page CSP forbids it as well); a placeholder opens the URL in the default browser
 * when the user clicks it. Inline `data:image/` images are self-contained and shown.
 */
export function ChatImage({ src, alt }: { src?: string; alt?: string }) {
  const url = typeof src === "string" ? src : "";
  if (/^data:image\/(png|jpe?g|gif|webp);/i.test(url)) {
    return <img src={url} alt={alt ?? ""} className="my-1 max-h-72 max-w-full rounded" />;
  }
  const host = imageHost(url);
  return (
    <button
      type="button"
      data-testid="chat-image-placeholder"
      title={url}
      disabled={!host}
      onClick={() => host && void browserIpc.openExternal(url)}
      className="my-1 inline-flex max-w-full items-center gap-1 rounded border border-control px-2 py-0.5 text-[12px] text-muted hover:bg-hover disabled:opacity-60"
    >
      <span className="truncate">{alt ? `${alt} — ` : ""}Open image ({host ?? "blocked"})</span>
    </button>
  );
}

/** react-markdown strips `data:` URLs; keep the inline raster images ChatImage knows how to show. */
function urlTransform(url: string, key: string): string {
  if (key === "src" && /^data:image\/(png|jpe?g|gif|webp);/i.test(url)) return url;
  return defaultUrlTransform(url);
}

const components: Components = {
  a: ({ href, children }) => (
    <a
      href={href}
      title={href}
      className="text-accent underline decoration-accent/40 underline-offset-2"
      onClick={(e) => {
        // Never navigate the app window; links open in the default browser.
        e.preventDefault();
        if (href && /^https?:/i.test(href)) void browserIpc.openExternal(href);
      }}
      onAuxClick={(e) => e.preventDefault()}
    >
      {children}
    </a>
  ),
  img: ({ src, alt }) => <ChatImage src={typeof src === "string" ? src : undefined} alt={alt} />,
  p: ({ children }) => <p className="my-1.5 first:mt-0 last:mb-0">{children}</p>,
  ul: ({ children }) => <ul className="my-1.5 list-disc pl-5">{children}</ul>,
  ol: ({ children }) => <ol className="my-1.5 list-decimal pl-5">{children}</ol>,
  li: ({ children }) => <li className="my-0.5">{children}</li>,
  h1: ({ children }) => <h3 className="mt-3 mb-1 text-[15px] font-semibold">{children}</h3>,
  h2: ({ children }) => <h3 className="mt-3 mb-1 text-[14px] font-semibold">{children}</h3>,
  h3: ({ children }) => <h4 className="mt-2 mb-1 text-[13px] font-semibold">{children}</h4>,
  h4: ({ children }) => <h4 className="mt-2 mb-1 text-[13px] font-semibold">{children}</h4>,
  blockquote: ({ children }) => <blockquote className="my-1.5 border-l-2 border-line pl-3 text-muted">{children}</blockquote>,
  hr: () => <hr className="my-2 border-line" />,
  table: ({ children }) => (
    <div className="my-2 overflow-x-auto">
      <table className="border-collapse text-[12px]">{children}</table>
    </div>
  ),
  th: ({ children }) => <th className="border border-line px-2 py-1 text-left font-medium">{children}</th>,
  td: ({ children }) => <td className="border border-line px-2 py-1">{children}</td>,
  pre: ({ children }) => <pre className="my-2 overflow-x-auto rounded-md bg-[var(--code-bg)] p-2 font-mono text-[12px] leading-snug">{children}</pre>,
  code: ({ className, children }) =>
    className ? (
      <code className={className}>{children}</code>
    ) : (
      <code className="rounded bg-[var(--code-bg)] px-1 py-px font-mono text-[12px]">{children}</code>
    ),
};

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="break-words select-text">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components} urlTransform={urlTransform}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
