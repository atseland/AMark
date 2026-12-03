import { useState } from "react";
import { CloseButton, Dialog } from "../../components/Dialog";
import { useUi } from "../../stores/ui";
import { ShortcutFilter, ShortcutRows } from "./ShortcutList";

function Open() {
  const close = useUi((s) => s.closeShortcuts);
  const [query, setQuery] = useState("");
  return (
    <Dialog
      label="Keyboard shortcuts"
      onClose={close}
      layer="z-[55]"
      className="flex h-[86vh] w-[820px] max-w-[94vw] flex-col overflow-hidden rounded-lg border border-line bg-bg shadow-2xl"
    >
      <div className="border-b border-line px-6 pt-3 pb-3 max-[620px]:px-4">
        <div className="flex items-center justify-between gap-3 pb-2">
          <h2 className="text-[15px] font-semibold">Keyboard shortcuts</h2>
          <CloseButton onClick={close} />
        </div>
        <ShortcutFilter value={query} onChange={setQuery} autoFocus />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4 max-[620px]:px-4" tabIndex={0} aria-label="Shortcut list" role="region">
        <ShortcutRows query={query} columns />
      </div>
    </Dialog>
  );
}

/** Mod-/ : the keyboard shortcuts, over everything. Escape, the same key or a click outside closes. */
export function ShortcutOverlay() {
  return useUi((s) => s.shortcutsOpen) ? <Open /> : null;
}
