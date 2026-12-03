import { create } from "zustand";
import { ipc, reviewIpc } from "../../lib/ipc";
import { useSettings } from "../../stores/settings";
import type { CommentEntry, MarkerOp, Comment } from "./markers";

/** What an editor offers the comment features. Registered per document and view. */
export interface CommentBackend {
  /** Capture the current (non-empty) selection; the token is handed back to `add`. */
  captureSelection: () => { token: unknown; quote: string } | null;
  add: (token: unknown, entry: CommentEntry) => boolean;
  reply: (c: Comment, entry: CommentEntry) => boolean;
  remove: (c: Comment) => boolean;
  /** Viewport Y of the start of the comment's anchor (null when unknown). */
  anchorTop: (c: Comment) => number | null;
  reveal: (c: Comment) => void;
  /** Comments as the editor itself sees them (positions in the editor's coordinates). */
  comments: () => Comment[];
}

const backends = new Map<string, Partial<Record<"formatted" | "source", CommentBackend>>>();

export function registerCommentBackend(docId: string, view: "formatted" | "source", b: CommentBackend): () => void {
  const e = backends.get(docId) ?? {};
  e[view] = b;
  backends.set(docId, e);
  return () => {
    const cur = backends.get(docId);
    if (cur && cur[view] === b) delete cur[view];
  };
}

export function getCommentBackend(docId: string, view: "formatted" | "source"): CommentBackend | undefined {
  return backends.get(docId)?.[view];
}

export interface Composer {
  docId: string;
  token: unknown;
  quote: string;
}

interface CommentsState {
  showCards: boolean;
  collapsed: boolean;
  focused: Record<string, string | null>;
  /** Comment whose card is open as a popover (narrow panes), per document. */
  popover: Record<string, string | null>;
  setPopover: (docId: string, id: string | null) => void;
  composer: Composer | null;
  /** The comment that has its reply box open, per document. */
  replying: Record<string, string | null>;
  osName: string | null;
  toggleCards: () => void;
  toggleCollapsed: () => void;
  setFocused: (docId: string, id: string | null) => void;
  setComposer: (c: Composer | null) => void;
  setReplying: (docId: string, id: string | null) => void;
}

export const useComments = create<CommentsState>((set, get) => ({
  showCards: true,
  collapsed: true,
  focused: {},
  popover: {},
  composer: null,
  replying: {},
  osName: null,
  toggleCards: () => {
    const v = !get().showCards;
    set({ showCards: v });
    void ipc.prefsSet({ comment_cards_visible: v }).catch(() => undefined);
  },
  toggleCollapsed: () => {
    const v = !get().collapsed;
    set({ collapsed: v });
    void ipc.prefsSet({ comment_markers_collapsed: v }).catch(() => undefined);
  },
  setFocused: (docId, id) => set((s) => ({ focused: { ...s.focused, [docId]: id } })),
  setPopover: (docId, id) => set((s) => ({ popover: { ...s.popover, [docId]: id } })),
  setComposer: (composer) => set({ composer }),
  setReplying: (docId, id) => set((s) => ({ replying: { ...s.replying, [docId]: id } })),
}));

export async function loadCommentPrefs(): Promise<void> {
  const p = useSettings.getState().prefs as unknown as Record<string, unknown>;
  useComments.setState({
    showCards: p.comment_cards_visible !== false,
    // Source view shows comments as chips unless the markers were asked for.
    collapsed: p.comment_markers_collapsed !== false,
  });
  try {
    useComments.setState({ osName: await reviewIpc.userName() });
  } catch {
    /* fall back to "Reviewer" */
  }
}

export const DEFAULT_AGENT_NAME = "Claude";

/** Author of comments an agent writes without naming one itself: the user's setting, else the
 * name of the agent that is writing (`own`; Claude's when it is not said). */
export function agentName(own?: string): string {
  return useSettings.getState().prefs.agent_comment_name?.trim() || own || DEFAULT_AGENT_NAME;
}

const AGENTS = /^(claude|claude code|codex|copilot|github copilot|cursor|gemini|devin|aider|amark agent)$/i;

/** Was a comment of this name written by an agent? Markers carry a name only, so: the agent's configured name or a known one, never the user's own. */
export function isAgentAuthor(name: string | undefined): boolean {
  const n = name?.trim();
  if (!n || n === reviewerName()) return false;
  return n.toLowerCase() === agentName().toLowerCase() || AGENTS.test(n);
}

export function reviewerName(): string {
  const name = useSettings.getState().prefs.reviewer_name?.trim();
  return name || useComments.getState().osName || "Reviewer";
}

export type { MarkerOp };
