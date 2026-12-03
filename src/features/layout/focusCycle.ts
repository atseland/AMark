/** F6 / ⇧F6: the keyboard moves from region to region, left to right and then to the agent line. */
import { tabbables } from "../../components/Dialog";
import { browserIpc } from "../../lib/ipc";
import { activeDoc } from "../../stores/documents";
import { fitOf, useLayout } from "../../stores/layout";
import { getEditor } from "../editor/formatCommands";

/** `title` is focus mode's title line, the only region besides the document there. */
export type Region = "rail" | "sidebar" | "editor" | "margin" | "pane" | "agent" | "title";
export const REGIONS: readonly Region[] = ["rail", "sidebar", "editor", "margin", "pane", "agent"];

/** The region after (or before) `current` among those on screen. */
export function nextRegion(shown: readonly Region[], current: Region | null, step: 1 | -1): Region {
  const at = current === null ? -1 : shown.indexOf(current);
  if (at < 0) return shown[step === 1 ? 0 : shown.length - 1]!;
  return shown[(at + step + shown.length) % shown.length]!;
}

export function regionsOnScreen(): Region[] {
  const layout = useLayout.getState();
  // Focus mode: the title line (the waiting chip, open items, Leave focus) and the document.
  if (layout.focus) return ["title", "editor"];
  const fit = fitOf(layout);
  return REGIONS.filter((r) => (r === "sidebar" ? fit.sidebar > 0 : r === "pane" ? fit.tenant !== null : true));
}

const regionElement = (region: Region) => document.querySelector<HTMLElement>(`[data-panel="${region}"]`);

export function regionOf(el: Element | null): Region | null {
  return (el?.closest<HTMLElement>("[data-panel]")?.dataset.panel as Region | undefined) ?? null;
}

/** Where the keyboard was in each region. */
const last = new Map<Region, HTMLElement>();

export function installPanelMemory(): () => void {
  const note = (e: FocusEvent) => {
    const el = e.target as HTMLElement;
    const region = regionOf(el);
    // The region itself (focused as a last resort) is no place to come back to.
    if (region && el !== regionElement(region)) last.set(region, el);
  };
  document.addEventListener("focusin", note);
  return () => {
    document.removeEventListener("focusin", note);
    last.clear();
  };
}

/** Where a region is entered the first time. */
const ENTRY: Record<Region, string[]> = {
  rail: ['[aria-pressed="true"]'],
  sidebar: ['[role="treeitem"][tabindex="0"]', "input"],
  editor: ['[data-testid="welcome"] button'],
  margin: ['[data-slot="waiting"] button', '[data-testid="review-cards"] [data-selected] button', '[data-testid="review-cards"] [data-lane-card] button'],
  pane: ['[data-testid="chat-input"]', '[aria-label="Browser"] input', '[role="tab"][aria-selected="true"]'],
  agent: ['[data-testid="chat-input"]'],
  title: ['[data-testid="waiting-chip"]', '[data-testid="focus-open-items"]', '[data-testid="focus-leave"]'],
};

/** Puts the keyboard in a region: the open document, else where it was last, else its entry point. */
export function focusPanel(region: Region): void {
  if (region === "editor") {
    const doc = activeDoc();
    const editor = doc && getEditor(doc.id, doc.view);
    if (editor) return editor.focus();
  }
  const el = regionElement(region);
  if (!el) return;
  const before = last.get(region);
  const usable = before?.isConnected && el.contains(before) && !before.closest("[hidden], .hidden") && !(before as HTMLButtonElement).disabled;
  const entry = ENTRY[region].map((s) => el.querySelector<HTMLElement>(s)).find(Boolean);
  const target = usable ? before : (entry ?? tabbables(el)[0] ?? el);
  target.focus();
}

export async function cyclePanel(step: 1 | -1): Promise<void> {
  const shown = regionsOnScreen();
  // The browser's own page can have the keyboard while the app's page still remembers a field.
  const inPage = fitOf(useLayout.getState()).tenant === "web" && (await browserIpc.hasFocus().catch(() => false));
  const target = nextRegion(shown, inPage ? "pane" : regionOf(document.activeElement), step);
  if (inPage) await browserIpc.focusMain().catch(() => undefined);
  focusPanel(target);
}

/**
 * F6 pressed while the web page had the keyboard (the app takes it from the page, `browser/events.rs`):
 * on to the region after the pane, or back to the one before it.
 */
export function leavePage(step: 1 | -1): void {
  focusPanel(nextRegion(regionsOnScreen(), "pane", step));
}
