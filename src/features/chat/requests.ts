/**
 * The requests that wait, of every chat, each with its one place (`placement.ts`), and the way to
 * one of them. Nothing here answers a request: it only decides where the card stands and brings the
 * keyboard to it.
 */
import { useEffect, useMemo, useState } from "react";
import { create } from "zustand";
import { fitOf, useLayout } from "../../stores/layout";
import { useBrowser } from "../browser/store";
import { useSourceViewer } from "../sources/viewerStore";
import { useComposer } from "./composerStore";
import { countdown, placeOf, type Countdown, type Place, type PlaceView } from "./placement";
import { seenAt } from "./seen";
import { useChat } from "./store";
import type { ChatItem } from "./types";

export interface Waiting {
  sessionId: string;
  item: ChatItem;
}

interface Snapshot {
  pending: Record<string, string[]>;
  items?: Record<string, ChatItem[]>;
}

/** The waiting cards of every chat, the one that has waited longest first. */
export function waitingRequests(chat: Snapshot): Waiting[] {
  const out: Waiting[] = [];
  for (const [sessionId, ids] of Object.entries(chat.pending)) {
    for (const id of ids) {
      const item = chat.items?.[sessionId]?.find((i) => i.approvalId === id && i.status === "pending");
      if (!item) continue;
      seenAt(id);
      out.push({ sessionId, item });
    }
  }
  return out.sort((a, b) => seenAt(a.item.approvalId!) - seenAt(b.item.approvalId!));
}

export function currentView(): PlaceView {
  const layout = useLayout.getState();
  const fit = fitOf(layout);
  const viewer = useSourceViewer.getState();
  return { focus: layout.focus, lane: fit.lane, tenant: fit.tenant, activeTab: useBrowser.getState().nav.activeTab, copy: viewer.request !== null && viewer.mode === "copy" };
}

export function useRequestView(): PlaceView {
  const focus = useLayout((s) => s.focus);
  const lane = useLayout((s) => fitOf(s).lane);
  const tenant = useLayout((s) => fitOf(s).tenant);
  const activeTab = useBrowser((s) => s.nav.activeTab);
  const copy = useSourceViewer((s) => s.request !== null && s.mode === "copy");
  return useMemo(() => ({ focus, lane, tenant, activeTab, copy }), [focus, lane, tenant, activeTab, copy]);
}

/** The requests whose place is `place` right now. */
export function useRequests(place: Place): Waiting[] {
  const pending = useChat((s) => s.pending);
  const items = useChat((s) => s.items);
  const view = useRequestView();
  return useMemo(() => waitingRequests({ pending, items }).filter((r) => placeOf(r.item, view) === place), [pending, items, view, place]);
}

/** The popover of the strip's marker (or, in focus mode, of the chip). */
export const useRequestPopover = create<{ open: boolean }>(() => ({ open: false }));

export const PENDING_CARD = '[data-testid="chat-approval"][data-status="pending"]';
const cardSelector = (approvalId: string) => `${PENDING_CARD}[data-approval="${approvalId.replace(/["\\]/g, "\\$&")}"]`;

/** Is the card of this request on screen? Every place draws its cards only while it can be seen. */
export function cardOnScreen(approvalId: string): boolean {
  return document.querySelector(cardSelector(approvalId)) !== null;
}

/** The card may still be on its way to the screen (the transcript loads, a popover opens). */
function focusCard(approvalId: string | undefined, tries: number): void {
  requestAnimationFrame(() => {
    const card = document.querySelector<HTMLElement>(approvalId ? cardSelector(approvalId) : PENDING_CARD);
    if (card) card.focus();
    else if (tries > 0) focusCard(approvalId, tries - 1);
    else useComposer.getState().focus();
  });
}

/**
 * Brings a waiting request on screen and gives it the keyboard: the one asked for, else the one
 * of the shown chat that has waited longest, else the oldest of all. Never answers it.
 */
export async function showRequest(approvalId?: string): Promise<void> {
  const chat = useChat.getState();
  const waits = (id: string | null) => !!id && (chat.pending[id]?.length ?? 0) > 0;
  const all = waitingRequests(chat);
  const target = approvalId ? all.find((r) => r.item.approvalId === approvalId) : (all.find((r) => r.sessionId === chat.activeId) ?? all[0]);
  // The chat that waits comes along, so that what led to the request is in sight with it.
  const session = target?.sessionId ?? (waits(chat.activeId) ? chat.activeId : (Object.keys(chat.pending).find(waits) ?? null));
  if (session && session !== chat.activeId && (approvalId !== undefined || !waits(chat.activeId))) await chat.select(session);
  if (target) {
    const place = placeOf(target.item, currentView());
    if (place === "marker" || place === "focus") useRequestPopover.setState({ open: true });
  }
  focusCard(target?.item.approvalId, 30);
}

/** The time, once a second while there is an end to count to; read anew when that end changes. */
export function useNow(end: number | undefined): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (end === undefined) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [end]);
  return now;
}

/** The countdown of the request that ends soonest, for the chip; null when none ends soon. */
export function useSoonest(): Countdown | null {
  const pending = useChat((s) => s.pending);
  const items = useChat((s) => s.items);
  const ends = useMemo(
    () =>
      waitingRequests({ pending, items })
        .map((r) => r.item.expiresAt)
        .filter((e): e is number => e !== undefined),
    [pending, items],
  );
  const soonest = ends.length ? Math.min(...ends) : undefined;
  const now = useNow(soonest);
  return countdown(soonest, now);
}
