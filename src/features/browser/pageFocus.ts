/**
 * The keyboard's way into the web page: Enter in the address bar and "Focus page" (⌥⌘↓ with the
 * keyboard in the browser). The page is a native view, so the app asks the shell to make it the
 * window's first responder; F6 in the page brings the keyboard back (`browser/events.rs`).
 */
import { create } from "zustand";
import { browserIpc } from "../../lib/ipc";
import { useUi } from "../../stores/ui";

/** Said to screen readers once the page has the keyboard. */
export const usePageFocus = create<{ said: string }>(() => ({ said: "" }));

export const IN_PAGE = "The keyboard is in the web page. F6 leaves it.";

async function give(): Promise<boolean> {
  const given = await browserIpc.focusPage().catch(() => false);
  if (given) usePageFocus.setState({ said: IN_PAGE });
  return given;
}

/** "Focus page". */
export async function focusPageNow(): Promise<void> {
  usePageFocus.setState({ said: "" });
  if (!(await give())) useUi.getState().notify("There is no page to move the keyboard into.");
}

const WAIT_MS = 100;
const TRIES = 40;

/**
 * After the address was entered: into the page as soon as it is on screen. Given up when the user
 * does anything else meanwhile: a keystroke meant for the editor must never end up in a page.
 */
export async function enterPageWhenShown(): Promise<void> {
  usePageFocus.setState({ said: "" });
  let moved = false;
  const note = () => (moved = true);
  const events = ["keydown", "mousedown", "focusin"] as const;
  events.forEach((e) => window.addEventListener(e, note, true));
  try {
    for (let i = 0; i < TRIES && !moved; i++) {
      await new Promise((r) => setTimeout(r, WAIT_MS));
      if (moved || (document.activeElement && document.activeElement !== document.body)) return;
      if (await give()) return;
    }
  } finally {
    events.forEach((e) => window.removeEventListener(e, note, true));
  }
}
