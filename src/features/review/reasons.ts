/**
 * Reasons agents give for their edits (`edit_document` / `insert_text` with a `reason`): kept in
 * AMark's database (never in the document), keyed by the document and an edit id. The id is the
 * `a:<id>` provenance lane of the text the edit wrote (and of the tombstone of what it removed), so
 * a review card finds its reason through the lanes under it, whatever the text says, and the
 * reason follows the document when it is renamed or moved (the database row moves).
 *
 * Reasons recorded before M6 were in this webview's localStorage, matched to cards by text; they
 * are still read (never written) as a fallback for cards that carry no edit id.
 */
import { create } from "zustand";
import { reviewIpc } from "../../lib/ipc";
import { ANY_TOKEN } from "../comments/markerGrammar";

export interface AgentReason {
  path: string;
  reason: string;
  oldText: string;
  newText: string;
  at: number;
}

/** Reasons per document path: edit id -> reason; and, for edits of AMark's own chats, edit id -> turn. */
export const useReasons = create<{ byPath: Record<string, Record<string, string>>; turns: Record<string, Record<string, string>> }>(() => ({ byPath: {}, turns: {} }));

const loading = new Map<string, Promise<void>>();

export function newEditId(): string {
  const c = globalThis.crypto;
  return c?.randomUUID ? c.randomUUID().replace(/-/g, "").slice(0, 16) : Math.random().toString(36).slice(2, 18);
}

/**
 * Stores the reason for edit `editId` (call after the edit was applied under the lane `a:<editId>`),
 * and the agent turn it belongs to when it has one.
 */
export async function recordAgentReason(path: string, editId: string, reason: string, turn?: string): Promise<void> {
  const r = reason.trim().slice(0, 500);
  if (!r && !turn) return;
  useReasons.setState((s) => ({
    byPath: r ? { ...s.byPath, [path]: { ...(s.byPath[path] ?? {}), [editId]: r } } : s.byPath,
    turns: turn ? { ...s.turns, [path]: { ...(s.turns[path] ?? {}), [editId]: turn } } : s.turns,
  }));
  try {
    await reviewIpc.agentReasonSet(path, editId, r, turn);
  } catch {
    /* kept for this session in memory; reasons are a nicety */
  }
}

/** Loads the reasons of a document once (again with `force`, e.g. after a rename). */
export function loadReasons(path: string, force = false): Promise<void> {
  if (!force && (useReasons.getState().byPath[path] || loading.has(path))) return loading.get(path) ?? Promise.resolve();
  const p = reviewIpc
    .agentReasons(path)
    .then((rows) => {
      const map: Record<string, string> = {};
      const turns: Record<string, string> = {};
      for (const row of rows ?? []) {
        if (row.reason) map[row.id] = row.reason;
        if (row.turn) turns[row.id] = row.turn;
      }
      useReasons.setState((s) => ({ byPath: { ...s.byPath, [path]: { ...map, ...(s.byPath[path] ?? {}) } }, turns: { ...s.turns, [path]: { ...turns, ...(s.turns[path] ?? {}) } } }));
    })
    .catch(() => undefined)
    .finally(() => loading.delete(path));
  loading.set(path, p);
  return p;
}

/** The reason for a card: the newest of its agent edits that has one (ids come from the lanes). */
export function reasonForEdits(path: string, editIds: string[] | undefined, byPath = useReasons.getState().byPath): string | null {
  const map = byPath[path];
  if (!map || !editIds?.length) return null;
  for (let i = editIds.length - 1; i >= 0; i--) {
    const r = map[editIds[i]!];
    if (r) return r;
  }
  return null;
}

/** A document moved: its cached reasons follow (the database rows already moved with it). */
export function moveAgentReasons(from: string, to: string): void {
  useReasons.setState((s) => {
    const move = (all: Record<string, Record<string, string>>) => {
      if (!all[from]) return all;
      const next = { ...all, [to]: all[from]! };
      delete next[from];
      return next;
    };
    return { byPath: move(s.byPath), turns: move(s.turns) };
  });
  moveLegacy(from, to);
}

// ---- pre-M6 reasons (localStorage, text-matched; read-only) ----

const KEY = "amark.agentReasons";
const MAX_AGE_MS = 60 * 24 * 3600 * 1000;
let legacy: AgentReason[] | null = null;

function loadLegacy(): AgentReason[] {
  if (legacy) return legacy;
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(KEY);
    const list = raw ? (JSON.parse(raw) as AgentReason[]) : [];
    const cutoff = Date.now() - MAX_AGE_MS;
    legacy = Array.isArray(list) ? list.filter((r) => r && typeof r.reason === "string" && r.at > cutoff) : [];
  } catch {
    legacy = [];
  }
  return legacy;
}

function moveLegacy(from: string, to: string): void {
  const list = loadLegacy();
  if (!list.some((r) => r.path === from)) return;
  legacy = list.filter((r) => r.path !== to).map((r) => (r.path === from ? { ...r, path: to } : r));
  try {
    localStorage.setItem(KEY, JSON.stringify(legacy));
  } catch {
    /* ignore */
  }
}

const MARKERS = new RegExp(ANY_TOKEN, "g");
const norm = (s: string) => s.replace(MARKERS, "").replace(/\s+/g, " ").trim();

function overlaps(a: string, b: string): boolean {
  const x = norm(a);
  const y = norm(b);
  if (x.length < 2 || y.length < 2) return false;
  return x.includes(y) || y.includes(x);
}

/** Pre-M6 fallback: the most recent stored reason whose edit wrote (or removed) this card's text. */
export function legacyReasonFor(path: string, oldText: string, newText: string): string | null {
  const list = loadLegacy();
  for (let i = list.length - 1; i >= 0; i--) {
    const r = list[i]!;
    if (r.path !== path) continue;
    if (newText ? overlaps(r.newText, newText) : r.newText === "" && overlaps(r.oldText, oldText)) return r.reason;
  }
  return null;
}

/** Forgets the cached reasons (tests; the legacy list is read again from storage). */
export function clearAgentReasons(): void {
  legacy = null;
  useReasons.setState({ byPath: {}, turns: {} });
}
