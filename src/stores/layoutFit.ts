/**
 * The window's fit rules (docs/design/m9/SPEC.md, "Priorities"). Pure: the layout store and the
 * shell use it, the tests drive it directly.
 *
 * Left to right: icon rail, side panel (the file tree), document column, review margin (a lane, or a
 * strip of markers), and one pane on the right (chat, web or sources).
 *
 * The document is never given up, and its reading column is not squeezed while anything else can give
 * way. When space runs out:
 *
 * 1. a chat in the pane collapses to its one line under the document,
 * 2. the file tree closes,
 * 3. the margin becomes a strip,
 * 4. a web or sources pane narrows toward its minimum, and is hidden only when the document itself
 *    would no longer fit beside it.
 *
 * Under about 1100 px the tree is closed and the margin is a strip. What the user has just asked for
 * (`keep`) is given up last. All of this is computed, never saved, so things come back with the room.
 */

export type PaneTenant = "chat" | "web" | "sources";
export type FitSlot = "sidebar" | "margin" | "pane";

export const RAIL = 48;
export const STRIP = 56;
/** The least the document column is ever left with. */
export const DOC_MIN = 360;
/** The least room on each side of the reading column. */
export const GUTTER = 14;
/** From here up the window has the wide widths (300 px margin, 600 px pane); below, the narrow ones. */
export const WIDE_FROM = 1360;
export const NARROW_BELOW = 1100;

export const SIDEBAR = { min: 160, max: 440, wide: 200, narrow: 180 } as const;
export const MARGIN = { wide: 300, narrow: 264 } as const;
export const PANE = { min: 296, max: 960, wide: 600, narrow: 508 } as const;

export interface FitInput {
  /** Width of the row under the title bar in CSS px; 0 when not measured yet. */
  width: number;
  /** Width of the reading column (Settings > Editor) in CSS px. */
  reading: number;
  /** The side panel is wanted. */
  sidebar: boolean;
  /** The width the user dragged it to; null: the default for the window. */
  sidebarWidth: number | null;
  /** The margin is wanted as a lane (otherwise it is the strip). */
  margin: boolean;
  /** The tenant of the pane; null: closed. */
  pane: PaneTenant | null;
  paneWidth: number | null;
  /** What the user just asked for. */
  keep: FitSlot | null;
}

export interface Fit {
  /** Width of the side panel; 0: not on screen. */
  sidebar: number;
  /** The margin is a lane (otherwise the strip). */
  lane: boolean;
  /** Width of the margin, lane or strip. */
  margin: number;
  /** Width of the pane; 0: not on screen. */
  pane: number;
  /** What the pane shows; null: not on screen. */
  tenant: PaneTenant | null;
  document: number;
  /** Wanted, but not on screen (or only as a strip) for lack of room; in the order they gave way. */
  hidden: FitSlot[];
}

const clamp = (v: number, min: number, max: number) => Math.min(Math.max(v, min), max);

export function fitShell(i: FitInput): Fit {
  const total = Math.floor(i.width);
  const wide = total <= 0 || total >= WIDE_FROM;
  const laneWidth = wide ? MARGIN.wide : MARGIN.narrow;
  const sideWidth = Math.round(clamp(i.sidebarWidth ?? (wide ? SIDEBAR.wide : SIDEBAR.narrow), SIDEBAR.min, SIDEBAR.max));
  const paneWidth = Math.round(clamp(i.paneWidth ?? (wide ? PANE.wide : PANE.narrow), PANE.min, PANE.max));
  const need = i.reading + 2 * GUTTER;

  let side = i.sidebar;
  let lane = i.margin;
  let tenant = i.pane;
  const hidden: FitSlot[] = [];
  const result = (pane: number): Fit => {
    const margin = lane ? laneWidth : STRIP;
    const sidebar = side ? sideWidth : 0;
    return { sidebar, lane, margin, pane, tenant, document: Math.max(0, total - RAIL - sidebar - margin - pane), hidden };
  };
  if (total <= 0) return result(tenant ? paneWidth : 0);

  /** What the document column would get beside a pane of `pane` px. */
  const room = (pane: number) => total - RAIL - (side ? sideWidth : 0) - (lane ? laneWidth : STRIP) - (tenant ? pane : 0);
  const give = (slot: FitSlot) => {
    if (slot === "sidebar") side = false;
    else if (slot === "margin") lane = false;
    else tenant = null;
    hidden.push(slot);
  };
  const may = (slot: FitSlot) => i.keep !== slot;

  if (total < NARROW_BELOW) {
    if (side && may("sidebar")) give("sidebar");
    if (lane && may("margin")) give("margin");
  }
  // 1. The chat goes back to its line: before the tree or the lane would have to give way for it, and
  // when it cannot be narrowed far enough either.
  if (tenant === "chat" && may("pane") && (room(PANE.min) < need || ((side || lane) && room(paneWidth) < need))) give("pane");
  // 2 and 3. The tree closes, then the margin becomes the strip.
  if (side && may("sidebar") && room(paneWidth) < need) give("sidebar");
  if (lane && may("margin") && room(paneWidth) < need) give("margin");
  // Whatever still leaves the document too little, the asked-for last.
  if (tenant && may("pane") && room(PANE.min) < DOC_MIN) give("pane");
  if (side && room(PANE.min) < DOC_MIN) give("sidebar");
  if (lane && room(PANE.min) < DOC_MIN) give("margin");
  if (tenant && room(PANE.min) < DOC_MIN) give("pane");
  // 4. The pane narrows so that the reading column keeps its width.
  return result(tenant ? Math.round(clamp(room(0) - need, PANE.min, paneWidth)) : 0);
}

/** The most the side panel or the pane can be dragged to without taking the document's column. */
export function maxWidth(slot: "sidebar" | "pane", fit: Fit, reading: number): number {
  const limits = slot === "sidebar" ? SIDEBAR : PANE;
  const now = slot === "sidebar" ? fit.sidebar : fit.pane;
  const spare = fit.document - Math.max(DOC_MIN, Math.min(reading + 2 * GUTTER, fit.document));
  return Math.round(clamp(now + spare, limits.min, limits.max));
}
