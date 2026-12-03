import type { ChatItem, LastUsage, SessionRow } from "./types";

/** Insert or replace an item (items are ordered by id). */
export function upsertItem(items: ChatItem[], item: ChatItem): ChatItem[] {
  const i = items.findIndex((x) => x.id === item.id);
  if (i >= 0) {
    const next = items.slice();
    next[i] = item;
    return next;
  }
  const next = [...items, item];
  if (items.length > 0 && items[items.length - 1]!.id > item.id) next.sort((a, b) => a.id - b.id);
  return next;
}

export function appendDelta(items: ChatItem[], itemId: number, text: string): ChatItem[] {
  const i = items.findIndex((x) => x.id === itemId);
  if (i < 0) return items;
  const next = items.slice();
  next[i] = { ...items[i]!, text: (items[i]!.text ?? "") + text };
  return next;
}

export function parseUsage(row: SessionRow | undefined): LastUsage | null {
  if (!row?.lastUsage) return null;
  try {
    return JSON.parse(row.lastUsage) as LastUsage;
  } catch {
    return null;
  }
}

function compact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k`;
  return String(n);
}

export function formatCost(usd: number): string {
  if (usd === 0) return "$0";
  return usd < 0.01 ? "<$0.01" : `$${usd.toFixed(2)}`;
}

/** "Last turn: 42k in, 1.2k out · chat $0.13" */
export function usageLine(row: SessionRow | undefined): string {
  if (!row) return "";
  const u = parseUsage(row);
  const parts: string[] = [];
  if (u) parts.push(`Last turn: ${compact(u.inputTokens + u.cacheReadTokens + u.cacheCreationTokens)} in, ${compact(u.outputTokens)} out`);
  if (row.totalCostUsd > 0) parts.push(`chat ${formatCost(row.totalCostUsd)}`);
  return parts.join(" · ");
}

/** "claude-haiku-5-5-20251001" -> "Haiku 5.5"; a name of another shape stays as it is. */
export function modelName(id: string | null | undefined): string {
  if (!id) return "";
  const m = /^(?:[a-z]+\.)?claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:\[.*\])?$/.exec(id);
  if (!m) return id;
  return `${m[1]![0]!.toUpperCase()}${m[1]!.slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ""}`;
}

/** The model that answered last in this chat. */
export function answeredBy(row: SessionRow | undefined): string {
  return modelName(parseUsage(row)?.model);
}

const DAY = 86_400_000;

/** When a chat was last used, for its row in the list. */
export function whenUsed(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((start(now) - start(d)) / DAY);
  if (days <= 0) return d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  if (days === 1) return "Yesterday";
  if (days < 7) return d.toLocaleDateString("en-GB", { weekday: "short" });
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
}

/** Last path segment-ish label for a tool name: mcp__amark__read_document -> read_document. */
export function toolLabel(name: string | undefined): { server: string | null; tool: string } {
  if (!name) return { server: null, tool: "tool" };
  const m = /^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/.exec(name);
  return m ? { server: m[1]!, tool: m[2]! } : { server: null, tool: name };
}

/** One-line preview of a tool input. */
export function inputPreview(input: unknown): string {
  if (input == null) return "";
  if (typeof input !== "object") return String(input);
  const o = input as Record<string, unknown>;
  for (const k of ["command", "file_path", "path", "pattern", "url", "ref", "expression", "old_string", "text", "key"]) {
    if (typeof o[k] === "string" && o[k]) return String(o[k]).replace(/\s+/g, " ").slice(0, 120);
  }
  const s = JSON.stringify(input);
  return s === "{}" ? "" : s.slice(0, 120);
}
