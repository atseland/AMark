import { useEffect, useState } from "react";
import { useOverlayGuard } from "../browser/overlay";
import { answerPastePrompt, usePastePrompt } from "./paste";

/** Asks what to do with front matter at the start of pasted text. */
export function PasteFrontMatterDialog() {
  const { open, preview } = usePastePrompt();
  const [remember, setRemember] = useState(false);
  useOverlayGuard(open);
  useEffect(() => {
    if (open) setRemember(false);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") answerPastePrompt(null, false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-overlay" onMouseDown={() => answerPastePrompt(null, false)}>
      <div role="dialog" aria-modal="true" aria-label="Pasted front matter" onMouseDown={(e) => e.stopPropagation()} className="max-h-[calc(100vh-24px)] w-[440px] max-w-[92vw] overflow-y-auto rounded-xl border border-line bg-panel p-5 shadow-2xl">
        <h2 className="text-[15px] font-semibold">The pasted text starts with front matter</h2>
        <pre className="mt-3 max-h-36 overflow-auto rounded-md bg-bg p-2.5 font-mono text-[12px] text-muted">{preview}</pre>
        <label className="mt-3 flex cursor-pointer items-center gap-2 text-[12.5px] text-muted">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} className="accent-[var(--accent)]" />
          Remember my choice (Settings: paste_front_matter_mode)
        </label>
        <div className="mt-4 flex justify-end gap-2">
          <button className="rounded-md px-3 py-1.5 text-[13px] text-muted hover:bg-hover hover:text-fg" onClick={() => answerPastePrompt(null, false)}>
            Cancel
          </button>
          <button className="rounded-md border border-control px-3 py-1.5 text-[13px] hover:bg-hover" onClick={() => answerPastePrompt("keep", remember)}>
            Keep it
          </button>
          <button autoFocus className="rounded-md bg-primary px-3.5 py-1.5 text-[13px] font-medium text-primary-fg" onClick={() => answerPastePrompt("strip", remember)}>
            Paste without it
          </button>
        </div>
      </div>
    </div>
  );
}
