/**
 * Where a waiting request is shown (docs/design/m9/SPEC.md, "Requests"), and when it counts down.
 * Pure: every request has exactly one place, decided here from what is on screen.
 *
 * - `web`: under the page in the Web pane, when the request is about the page shown there;
 * - `margin`: at the top of the margin's lane;
 * - `marker`: the margin is a strip: a marker there that opens the card as a popover;
 * - `focus`: focus mode, where only the title bar's chip is left: a popover under it.
 */
import type { PaneTenant } from "../../stores/layoutFit";
import { cardOf, toolName } from "./approvalText";
import type { ChatItem } from "./types";

export type Place = "web" | "margin" | "marker" | "focus";

export interface PlaceView {
  /** Focus mode: no margin, no pane. */
  focus: boolean;
  /** The margin is a lane (otherwise the strip). */
  lane: boolean;
  /** What the pane shows; null: no pane on screen. */
  tenant: PaneTenant | null;
  /** The browser tab on screen when the pane shows the web. */
  activeTab: number;
  /** The captured copy stands in the page's place. */
  copy: boolean;
}

/** The calls that act in a page: they are asked about next to it. */
const PAGE_ACTIONS = new Set(["browser_click", "browser_type", "browser_select", "browser_press", "browser_evaluate"]);

export function aboutPage(item: ChatItem, tab: number): boolean {
  return PAGE_ACTIONS.has(toolName(item.name)) && cardOf(item).tab?.id === tab;
}

export function placeOf(item: ChatItem, view: PlaceView): Place {
  if (view.focus) return "focus";
  if (view.tenant === "web" && !view.copy && aboutPage(item, view.activeTab)) return "web";
  return view.lane ? "margin" : "marker";
}

/** A request that ends sooner than this counts down; one that waits for hours states its end time. */
export const COUNTDOWN_FROM_MS = 15 * 60_000;

export interface Countdown {
  left: number;
  /** "8:12". */
  text: string;
}

export function countdown(expiresAt: number | undefined, now: number): Countdown | null {
  if (expiresAt === undefined) return null;
  const left = Math.max(0, expiresAt - now);
  if (left > COUNTDOWN_FROM_MS) return null;
  const seconds = Math.ceil(left / 1000);
  return { left, text: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}` };
}
