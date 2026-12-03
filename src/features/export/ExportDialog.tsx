import { useEffect } from "react";
import { ipc } from "../../lib/ipc";
import { useUi } from "../../stores/ui";
import { useOverlayGuard } from "../browser/overlay";
import { FORMATS } from "./run";
import { useExport } from "./store";

function Check({ checked, onChange, label, hint }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string }) {
  return (
    <label className="flex cursor-pointer items-start gap-2.5 py-1.5">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="mt-[3px] accent-[var(--accent)]" />
      <span>
        <span className="block text-[13px]">{label}</span>
        {hint && <span className="block text-[11.5px] text-faint">{hint}</span>}
      </span>
    </label>
  );
}

/** File > Export…: format, what to include, and the result. Guarded so it can sit over the native browser view. */
export function ExportDialog() {
  const s = useExport();
  useOverlayGuard(s.open);

  useEffect(() => {
    if (!s.open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") useExport.getState().hide();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [s.open]);

  if (!s.open) return null;
  const missingPandoc = s.tools !== null && !s.tools.pandoc.path;
  const missingTypst = s.tools !== null && s.format === "pdf" && !s.tools.typst.path;
  const missing = missingPandoc || missingTypst;
  const names = [...(missingPandoc ? ["pandoc"] : []), ...(missingTypst ? ["typst"] : [])];
  const needed = missingPandoc && missingTypst ? "pandoc and typst were" : missingPandoc ? "pandoc was" : "typst (needed for PDF) was";
  const settings = () => {
    s.hide();
    useUi.getState().openSettings("tools");
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-overlay" onMouseDown={s.hide}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Export"
        onMouseDown={(e) => e.stopPropagation()}
        className="max-h-[calc(100vh-24px)] w-[420px] max-w-[92vw] overflow-y-auto rounded-xl border border-line bg-panel p-5 shadow-2xl"
      >
        <h2 className="text-[15px] font-semibold">Export</h2>
        <div className="mt-4 text-[11px] font-medium tracking-wide text-faint uppercase">Format</div>
        <div className="mt-1.5 flex gap-1.5" role="radiogroup" aria-label="Format">
          {FORMATS.map((f) => (
            <button
              key={f.id}
              role="radio"
              aria-checked={s.format === f.id}
              onClick={() => s.set({ format: f.id })}
              className={`flex-1 rounded-lg border px-2 py-2 text-[12.5px] ${s.format === f.id ? "border-accent bg-accent/10 font-medium text-fg" : "border-control text-muted hover:bg-hover hover:text-fg"}`}
            >
              {f.label}
            </button>
          ))}
        </div>
        <div className="mt-4 text-[11px] font-medium tracking-wide text-faint uppercase">Include</div>
        <Check
          checked={s.includeComments}
          onChange={(v) => s.set({ includeComments: v })}
          label="Comments"
          hint={s.format === "docx" ? "Word comments with author, date and replies." : "A numbered list of comments at the end."}
        />
        <Check
          checked={s.includeTrackChanges}
          onChange={(v) => s.set({ includeTrackChanges: v })}
          label="Track changes"
          hint={s.format === "docx" ? "Insertions and deletions as Word tracked changes." : "Insertions underlined, deletions struck through."}
        />
        {missing && (
          <div role="alert" className="mt-3 rounded-lg border border-danger/40 bg-danger/10 p-3 text-[12.5px]">
            <div className="font-medium text-danger">{needed} not found</div>
            <div className="mt-1 text-muted">Install {names.length > 1 ? "them" : "it"} with:</div>
            <code className="mt-1.5 block rounded bg-hover px-2 py-1 text-[12px] select-all">brew install {names.join(" ")}</code>
            <button type="button" className="mt-2 rounded text-[12px] text-accent underline underline-offset-2" onClick={settings}>
              Already installed? Set the path in Settings › Tools
            </button>
          </div>
        )}
        {s.error && (
          <pre role="alert" className="mt-3 max-h-32 overflow-auto rounded-lg border border-danger/40 bg-danger/10 p-3 text-[11.5px] break-words whitespace-pre-wrap text-danger">
            {s.error}
          </pre>
        )}
        {s.result && (
          <div role="status" className="mt-3 rounded-lg border border-line bg-hover p-3 text-[12.5px]">
            <div className="font-medium">Exported</div>
            <div className="mt-0.5 break-all text-muted" title={s.result.path}>
              {s.result.path}
            </div>
            {(s.result.skipped?.length ?? 0) > 0 && (
              <div className="mt-1 text-[11.5px] text-faint" data-testid="export-skipped">
                {s.result.skipped.length} image(s) left out (not permitted):
                <ul className="list-disc pl-4 break-all">
                  {s.result.skipped.slice(0, 6).map((x) => (
                    <li key={x}>{x}</li>
                  ))}
                </ul>
              </div>
            )}
            {s.result.warnings.filter((w) => !w.startsWith("image left out:")).length > 0 && (
              <div className="mt-1 text-[11.5px] text-faint">{s.result.warnings.filter((w) => !w.startsWith("image left out:")).length} warning(s)</div>
            )}
            <button className="mt-2 text-[12px] text-accent hover:underline" onClick={() => void ipc.revealInFinder(s.result!.path).catch(() => useUi.getState().notify("Could not reveal the file", "error"))}>
              Show in Finder
            </button>
          </div>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <button className="rounded-md px-3 py-1.5 text-[13px] text-muted hover:bg-hover hover:text-fg" onClick={s.hide}>
            {s.result ? "Done" : "Cancel"}
          </button>
          <button
            className="rounded-md bg-primary px-3.5 py-1.5 text-[13px] font-medium text-primary-fg disabled:opacity-50"
            disabled={s.busy || missing || s.tools === null}
            onClick={() => void s.run()}
          >
            {s.busy ? "Exporting…" : "Export…"}
          </button>
        </div>
      </div>
    </div>
  );
}
