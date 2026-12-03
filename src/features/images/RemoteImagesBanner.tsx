import { useDeferredValue, useMemo } from "react";
import type { Doc } from "../../stores/documents";
import { remoteImageHosts } from "./links";
import { useImages } from "./store";

/**
 * Remote images are never loaded by the main webview. This bar lists the hosts a document links to
 * and loads them (through Rust, size and type limited) once the user allows a host for this session.
 */
export function RemoteImagesBanner({ doc }: { doc: Doc }) {
  const text = useDeferredValue(doc.text);
  const hosts = useMemo(() => (text.includes("http") ? remoteImageHosts(text) : []), [text]);
  const allowed = useImages((s) => s.allowed[doc.id]);
  const allow = useImages((s) => s.allowHost);
  const pending = hosts.filter((h) => !allowed?.includes(h));
  if (doc.view !== "formatted" || pending.length === 0) return null;
  return (
    <div data-testid="remote-images" className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-line bg-hover px-4 py-1.5 text-[12.5px]">
      <span className="text-muted">This document links to images on the web, which are not loaded automatically.</span>
      {pending.map((h) => (
        <button key={h} className="rounded-md border border-control bg-panel px-2 py-0.5 text-accent hover:bg-selected" onClick={() => allow(doc.id, h)}>
          Load images from {h}
        </button>
      ))}
    </div>
  );
}
