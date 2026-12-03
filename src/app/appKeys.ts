import { appCommandFor } from "./keymap";

/**
 * The bindings the menu cannot carry alone (alternates, and keys an editor would swallow, such as
 * CodeMirror's own Mod-/). Capture phase, so it wins over the editors; `preventDefault` also keeps
 * WebKit from passing the same stroke on to the native menu.
 */
export function installAppKeys(run: (id: string) => void): () => void {
  const onKey = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    const id = appCommandFor(e);
    if (!id) return;
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat || id.startsWith("tab_move")) run(id);
  };
  window.addEventListener("keydown", onKey, true);
  return () => window.removeEventListener("keydown", onKey, true);
}
