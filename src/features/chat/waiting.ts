/**
 * "Waiting for you" (docs/PLAN.md M7): the chat's toggle badge, an announcement for screen readers,
 * and for every panel's waiting state the window title and, when AMark is not frontmost, a macOS
 * attention request.
 */
import { getCurrentWindow, UserAttentionType } from "@tauri-apps/api/window";
import { usePanelBadges, type PanelBadge } from "../../stores/panelBadges";
import type { PanelId } from "../../stores/layout";
import { headline, partsText } from "./approvalText";
import { pendingCount, type PendingByChat } from "./queue";
import { seenAt } from "./seen";
import type { ChatItem } from "./types";

export const TITLE = "AMark";
export const WAITING_TITLE = "AMark — Waiting for you";

/** How many things wait for the user: waiting panel badges, and the changes counted on the margin. */
export function waitingWeight(badges: Partial<Record<PanelId, PanelBadge>>): number {
  return (Object.entries(badges) as Array<[PanelId, PanelBadge]>).reduce((n, [id, b]) => n + (b.waiting ? Math.max(b.count ?? 1, 1) : id === "margin" ? (b.count ?? 0) : 0), 0);
}

export interface WindowSignals {
  setTitle: (title: string) => Promise<void>;
  isFocused: () => Promise<boolean>;
  requestAttention: (on: boolean) => Promise<void>;
}

function appWindow(): WindowSignals {
  return {
    setTitle: (t) => getCurrentWindow().setTitle(t),
    isFocused: () => getCurrentWindow().isFocused(),
    requestAttention: (on) => getCurrentWindow().requestUserAttention(on ? UserAttentionType.Informational : null),
  };
}

/** Follows the panel badges for the window as a whole. */
export function followBadges(signals: WindowSignals = appWindow()): () => void {
  let last = 0;
  const quiet = (p: Promise<unknown>) => void p.catch((e: unknown) => console.warn("could not signal that AMark waits", e));
  const apply = (weight: number) => {
    if (weight === last) return;
    if ((weight > 0) !== (last > 0)) quiet(signals.setTitle(weight > 0 ? WAITING_TITLE : TITLE));
    if (weight > last) quiet(signals.isFocused().then((focused) => (focused ? undefined : signals.requestAttention(true))));
    else if (weight === 0) quiet(signals.requestAttention(false));
    last = weight;
  };
  apply(waitingWeight(usePanelBadges.getState().badges));
  const un = usePanelBadges.subscribe((s) => apply(waitingWeight(s.badges)));
  return () => {
    un();
    apply(0);
  };
}

interface ChatSnapshot {
  pending: PendingByChat;
  items: Record<string, ChatItem[]>;
}

interface ChatLike {
  getState: () => ChatSnapshot;
  subscribe: (fn: (s: ChatSnapshot) => void) => () => void;
}

export function chatBadge(count: number): PanelBadge {
  return { waiting: count > 0, count: count || undefined, label: count === 0 ? undefined : count === 1 ? "Waiting for you: the agent asks for permission" : `Waiting for you: ${count} requests from the agent` };
}

/** A region outside the panels, so a card is announced while the chat is hidden too. */
function announcer(): { say: (text: string) => void; remove: () => void } {
  const el = document.createElement("div");
  el.setAttribute("role", "status");
  el.setAttribute("aria-live", "assertive");
  el.dataset.testid = "waiting-announcer";
  el.className = "sr-only";
  document.body.appendChild(el);
  return { say: (t) => (el.textContent = t), remove: () => el.remove() };
}

export function startWaiting(chat: ChatLike, signals?: WindowSignals): () => void {
  const region = announcer();
  const announced = new Set<string>();
  let count = -1;
  const apply = (s: ChatSnapshot) => {
    const n = pendingCount(s.pending);
    if (n !== count) {
      count = n;
      usePanelBadges.getState().set("chat", chatBadge(n));
      if (n === 0) region.say("");
    }
    for (const [sid, ids] of Object.entries(s.pending)) {
      for (const id of ids) {
        seenAt(id);
        if (announced.has(id)) continue;
        const item = s.items[sid]?.find((i) => i.approvalId === id);
        // Its transcript may still be on the way; then the next change brings it.
        if (!item && s.items[sid]) continue;
        announced.add(id);
        region.say(`The agent is waiting for you: ${item ? partsText(headline(item)) : "it asks for permission"}`);
      }
    }
  };
  apply(chat.getState());
  const un = chat.subscribe(apply);
  const unBadges = followBadges(signals);
  return () => {
    un();
    unBadges();
    region.remove();
    usePanelBadges.getState().clear("chat");
  };
}
