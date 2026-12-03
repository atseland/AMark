import { useMemo } from "react";
import { CancelButton, Dialog, DIALOG_BOX } from "../../components/Dialog";
import { Icon } from "../../components/Icon";
import { ipc } from "../../lib/ipc";
import { docTitle, useDocuments } from "../../stores/documents";
import { useUi } from "../../stores/ui";
import { commentCount } from "../margin/items";
import { useReview } from "../review/store";
import { FORMATS } from "./run";
import { useExport } from "./store";

function Check({ checked, onChange, label, count, hint }: { checked: boolean; onChange: (v: boolean) => void; label: string; count: string; hint: string }) {
  return (
    <label className="flex cursor-pointer items-start gap-2.5">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="mt-[3px] accent-[var(--accent)]" />
      <span>
        <span className="block">
          <span className="font-semibold">{label}</span> {count && <span>{count}</span>}
        </span>
        <span className="block text-[12.5px] text-faint">{hint}</span>
      </span>
    </label>
  );
}

function Open() {
  const s = useExport();
  const doc = useDocuments((x) => x.docs.find((d) => d.id === s.docId));
  const pending = useReview((x) => (s.docId ? (x.byDoc[s.docId]?.changes.length ?? 0) : 0));
  const comments = useMemo(() => (doc ? commentCount(doc.text) : 0), [doc?.text]); // eslint-disable-line react-hooks/exhaustive-deps
  const missingPandoc = s.tools !== null && !s.tools.pandoc.path;
  const missingTypst = s.tools !== null && s.format === "pdf" && !s.tools.typst.path;
  const missing = missingPandoc || missingTypst;
  const names = [...(missingPandoc ? ["pandoc"] : []), ...(missingTypst ? ["typst"] : [])];
  const needed = missingPandoc && missingTypst ? "pandoc and typst were" : missingPandoc ? "pandoc was" : "typst (needed for PDF) was";
  const settings = () => {
    s.hide();
    useUi.getState().openSettings("tools");
  };
  const warnings = s.result?.warnings.filter((w) => !w.startsWith("image left out:")).length ?? 0;

  return (
    <Dialog label="Export" onClose={s.hide} testId="export-dialog" className={DIALOG_BOX}>
      <h2 className="flex items-baseline gap-2 text-[15px] font-semibold">
        Export
        {doc && <span className="min-w-0 truncate font-mono text-[12px] font-normal text-faint">{docTitle(doc)}</span>}
      </h2>
      <div className="font-semibold">Format</div>
      <div
        role="radiogroup"
        aria-label="Format"
        className="am-seg self-start"
        onKeyDown={(e) => {
          const at = FORMATS.findIndex((f) => f.id === s.format);
          const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
          if (!step) return;
          e.preventDefault();
          const next = FORMATS[(at + step + FORMATS.length) % FORMATS.length]!;
          s.set({ format: next.id });
          e.currentTarget.querySelector<HTMLElement>(`[data-format="${next.id}"]`)?.focus();
        }}
      >
        {FORMATS.map((f) => (
          <button key={f.id} type="button" role="radio" data-format={f.id} aria-checked={s.format === f.id} tabIndex={s.format === f.id ? 0 : -1} onClick={() => s.set({ format: f.id })}>
            {f.label}
          </button>
        ))}
      </div>
      <div className="font-semibold">Include</div>
      <Check
        checked={s.includeComments}
        onChange={(v) => s.set({ includeComments: v })}
        label="Comments"
        count={comments ? `(${comments})` : ""}
        hint={s.format === "docx" ? "Word comments with author, date and replies." : "A numbered list of comments at the end."}
      />
      <Check
        checked={s.includeTrackChanges}
        onChange={(v) => s.set({ includeTrackChanges: v })}
        label="Track changes"
        count={pending ? `(${pending} pending)` : ""}
        hint={s.format === "docx" ? "Insertions and deletions as Word tracked changes." : "Insertions underlined, deletions struck through."}
      />
      {pending > 0 && (
        <div className="flex items-start gap-2 rounded-md bg-surface px-2.5 py-2 text-[12.5px]" data-testid="export-undecided">
          <Icon name="alert" size={15} className="mt-0.5 shrink-0" />
          <span>
            {pending} change{pending === 1 ? " is" : "s are"} not decided. With Track changes off, the export shows the text as it is now, undecided changes included.
          </span>
        </div>
      )}
      {missing && (
        <div role="alert" className="rounded-md border border-danger p-3 text-[12.5px]">
          <div className="font-semibold text-danger">{needed} not found</div>
          <div className="mt-1 text-muted">Install {names.length > 1 ? "them" : "it"} with:</div>
          <code className="mt-1.5 block rounded bg-[var(--code-bg)] px-2 py-1 text-[12px] select-all">brew install {names.join(" ")}</code>
          <button type="button" className="mt-2 rounded text-[12px] text-accent underline underline-offset-2" onClick={settings}>
            Already installed? Set the path in Settings › Tools
          </button>
        </div>
      )}
      {s.error && (
        <pre role="alert" className="max-h-32 shrink-0 overflow-auto rounded-md border border-danger p-3 text-[12px] break-words whitespace-pre-wrap text-danger">
          {s.error}
        </pre>
      )}
      {s.result && (
        <div role="status" className="rounded-md border border-line bg-app p-3 text-[12.5px]">
          <div className="font-semibold">Exported</div>
          <div className="mt-0.5 break-all text-muted" title={s.result.path}>
            {s.result.path}
          </div>
          {(s.result.skipped?.length ?? 0) > 0 && (
            <div className="mt-1 text-[12px] text-faint" data-testid="export-skipped">
              {s.result.skipped.length} image(s) left out (not permitted):
              <ul className="list-disc pl-4 break-all">
                {s.result.skipped.slice(0, 6).map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
            </div>
          )}
          {warnings > 0 && <div className="mt-1 text-[12px] text-faint">{warnings} warning(s)</div>}
          <button type="button" className="mt-2 text-[12px] text-accent hover:underline" onClick={() => void ipc.revealInFinder(s.result!.path).catch(() => useUi.getState().notify("Could not reveal the file", "error"))}>
            Show in Finder
          </button>
        </div>
      )}
      <div className="flex justify-end gap-2">
        <CancelButton onClick={s.hide} label={s.result ? "Done" : "Cancel"} />
        <button type="button" className="am-btn am-btn-primary" data-testid="export-run" disabled={s.busy || missing || s.tools === null} onClick={() => void s.run()}>
          {s.busy ? "Exporting…" : "Export…"}
        </button>
      </div>
    </Dialog>
  );
}

/** File > Export…: format, what to include, and the result. */
export function ExportDialog() {
  return useExport((s) => s.open) ? <Open /> : null;
}
