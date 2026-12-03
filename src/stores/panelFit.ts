/**
 * Panel sizing policy (docs/PLAN.md M7, "Panel layout"). Pure: the layout store and the panel row
 * use it, the tests drive it directly.
 *
 * - Every panel keeps its minimum width. When the window cannot fit the open panels' minimums,
 *   panels are hidden in the order drawer, sidebar, browser, chat. That is computed, never saved,
 *   so they come back when there is room.
 * - A saved width changes only when the user drags a divider (`commitDrag`).
 * - The editor gets at least 360 px, and 480 px when the others can give it up. They share that in
 *   proportion to what each has above its minimum, so none is squeezed flat while another keeps
 *   most of its width. Panels the user has dragged give only after the others, the last one last.
 */

export type PanelId = "sidebar" | "browser" | "chat" | "drawer";
export type SlotId = PanelId | "editor";

/** Left to right in the window; the editor sits after the sidebar. */
export const SLOT_ORDER: readonly SlotId[] = ["sidebar", "editor", "drawer", "browser", "chat"];
export const PANEL_IDS: readonly PanelId[] = ["sidebar", "drawer", "browser", "chat"];

/** The order panels are hidden in when their minimums do not fit. */
export const HIDE_ORDER: readonly PanelId[] = ["drawer", "sidebar", "browser", "chat"];
/** Who gives the odd pixel first when panels that share the shrinking are level. */
const TIE_ORDER: readonly PanelId[] = ["browser", "chat", "drawer", "sidebar"];

export const EDITOR_MIN = 360;
export const EDITOR_PREFERRED = 480;

export const LIMITS: Record<PanelId, { min: number; max: number; initial: number }> = {
  sidebar: { min: 180, max: 440, initial: 260 },
  drawer: { min: 220, max: 560, initial: 280 },
  browser: { min: 260, max: Infinity, initial: 420 },
  chat: { min: 260, max: 640, initial: 340 },
};

/** What the user's own divider drags say about the editor's width. */
export interface EditorPref {
  /** The least width the editor should keep when others can give it up: at most 480. */
  floor: number;
  /** The width the editor had after the last drag, honoured for that window width and set of panels. */
  exact: { width: number; at: number; panels: string } | null;
}

export const DEFAULT_EDITOR_PREF: EditorPref = { floor: EDITOR_PREFERRED, exact: null };

export interface FitInput {
  /** Width of the panel row in CSS px; 0 when not measured yet (everything is then shown). */
  width: number;
  /** The user's choice: which panels are open. */
  visible: Record<PanelId, boolean>;
  /** Saved widths. */
  widths: Record<PanelId, number>;
  editor: EditorPref;
  /** Panels whose width the user dragged, the latest last: they give up width only after the rest. */
  held: readonly PanelId[];
  /** The panel the user just asked for: hidden only when it cannot fit even without the others. */
  keep: PanelId | null;
}

export interface Fit {
  /** Panels on screen, left to right. */
  shown: PanelId[];
  /** Open panels hidden because the window is too narrow, in the order they were hidden. */
  hidden: PanelId[];
  /** Width of every shown panel (other entries are the saved width, within limits). */
  widths: Record<PanelId, number>;
  editor: number;
}

const clamp = (v: number, min: number, max: number) => Math.min(Math.max(v, min), max);
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

export function fitPanels(input: FitInput): Fit {
  const open = PANEL_IDS.filter((p) => input.visible[p]);
  const widths = {} as Record<PanelId, number>;
  for (const p of PANEL_IDS) widths[p] = Math.round(clamp(input.widths[p], LIMITS[p].min, LIMITS[p].max));
  if (input.width <= 0) return { shown: open, hidden: [], widths, editor: EDITOR_PREFERRED };

  const total = Math.floor(input.width);
  const shown = new Set<PanelId>(open);
  const queue = HIDE_ORDER.filter((p) => shown.has(p) && p !== input.keep);
  if (input.keep && shown.has(input.keep)) queue.push(input.keep);
  const hidden: PanelId[] = [];
  const needed = () => EDITOR_MIN + sum([...shown].map((p) => LIMITS[p].min));
  while (queue.length && needed() > total) {
    const p = queue.shift()!;
    shown.delete(p);
    hidden.push(p);
  }

  const list = PANEL_IDS.filter((p) => shown.has(p));
  const exact = input.editor.exact;
  const goal =
    exact && exact.at === total && exact.panels === list.join()
      ? Math.max(exact.width, EDITOR_MIN)
      : clamp(input.editor.floor, EDITOR_MIN, EDITOR_PREFERRED);
  let deficit = goal + sum(list.map((p) => widths[p])) - total;
  deficit -= share(widths, TIE_ORDER.filter((p) => shown.has(p) && !input.held.includes(p)), deficit);
  for (const p of input.held) {
    if (deficit <= 0) break;
    if (!shown.has(p)) continue;
    const take = Math.min(deficit, widths[p] - LIMITS[p].min);
    widths[p] -= take;
    deficit -= take;
  }
  return { shown: list, hidden, widths, editor: Math.max(0, total - sum(list.map((p) => widths[p]))) };
}

/**
 * Takes up to `wanted` px off the panels, in proportion to what each has above its minimum, and
 * says how much it took. Pixel by pixel, each from the panel that has so far given the smallest
 * part of its own: the pixels a panel gives then depend on nobody else's width, so the same row
 * comes out again after some of them stop taking part (`commitDrag`).
 */
function share(widths: Record<PanelId, number>, panels: readonly PanelId[], wanted: number): number {
  const spare = panels.map((p) => widths[p] - LIMITS[p].min);
  const given = panels.map(() => 0);
  let taken = 0;
  for (; taken < wanted; taken++) {
    let next = -1;
    for (let i = 0; i < panels.length; i++) {
      if (given[i]! >= spare[i]!) continue;
      // (given + ½) / spare, compared without dividing.
      if (next < 0 || (2 * given[i]! + 1) * spare[next]! < (2 * given[next]! + 1) * spare[i]!) next = i;
    }
    if (next < 0) break;
    given[next]!++;
  }
  panels.forEach((p, i) => (widths[p] -= given[i]!));
  return taken;
}

export interface Slot {
  id: SlotId;
  width: number;
}

/** The shown panels and the editor, left to right. */
export function slotsOf(fit: Fit): Slot[] {
  return SLOT_ORDER.filter((id) => id === "editor" || fit.shown.includes(id)).map((id) => ({
    id,
    width: id === "editor" ? fit.editor : fit.widths[id],
  }));
}

export const slotMin = (id: SlotId): number => (id === "editor" ? EDITOR_MIN : LIMITS[id].min);
export const slotMax = (id: SlotId): number => (id === "editor" ? Infinity : LIMITS[id].max);

/**
 * The divider after `slots[index]` moved by `delta` px. The slot on the side it moves away from
 * grows; the slots on the other side give width, nearest first, each down to its minimum.
 */
export function dragDivider(slots: readonly Slot[], index: number, delta: number): Slot[] {
  const out = slots.map((s) => ({ ...s }));
  if (!delta || index < 0 || index + 1 >= out.length) return out;
  const grows = delta > 0 ? out[index]! : out[index + 1]!;
  const gives = delta > 0 ? out.slice(index + 1) : out.slice(0, index + 1).reverse();
  const available = sum(gives.map((s) => Math.max(0, s.width - slotMin(s.id))));
  let left = Math.max(0, Math.min(Math.round(Math.abs(delta)), slotMax(grows.id) - grows.width, available));
  grows.width += left;
  for (const s of gives) {
    const take = Math.min(left, Math.max(0, s.width - slotMin(s.id)));
    s.width -= take;
    left -= take;
  }
  return out;
}

export interface Committed {
  widths: Record<PanelId, number>;
  editor: EditorPref;
  held: PanelId[];
}

/**
 * The user let go of a divider with the row looking like `after`. Only the panels whose width the
 * drag changed are saved; the others keep their saved width even if the window squeezes them now.
 * `fitPanels` on the result shows `after` again. Null: nothing moved.
 */
export function commitDrag(input: FitInput, after: readonly Slot[]): Committed | null {
  const before = fitPanels(input);
  const width = (id: SlotId) => after.find((s) => s.id === id)?.width;
  const changed = before.shown.filter((p) => Math.abs((width(p) ?? before.widths[p]) - before.widths[p]) >= 1);
  const editor = width("editor") ?? before.editor;
  const editorMoved = Math.abs(editor - before.editor) >= 1;
  if (!changed.length && !editorMoved) return null;
  const widths = { ...input.widths };
  for (const p of changed) widths[p] = Math.round(width(p)!);
  return {
    widths,
    editor: {
      floor: editorMoved ? clamp(Math.round(editor), EDITOR_MIN, EDITOR_PREFERRED) : input.editor.floor,
      exact: { width: Math.round(editor), at: Math.floor(input.width), panels: before.shown.join() },
    },
    held: [...input.held.filter((p) => !changed.includes(p)), ...changed],
  };
}
