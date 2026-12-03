/** Mod-K: insert, change or remove a link. */
import { useState, type FormEvent } from "react";
import { CloseButton, Dialog } from "../../components/Dialog";
import { errorMessage } from "../../lib/ipc";
import type { LinkTarget } from "./linkEdit";
import { useLinkDialog } from "./linkDialogStore";

const INPUT = "mt-1.5 w-full rounded-md border border-control bg-bg px-2.5 py-1.5 text-[13px] outline-none focus:border-accent";
const LABEL = "block text-[11px] font-medium tracking-wide text-faint uppercase";

function Open({ target }: { target: LinkTarget }) {
  const { hide, apply } = useLinkDialog.getState();
  const [text, setText] = useState(target.text);
  const [href, setHref] = useState(target.href);
  const [error, setError] = useState<string | null>(null);
  const write = (value: { text: string; href: string }) => {
    try {
      apply(value);
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!href.trim()) return setError("Enter an address.");
    write({ text, href });
  };
  const title = target.existing ? "Edit link" : "Insert link";
  return (
    <Dialog label={title} onClose={hide} testId="link-dialog" className="max-h-[calc(100vh-24px)] w-[440px] max-w-[92vw] overflow-y-auto rounded-xl border border-line bg-panel p-5 shadow-2xl">
      <form onSubmit={submit}>
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-[15px] font-semibold">{title}</h2>
          <CloseButton onClick={hide} />
        </div>
        <label className={`mt-3 ${LABEL}`} htmlFor="link-href">
          Address
        </label>
        <input id="link-href" value={href} onChange={(e) => setHref(e.target.value)} placeholder="https://…, other.md or #heading" spellCheck={false} data-autofocus className={INPUT} />
        <label className={`mt-3 ${LABEL}`} htmlFor="link-text">
          Text
        </label>
        <input id="link-text" value={text} onChange={(e) => setText(e.target.value)} placeholder="Empty: the address" className={INPUT} />
        {error && (
          <div role="alert" className="mt-3 rounded-lg border border-danger/40 bg-danger/10 p-2.5 text-[12.5px] text-danger">
            {error}
          </div>
        )}
        <div className="mt-5 flex items-center gap-2">
          {target.existing && (
            <button type="button" className="rounded-md px-3 py-1.5 text-[13px] text-danger hover:bg-hover" onClick={() => write({ text, href: "" })}>
              Remove link
            </button>
          )}
          <span className="flex-1" />
          <button type="button" className="rounded-md px-3 py-1.5 text-[13px] text-muted hover:bg-hover hover:text-fg" onClick={hide}>
            Cancel
          </button>
          <button type="submit" className="rounded-md bg-primary px-3.5 py-1.5 text-[13px] font-medium text-primary-fg">
            {target.existing ? "Update" : "Insert"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export function LinkDialog() {
  const open = useLinkDialog((s) => s.open);
  return open ? <Open key={`${open.docId}:${open.target.from}`} target={open.target} /> : null;
}
