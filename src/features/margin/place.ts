/** Where the margin's cards go: each at its text where there is room, never over one another. Pure. */

export const CARD_GAP = 8;

export interface Placeable {
  id: string;
  /** Where the card's text is, in the lane's coordinates. */
  y: number;
  height: number;
}

/**
 * Top of every card. Cards keep the order of their texts; one that would overlap the card above it
 * moves down. The `selected` card stays exactly at its text: the cards above it move up to make
 * room, those below it move down.
 */
export function placeCards(items: readonly Placeable[], selected: string | null = null, gap = CARD_GAP, room = 0): Map<string, number> {
  const sorted = [...items].sort((a, b) => a.y - b.y);
  const tops = new Map<string, number>();
  const at = sorted.findIndex((i) => i.id === selected);
  // The selected card's text is on screen but the card would hang below the lane's foot (`room`
  // high): it moves up far enough to be read whole.
  const chosen = sorted[at];
  const held = !chosen ? 0 : room > 0 && chosen.y >= 0 && chosen.y < room && chosen.y + chosen.height > room ? Math.max(0, room - chosen.height) : chosen.y;
  let bottom = -Infinity;
  for (let i = Math.max(at, 0); i < sorted.length; i++) {
    const item = sorted[i]!;
    const top = i === at ? held : Math.max(item.y, bottom + gap);
    tops.set(item.id, top);
    bottom = top + item.height;
  }
  let ceiling = at >= 0 ? held : Infinity;
  for (let i = at - 1; i >= 0; i--) {
    const item = sorted[i]!;
    const top = Math.min(item.y, ceiling - gap - item.height);
    tops.set(item.id, top);
    ceiling = top;
  }
  return tops;
}

/** A card for the crowding rule: where it is, how tall, and how far from its text it may stand. */
export interface Bounded<G> extends Placeable {
  group: G;
  /** The highest and the lowest top it may have: no more than one block above or below its own. */
  floor: number;
  limit: number;
  /** May be folded into a neighbour (a card with a field of its own may not). */
  mergeable: boolean;
}

/**
 * "A card never moves more than one block from its text": while placing the cards would push one
 * further, it is folded into its neighbour (the one that pushes it), which then holds both as rows.
 * `join(a, b)` makes the one card of two, `a` standing above `b`.
 */
export function mergeCrowded<G>(cards: readonly Bounded<G>[], selected: (g: G) => boolean, join: (a: Bounded<G>, b: Bounded<G>) => Bounded<G>, gap = CARD_GAP): Bounded<G>[] {
  let list = [...cards].sort((a, b) => a.y - b.y);
  for (;;) {
    const chosen = list.find((c) => selected(c.group))?.id ?? null;
    const tops = placeCards(list, chosen, gap);
    let pair = -1;
    for (let i = 0; i < list.length && pair < 0; i++) {
      const c = list[i]!;
      const top = tops.get(c.id)!;
      if (!c.mergeable) continue;
      // Pushed down past its place: into the card above. Pushed up (above the selected one): into the card below.
      if (top > c.limit + 0.5 && i > 0 && list[i - 1]!.mergeable) pair = i - 1;
      else if (top < c.floor - 0.5 && i + 1 < list.length && list[i + 1]!.mergeable) pair = i;
    }
    if (pair < 0) return list;
    list = [...list.slice(0, pair), join(list[pair]!, list[pair + 1]!), ...list.slice(pair + 2)];
  }
}
