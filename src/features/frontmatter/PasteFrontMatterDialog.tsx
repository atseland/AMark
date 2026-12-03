import { useState } from "react";
import { CancelButton, Dialog, DIALOG_BOX } from "../../components/Dialog";
import { answerPastePrompt, usePastePrompt } from "./paste";

function Open({ preview }: { preview: string }) {
  const [remember, setRemember] = useState(false);
  const cancel = () => answerPastePrompt(null, false);
  return (
    <Dialog label="Pasted front matter" onClose={cancel} testId="paste-front-matter-dialog" className={DIALOG_BOX}>
      <h2 className="text-[15px] font-semibold">The pasted text starts with front matter</h2>
      <pre className="max-h-36 shrink-0 overflow-auto rounded-md bg-app p-2.5 font-mono text-[12px] text-muted">{preview}</pre>
      <label className="flex cursor-pointer items-center gap-2 text-[12.5px]">
        <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} className="accent-[var(--accent)]" />
        Remember my choice (Settings: paste_front_matter_mode)
      </label>
      <div className="flex justify-end gap-2">
        <CancelButton onClick={cancel} />
        <button type="button" className="am-btn" onClick={() => answerPastePrompt("keep", remember)}>
          Keep it
        </button>
        <button type="button" data-autofocus className="am-btn am-btn-primary" onClick={() => answerPastePrompt("strip", remember)}>
          Paste without it
        </button>
      </div>
    </Dialog>
  );
}

/** Asks what to do with front matter at the start of pasted text. */
export function PasteFrontMatterDialog() {
  const { open, preview } = usePastePrompt();
  return open ? <Open preview={preview} /> : null;
}
