/** F6 / ⇧F6: the keyboard moves from panel to panel, left to right. */
import { tabbables } from "../../components/Dialog";
import { browserIpc } from "../../lib/ipc";
import { activeDoc } from "../../stores/documents";
import { fitOf, useLayout } from "../../stores/layout";
import { SLOT_ORDER, type SlotId } from "../../stores/panelFit";
import { getEditor } from "../editor/formatCommands";

/** The panel after (or before) `current` among those on screen. */
export function nextSlot(shown: readonly SlotId[], current: SlotId | null, step: 1 | -1): SlotId {
  const at = current === null ? -1 : shown.indexOf(current);
  if (at < 0) return shown[step === 1 ? 0 : shown.length - 1]!;
  return shown[(at + step + shown.length) % shown.length]!;
}

export const slotsOnScreen = (): SlotId[] => {
  const { shown } = fitOf(useLayout.getState());
  return SLOT_ORDER.filter((id) => id === "editor" || shown.includes(id));
};

const panelElement = (slot: SlotId) => document.querySelector<HTMLElement>(`[data-panel="${slot}"]`);

export function slotOf(el: Element | null): SlotId | null {
  return (el?.closest<HTMLElement>("[data-panel]")?.dataset.panel as SlotId | undefined) ?? null;
}

/** Where the keyboard was in each panel. */
const last = new Map<SlotId, HTMLElement>();

export function installPanelMemory(): () => void {
  const note = (e: FocusEvent) => {
    const el = e.target as HTMLElement;
    const slot = slotOf(el);
    if (slot) last.set(slot, el);
  };
  document.addEventListener("focusin", note);
  return () => {
    document.removeEventListener("focusin", note);
    last.clear();
  };
}

/** Where a panel is entered the first time. */
const ENTRY: Record<SlotId, string> = {
  sidebar: '[role="tab"][aria-selected="true"]',
  editor: '[data-testid="welcome"] button',
  drawer: '[role="tab"][aria-selected="true"]',
  browser: "input",
  chat: "textarea",
};

/** Puts the keyboard in a panel: the open document, else where it was last, else its entry point. */
export function focusPanel(slot: SlotId): void {
  if (slot === "editor") {
    const doc = activeDoc();
    const editor = doc && getEditor(doc.id, doc.view);
    if (editor) return editor.focus();
  }
  const panel = panelElement(slot);
  if (!panel) return;
  const before = last.get(slot);
  const usable = before?.isConnected && panel.contains(before) && !before.closest("[hidden], .hidden") && !(before as HTMLButtonElement).disabled;
  const entry = panel.querySelector<HTMLElement>(ENTRY[slot]);
  (usable ? before : (entry ?? tabbables(panel)[0]))?.focus();
}

export async function cyclePanel(step: 1 | -1): Promise<void> {
  const shown = slotsOnScreen();
  // The browser's own page can have the keyboard while the app's page still remembers a field.
  const inPage = shown.includes("browser") && (await browserIpc.hasFocus().catch(() => false));
  const target = nextSlot(shown, inPage ? "browser" : slotOf(document.activeElement), step);
  if (inPage) await browserIpc.focusMain().catch(() => undefined);
  focusPanel(target);
}
