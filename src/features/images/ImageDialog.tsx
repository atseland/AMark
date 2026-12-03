import { useState, type FormEvent } from "react";
import { CancelButton, Dialog, DIALOG_BOX } from "../../components/Dialog";
import { errorMessage, imageIpc } from "../../lib/ipc";
import { importSource, insertIntoDocument } from "./insert";
import { useImageDialog } from "./store";

const INPUT = "h-7 w-full rounded-md border border-control bg-bg px-2.5 text-[13px] outline-none focus:border-accent";

function Open({ docId }: { docId: string }) {
  const hide = useImageDialog((s) => s.hide);
  const [source, setSource] = useState("");
  const [alt, setAlt] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (busy) return;
    if (!source.trim()) return setError("Enter a file path or a web address.");
    setBusy(true);
    setError(null);
    try {
      const md = await importSource(docId, source, alt);
      hide();
      insertIntoDocument(docId, md);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };
  const choose = async () => {
    const p = await imageIpc.pickFile().catch(() => null);
    if (p) setSource(p);
  };

  return (
    <Dialog label="Insert image" onClose={hide} testId="image-dialog" className={DIALOG_BOX}>
      <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-3">
        <h2 className="text-[15px] font-semibold">Insert image</h2>
        <label className="font-semibold" htmlFor="img-src">
          File path or web address
        </label>
        <div className="-mt-1.5 flex gap-2">
          <input id="img-src" data-autofocus value={source} onChange={(e) => setSource(e.target.value)} placeholder="/path/to/picture.png or https://…" spellCheck={false} className={INPUT} />
          <button type="button" className="am-btn" onClick={() => void choose()}>
            Choose…
          </button>
        </div>
        <label className="font-semibold" htmlFor="img-alt">
          Alt text
        </label>
        <input id="img-alt" value={alt} onChange={(e) => setAlt(e.target.value)} placeholder="Describe the picture" className={`-mt-1.5 ${INPUT}`} />
        <p className="text-[12px] text-faint">A file is copied into the document's image folder and linked by its relative path. A web address is linked as it is.</p>
        {error && (
          <div role="alert" className="rounded-md border border-danger p-2.5 text-[12.5px] text-danger">
            {error}
          </div>
        )}
        <div className="flex justify-end gap-2">
          <CancelButton onClick={hide} />
          <button type="submit" className="am-btn am-btn-primary" disabled={busy}>
            Insert
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** Mod-Shift-I: insert an image by path or address, with alt text. Local files are copied beside the document. */
export function ImageDialog() {
  const { open, docId } = useImageDialog();
  return open && docId ? <Open key={docId} docId={docId} /> : null;
}
