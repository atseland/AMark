/**
 * The margin's ordered list of cards, each aligned with its text in the document (the lane's card
 * slot). A feature gives one `LaneCard` per thing it has to show; this reads where each text is,
 * keeps that current through scrolling, resizing and edits, and places the cards so that none overlap
 * (`place.ts`). Comment threads use it today; changes, proposals and conflicts are to come through
 * the same slot.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { placeCards } from "./place";

export interface LaneCard {
  /** Stable and unique in the lane. */
  id: string;
  /** Viewport y of the text the card belongs to; null while the editor cannot say. */
  anchor: () => number | null;
  /** The card that stays exactly at its text while the others make room. */
  selected?: boolean;
  /** The keyboard went into a card that is out of the lane's sight: bring its text into view. */
  reveal?: () => void;
  node: ReactNode;
}

/** A card the editor cannot place yet is taken to be this tall. */
const GUESS = 80;

function sameNumbers(a: Record<string, number>, b: Record<string, number>): boolean {
  const keys = Object.keys(b);
  return keys.length === Object.keys(a).length && keys.every((k) => Math.abs((a[k] ?? -99999) - b[k]!) < 0.5);
}

/** `host`: the editor the texts are in (its scrolling and size move the cards). `onBelow`: the cards under the lane's foot. */
export function AlignedCards({ host, cards, testId, onBelow }: { host: HTMLElement | null; cards: LaneCard[]; testId?: string; onBelow?: (ids: string[]) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const nodes = useRef(new Map<string, HTMLElement>());
  const [anchors, setAnchors] = useState<Record<string, number>>({});
  const [heights, setHeights] = useState<Record<string, number>>({});
  const latest = useRef(cards);
  latest.current = cards;

  const measure = useCallback(() => {
    const el = box.current;
    if (!el) return;
    const base = el.getBoundingClientRect().top;
    const page = host?.getBoundingClientRect();
    const next: Record<string, number> = {};
    for (const c of latest.current) {
      const y = c.anchor();
      if (y === null) continue;
      // Text that is on screen beside what stands above this slot (a waiting request) keeps its
      // card in sight: at the slot's head, not above it. Text scrolled out of the page stays out.
      next[c.id] = page && y >= page.top && y < base ? 0 : y - base;
    }
    setAnchors((prev) => (sameNumbers(prev, next) ? prev : next));
  }, [host]);

  const measureHeights = useCallback(() => {
    const next: Record<string, number> = {};
    for (const [id, el] of nodes.current) next[id] = el.offsetHeight;
    setHeights((prev) => (sameNumbers(prev, next) ? prev : next));
  }, []);

  // A card can grow by itself (an answer arrives in its thread) without this list being drawn again.
  const sizes = useRef<{ observer: ResizeObserver; seen: Set<Element> } | null>(null);
  useEffect(() => () => sizes.current?.observer.disconnect(), []);

  // Positions and heights are only known once drawn: read them after every render. (State changes
  // only when a number does.)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    measure();
    measureHeights();
    setRoom(box.current?.clientHeight ?? 0);
    if (typeof ResizeObserver === "undefined") return;
    sizes.current ??= { observer: new ResizeObserver(() => measureHeights()), seen: new Set() };
    const { observer, seen } = sizes.current;
    for (const el of nodes.current.values()) {
      if (seen.has(el)) continue;
      seen.add(el);
      observer.observe(el);
    }
    for (const el of seen) {
      if (el.isConnected) continue;
      seen.delete(el);
      observer.unobserve?.(el);
    }
  });

  useEffect(() => {
    let raf = 0;
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(measure);
    };
    window.addEventListener("resize", schedule);
    host?.addEventListener("scroll", schedule, true);
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    if (host) ro?.observe(host);
    // Content height changes when lines wrap or the editor measures itself: positions move with it.
    const observed = new Set<Element>();
    const observeContent = () =>
      host?.querySelectorAll(".cm-content, .ProseMirror").forEach((el) => {
        if (observed.has(el)) return;
        observed.add(el);
        ro?.observe(el);
      });
    observeContent();
    // Editors finish layout shortly after mount, and the Formatted editor is created asynchronously.
    const timers = [100, 400, 1200].map((ms) =>
      setTimeout(() => {
        observeContent();
        schedule();
      }, ms),
    );
    return () => {
      cancelAnimationFrame(raf);
      timers.forEach(clearTimeout);
      window.removeEventListener("resize", schedule);
      host?.removeEventListener("scroll", schedule, true);
      ro?.disconnect();
    };
  }, [host, measure]);

  const [room, setRoom] = useState(0);
  const tops = placeCards(
    cards.map((c) => ({ id: c.id, y: anchors[c.id] ?? 0, height: heights[c.id] ?? GUESS })),
    cards.find((c) => c.selected && c.id in anchors)?.id ?? null,
    undefined,
    room,
  );
  // In the order of their texts, which is also the order the keyboard meets them in.
  const ordered = [...cards].sort((a, b) => tops.get(a.id)! - tops.get(b.id)!);

  const told = useRef("");
  useLayoutEffect(() => {
    const height = box.current?.clientHeight ?? 0;
    const below = height ? ordered.filter((c) => c.id in anchors && (tops.get(c.id) ?? 0) > height - 28).map((c) => c.id) : [];
    if (below.join("\n") === told.current) return;
    told.current = below.join("\n");
    onBelow?.(below);
  });

  const outOfSight = (el: HTMLElement) => {
    const height = box.current?.clientHeight ?? 0;
    return height > 0 && (el.offsetTop + el.offsetHeight < 0 || el.offsetTop > height - 28);
  };
  return (
    // The lane never scrolls by itself (focusing a card out of sight would): the document moves instead.
    <div ref={box} className="relative min-h-0 flex-1 overflow-hidden" data-testid={testId} onScroll={(e) => (e.currentTarget.scrollTop = 0)}>
      {ordered.map((c) => (
        <div
          key={c.id}
          ref={(el) => {
            if (el) nodes.current.set(c.id, el);
            else nodes.current.delete(c.id);
          }}
          data-lane-card={c.id}
          onFocus={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null) && outOfSight(e.currentTarget)) c.reveal?.();
          }}
          className="absolute right-2.5 left-2.5"
          style={{ top: tops.get(c.id) ?? 0 }}
        >
          {c.node}
        </div>
      ))}
    </div>
  );
}
