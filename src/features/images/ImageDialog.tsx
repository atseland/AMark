import { useEffect, useRef, useState } from "react";
import { errorMessage, imageIpc } from "../../lib/ipc";
import { useOverlayGuard } from "../browser/overlay";
import { importSource, insertIntoDocument } from "./insert";
import { useImageDialog } from "./store";

/** Mod-Shift-I: insert an image by path or address, with alt text. Local files are copied beside the document. */
export function ImageDialog() {
  const { open, docId, hide } = useImageDialog();
  useOverlayGuard(open);
  const [source, setSource] = useState("");
  const [alt, setAlt] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const first = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setSource("");
    setAlt("");
    setError(null);
    setBusy(false);
    requestAnimationFrame(() => first.current?.focus());
  }, [open]);

  if (!open || !docId) return null;

  const submit = async () => {
    if (!source.trim()) return setError("Enter a file path or a web address.");
    setBusy(true);
    setError(null);
    try {
      const md = await importSource(docId, source, alt);
      hide();
      insertIntoDocument(docId, md);
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };
  const choose = async () => {
    const p = await imageIpc.pickFile().catch(() => null);
    if (p) setSource(p);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-overlay" onMouseDown={hide}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Insert image"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") hide();
          if (e.key === "Enter") void submit();
        }}
        className="max-h-[calc(100vh-24px)] w-[440px] max-w-[92vw] overflow-y-auto rounded-xl border border-line bg-panel p-5 shadow-2xl"
      >
        <h2 className="text-[15px] font-semibold">Insert image</h2>
        <label className="mt-4 block text-[11px] font-medium tracking-wide text-faint uppercase" htmlFor="img-src">
          File path or web address
        </label>
        <div className="mt-1.5 flex gap-2">
          <input
            id="img-src"
            ref={first}
            value={source}
            onChange={(e) => setSource(e.target.value)}
            placeholder="/path/to/picture.png or https://…"
            spellCheck={false}
            className="min-w-0 flex-1 rounded-md border border-control bg-bg px-2.5 py-1.5 text-[13px] outline-none focus:border-accent"
          />
          <button className="rounded-md border border-control px-2.5 text-[12.5px] text-muted hover:bg-hover hover:text-fg" onClick={() => void choose()}>
            Choose…
          </button>
        </div>
        <label className="mt-3 block text-[11px] font-medium tracking-wide text-faint uppercase" htmlFor="img-alt">
          Alt text
        </label>
        <input
          id="img-alt"
          value={alt}
          onChange={(e) => setAlt(e.target.value)}
          placeholder="Describe the picture"
          className="mt-1.5 w-full rounded-md border border-control bg-bg px-2.5 py-1.5 text-[13px] outline-none focus:border-accent"
        />
        <p className="mt-2 text-[11.5px] text-faint">A file is copied into the document's image folder and linked by its relative path. A web address is linked as it is.</p>
        {error && (
          <div role="alert" className="mt-3 rounded-lg border border-danger/40 bg-danger/10 p-2.5 text-[12.5px] text-danger">
            {error}
          </div>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <button className="rounded-md px-3 py-1.5 text-[13px] text-muted hover:bg-hover hover:text-fg" onClick={hide}>
            Cancel
          </button>
          <button className="rounded-md bg-primary px-3.5 py-1.5 text-[13px] font-medium text-primary-fg disabled:opacity-50" disabled={busy} onClick={() => void submit()}>
            Insert
          </button>
        </div>
      </div>
    </div>
  );
}
