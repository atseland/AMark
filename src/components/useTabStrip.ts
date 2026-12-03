import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent } from "react";
import { revealScroll, rovingTarget } from "./strip";
import { keysOf, matchesKey } from "../app/keymap";

/** ⌥⇧← / ⌥⇧→ on a focused tab (the registry's second keys of `tab_move_left` / `tab_move_right`). */
export function moveStep(e: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">): -1 | 1 | 0 {
  if (keysOf("tab_move_left").slice(1).some((k) => matchesKey(e, k))) return -1;
  if (keysOf("tab_move_right").slice(1).some((k) => matchesKey(e, k))) return 1;
  return 0;
}

/** Sent to a focused tab (or something inside it) by the close-tab command. */
export const CLOSE_TAB_EVENT = "amark:close-tab";

export interface Overflow {
  /** More tabs than fit. */
  overflow: boolean;
  /** Some are scrolled off to the left / right. */
  left: boolean;
  right: boolean;
}

const NONE: Overflow = { overflow: false, left: false, right: false };

/**
 * A row of tabs that scrolls: the active tab stays on screen (and a `marked` one is brought there
 * when the mark appears), arrows / Home / End move the focus
 * (one tab stop for the whole row), Enter or Space activates, Delete closes the focused tab.
 *
 * The row element gets `list`; every tab is wrapped in an element with `data-strip-key={key}` that
 * holds the `role="tab"` element and, optionally, its close button.
 */
export function useTabStrip({
  keys,
  active,
  activate,
  close,
  marked = null,
  move,
}: {
  keys: readonly string[];
  active: string | null;
  activate: (key: string) => void;
  close?: (key: string) => unknown;
  /** A tab that asks to be seen (the agent is at it). It wins over the active one until the user
   * activates a tab; where both fit, both are shown. */
  marked?: string | null;
  /** Moves a tab one place (⌥⇧← / ⌥⇧→ on the focused tab); the focus stays on it. */
  move?: (key: string, step: -1 | 1) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState<Overflow>(NONE);
  const [focused, setFocused] = useState<string | null>(null);
  const joined = keys.join("\n");
  // The latest props, for handlers that outlive a render (closing is asynchronous).
  const now = useRef({ keys, activate, close, move });
  now.current = { keys, activate, close, move };

  const wrapper = useCallback(
    (key: string) => Array.from(list.current?.querySelectorAll<HTMLElement>("[data-strip-key]") ?? []).find((e) => e.dataset.stripKey === key),
    [],
  );
  const focusTab = useCallback((key: string) => wrapper(key)?.querySelector<HTMLElement>('[role="tab"]')?.focus(), [wrapper]);

  const measure = useCallback(() => {
    const el = list.current;
    if (!el) return;
    const overflow = el.scrollWidth > el.clientWidth + 1;
    const next = {
      overflow,
      left: overflow && el.scrollLeft > 1,
      right: overflow && el.scrollLeft + el.clientWidth < el.scrollWidth - 1,
    };
    setEdges((e) => (e.overflow === next.overflow && e.left === next.left && e.right === next.right ? e : next));
  }, []);

  const reveal = useCallback(
    (key: string | null) => {
      const el = list.current;
      const item = key === null ? undefined : wrapper(key);
      if (el && item) el.scrollLeft = revealScroll(el.scrollLeft, el.clientWidth, item.offsetLeft, item.offsetWidth);
      measure();
    },
    [measure, wrapper],
  );

  const wanted = useRef({ active, marked });
  wanted.current = { active, marked };
  /** Whether the marked tab, not the active one, is what the row keeps in view. */
  const following = useRef(false);
  const keep = useCallback(() => {
    const { active, marked } = wanted.current;
    const [other, first] = following.current && marked !== null ? [active, marked] : [marked, active];
    // The one that matters last, so that it is on screen when only one fits.
    if (other !== null) reveal(other);
    reveal(first);
  }, [reveal]);

  useLayoutEffect(() => {
    following.current = false;
    keep();
  }, [keep, active]);
  useLayoutEffect(() => {
    following.current = marked !== null;
    keep();
  }, [keep, marked]);
  useLayoutEffect(() => keep(), [keep, joined]);
  useEffect(() => {
    const el = list.current;
    if (!el) return;
    // The row got narrower or wider (window, zoom, panels, the overflow button): the active tab
    // stays. After a pause, because a window resize is seen before the panels have been refitted.
    let later: ReturnType<typeof setTimeout> | undefined;
    const resized = () => {
      clearTimeout(later);
      later = setTimeout(keep, 40);
    };
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(resized);
    ro?.observe(el);
    window.addEventListener("resize", resized);
    el.addEventListener("scroll", measure, { passive: true });
    return () => {
      clearTimeout(later);
      ro?.disconnect();
      window.removeEventListener("resize", resized);
      el.removeEventListener("scroll", measure);
    };
  }, [measure, keep]);

  const closeTab = useCallback(
    async (key: string) => {
      const { keys, close } = now.current;
      if (!close) return;
      const at = keys.indexOf(key);
      const hadFocus = wrapper(key)?.contains(document.activeElement) ?? false;
      await close(key);
      if (!hadFocus) return;
      // After the row has re-rendered: the neighbour takes the focus (unless closing was refused).
      setTimeout(() => {
        const left = now.current.keys;
        const next = left.includes(key) ? key : left[Math.min(at, left.length - 1)];
        if (next !== undefined) focusTab(next);
      }, 0);
    },
    [focusTab, wrapper],
  );

  useEffect(() => {
    const el = list.current;
    if (!el) return;
    const onClose = (e: Event) => {
      const key = (e.target as HTMLElement).closest<HTMLElement>("[data-strip-key]")?.dataset.stripKey;
      if (key !== undefined) void closeTab(key);
    };
    el.addEventListener(CLOSE_TAB_EVENT, onClose);
    return () => el.removeEventListener(CLOSE_TAB_EVENT, onClose);
  }, [closeTab]);

  const stop = focused !== null && keys.includes(focused) ? focused : active !== null && keys.includes(active) ? active : (keys[0] ?? null);

  const tabProps = (key: string) => ({
    role: "tab" as const,
    tabIndex: key === stop ? 0 : -1,
    "aria-selected": key === active,
    onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
      if (e.target !== e.currentTarget) return;
      const step = moveStep(e);
      if (step && now.current.move) {
        e.preventDefault();
        now.current.move(key, step);
        // The tab is drawn in its new place: it keeps the keyboard and stays on screen.
        setTimeout(() => {
          focusTab(key);
          reveal(key);
        }, 0);
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const to = rovingTarget(e.key, now.current.keys.indexOf(key), now.current.keys.length);
      if (to !== null) {
        e.preventDefault();
        focusTab(now.current.keys[to]!);
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        now.current.activate(key);
      } else if ((e.key === "Delete" || e.key === "Backspace") && now.current.close) {
        e.preventDefault();
        void closeTab(key);
      }
    },
  });

  const listProps = {
    ref: list,
    role: "tablist" as const,
    onFocus: (e: FocusEvent<HTMLElement>) => {
      const key = (e.target as HTMLElement).closest<HTMLElement>("[data-strip-key]")?.dataset.stripKey;
      if (key === undefined) return;
      setFocused(key);
      reveal(key);
    },
    onBlur: (e: FocusEvent<HTMLElement>) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(null);
    },
    // Fades the edge that has more behind it (works on any background).
    style:
      edges.left || edges.right
        ? { maskImage: `linear-gradient(to right, ${edges.left ? "transparent, black 24px" : "black"}, ${edges.right ? "black calc(100% - 24px), transparent" : "black"})` }
        : undefined,
    "data-overflow": edges.overflow || undefined,
  };

  return { list, listProps, tabProps, edges, stop, closeTab };
}
