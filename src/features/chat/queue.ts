/** Pure rules of the chat list: waiting cards, queued messages, empty chats. */
import type { PendingImage } from "./images";
import type { AgentId, ChatItem, SessionRow } from "./types";
import type { PendingAttachment } from "./composerStore";

export type PendingByChat = Record<string, string[]>;

export function pendingIn(items: ChatItem[]): string[] {
  return items.filter((i) => i.kind === "approval" && i.status === "pending" && i.approvalId).map((i) => i.approvalId!);
}

/** Keeps the waiting cards of every chat from the items as they arrive. */
export function trackPending(pending: PendingByChat, sessionId: string, item: ChatItem): PendingByChat {
  if (item.kind !== "approval" || !item.approvalId) return pending;
  const list = pending[sessionId] ?? [];
  const has = list.includes(item.approvalId);
  if (item.status === "pending") return has ? pending : { ...pending, [sessionId]: [...list, item.approvalId] };
  return has ? { ...pending, [sessionId]: list.filter((id) => id !== item.approvalId) } : pending;
}

export function pendingCount(pending: PendingByChat): number {
  return Object.values(pending).reduce((n, l) => n + l.length, 0);
}

export interface Queued {
  key: string;
  text: string;
  model: string;
  images: PendingImage[];
  attachments: PendingAttachment[];
}

export interface Queue {
  list: Queued[];
  /** The turn was stopped or failed: nothing goes by itself. */
  held: boolean;
}

/** Did the last turn end in a way after which a queued follow-up should wait for the user? */
export function holdsQueue(items: ChatItem[]): boolean {
  let last = -1;
  items.forEach((i, n) => {
    if (i.kind === "user") last = n;
  });
  return items.slice(last + 1).some((i) => i.kind === "error" || (i.kind === "notice" && i.status === "stopped") || (i.kind === "tool" && i.status === "interrupted"));
}

/** An empty chat to show instead of making another: the current one first, else the newest. */
export function reusableChat(sessions: SessionRow[], items: Record<string, ChatItem[]>, activeId: string | null, folder: string | null, agent: AgentId = "claude"): string | null {
  const trim = (p: string) => p.replace(/(?!^)\/+$/, "");
  // A title (given by hand, or taken from the first message) or any trace of a turn means it was used.
  const empty = (s: SessionRow) =>
    (s.provider === undefined ? "claude" : s.provider) === agent && !s.title && !s.claudeSessionId && !s.lastUsage && s.totalCostUsd === 0 && (items[s.id]?.length ?? 0) === 0 && (folder === null ? /^\/(Users|home)\/[^/]+\/?$/.test(s.cwd) : trim(s.cwd) === trim(folder));
  const active = sessions.find((s) => s.id === activeId);
  return (active && empty(active) ? active : sessions.find(empty))?.id ?? null;
}
