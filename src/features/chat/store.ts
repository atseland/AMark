import { create } from "zustand";
import { agentEvents, agentIpc, errorMessage } from "../../lib/ipc";
import { useFolder } from "../../stores/folder";
import { useUi } from "../../stores/ui";
import { activeAgent, CLAUDE } from "./agents";
import { useComposer } from "./composerStore";
import { appendDelta, upsertItem } from "./itemState";
import { holdsQueue, pendingIn, reusableChat, trackPending, type PendingByChat, type Queue, type Queued } from "./queue";
import type { AgentId, AgentInfo, ApprovalChoice, Attachment, ChatItem, CliStatus, Permission, SessionRow, SessionStatus } from "./types";
import { startWaiting } from "./waiting";

interface ChatState {
  ready: boolean;
  /** The agents the app can run. */
  providers: readonly AgentInfo[];
  /** The program of the shown chat's agent: found, signed in. */
  cli: CliStatus | null;
  /** A check of the CLI is running; `rechecked`: the user asked for the last one. */
  checking: boolean;
  rechecked: boolean;
  sessions: SessionRow[];
  activeId: string | null;
  items: Record<string, ChatItem[]>;
  statuses: Record<string, SessionStatus>;
  /** Model picked for the active conversation: "default" or one of its agent's. */
  model: string;
  /** Ids of the cards that wait for an answer, by chat. */
  pending: PendingByChat;
  permissions: Record<string, Permission[]>;
  /** Messages written while the agent was working, by chat. */
  queues: Record<string, Queue>;
  init: () => Promise<void>;
  checkCli: (asked?: boolean) => Promise<void>;
  /** An empty chat of `agent` (default: the shown chat's). */
  newChat: (agent?: AgentId) => Promise<string | null>;
  select: (id: string) => Promise<void>;
  remove: (id: string) => Promise<void>;
  rename: (id: string, title: string) => Promise<void>;
  setModel: (model: string) => void;
  /** Sends `text` with whatever is waiting in the composer (unless `keepComposer`), and `attachments` given here. False: nothing was sent. */
  send: (text: string, opts?: { keepComposer?: boolean; attachments?: Attachment[] }) => Promise<boolean>;
  /** Reads a chat's messages if they are not in memory yet (a card shows a thread of a chat that is not on screen). */
  load: (id: string) => Promise<void>;
  retry: () => Promise<void>;
  interrupt: () => void;
  respond: (approvalId: string, choice: ApprovalChoice) => void;
  revoke: (sessionId: string, permissionId: string) => void;
  /** Sends the first queued message of a chat now (it was held after a stop or an error). */
  sendQueued: (sessionId: string) => Promise<void>;
  /** Takes a message out of the queue. */
  unqueue: (sessionId: string, key: string) => Queued | undefined;
}

/** Events that arrive while a session's items are being loaded are replayed afterwards. */
const loading = new Map<string, Array<(items: ChatItem[]) => ChatItem[]>>();

function mutateItems(sid: string, f: (items: ChatItem[]) => ChatItem[]) {
  const queue = loading.get(sid);
  if (queue) {
    queue.push(f);
    return;
  }
  useChat.setState((s) => (s.items[sid] ? { items: { ...s.items, [sid]: f(s.items[sid]) } } : s));
}

async function loadItems(sid: string) {
  loading.set(sid, []);
  try {
    const [stored, permissions] = await Promise.all([agentIpc.items(sid), agentIpc.permissions(sid)]);
    const items = (loading.get(sid) ?? []).reduce((list, f) => f(list), stored);
    useChat.setState((s) => ({ items: { ...s.items, [sid]: items }, permissions: { ...s.permissions, [sid]: permissions }, pending: { ...s.pending, [sid]: pendingIn(items) } }));
  } finally {
    loading.delete(sid);
  }
}

let nextQueued = 1;
/** Chats whose queued message is on its way (a status event must not send it twice). */
const flushing = new Set<string>();

function setQueue(sid: string, f: (q: Queue) => Queue) {
  useChat.setState((s) => {
    const next = f(s.queues[sid] ?? { list: [], held: false });
    const queues = { ...s.queues };
    if (next.list.length) queues[sid] = next;
    else delete queues[sid];
    return { queues };
  });
}

/** Sends a message to a chat; false (with the reason shown) when nothing was sent. */
async function deliver(sid: string, m: Omit<Queued, "key">): Promise<boolean> {
  try {
    // "default" is sent as an explicit reset: `null` would mean "keep the chat's model".
    await agentIpc.send(
      sid,
      m.text,
      m.model,
      m.images.map(({ mime, data, name }) => ({ mime, data, ...(name ? { name } : {}) })),
      m.attachments.map(({ label, text }) => ({ label, text })),
    );
    return true;
  } catch (e) {
    useUi.getState().notify(errorMessage(e), "error");
    return false;
  }
}

/** The agent finished a turn in `sid`: the next queued message goes, unless the turn went wrong. */
function afterTurn(sid: string) {
  const s = useChat.getState();
  const queue = s.queues[sid];
  if (!queue || queue.held) return;
  if (holdsQueue(s.items[sid] ?? [])) return setQueue(sid, (q) => ({ ...q, held: true }));
  void s.sendQueued(sid);
}

/** The shown chat talks to another agent: what was known of the program was about the other one. */
function agentChanged() {
  useChat.setState({ cli: null, rechecked: false });
  void useChat.getState().checkCli();
}

function sessionModel(row: SessionRow | undefined): string {
  return row?.model || "default";
}

export const useChat = create<ChatState>((set, get) => ({
  ready: false,
  providers: [CLAUDE],
  cli: null,
  checking: false,
  rechecked: false,
  sessions: [],
  activeId: null,
  items: {},
  statuses: {},
  model: "default",
  pending: {},
  permissions: {},
  queues: {},

  init: async () => {
    try {
      set({ providers: await agentIpc.providers() });
    } catch (e) {
      useUi.getState().notify(`Could not list the agents: ${errorMessage(e)}`, "error");
    }
    try {
      const { sessions, statuses } = await agentIpc.sessionsList();
      const activeId = get().activeId ?? sessions[0]?.id ?? null;
      set({ sessions, statuses, activeId, ready: true, model: sessionModel(sessions.find((s) => s.id === activeId)) });
      // Chats at work (the page was reloaded): their cards may be waiting.
      const busy = sessions.filter((s) => s.id !== activeId && (statuses[s.id] ?? "idle") !== "idle").map((s) => s.id);
      await Promise.all([...(activeId ? [activeId] : []), ...busy].map(loadItems));
    } catch (e) {
      set({ ready: true });
      useUi.getState().notify(`Could not load chats: ${errorMessage(e)}`, "error");
    }
    void get().checkCli();
  },

  checkCli: async (asked) => {
    set({ checking: true });
    const agent = activeAgent(get()).id;
    let cli: CliStatus;
    try {
      cli = await agentIpc.cliStatus(agent);
    } catch (e) {
      cli = { found: false, path: null, version: null, loggedIn: false, email: null, hint: errorMessage(e) };
    }
    if (agent !== "claude" && cli.found) {
      // Asking another agent's program also learns the models it offers.
      try {
        set({ providers: await agentIpc.providers() });
      } catch {
        // The list there is stays.
      }
    }
    // A chat of another agent was shown meanwhile: its own check answers.
    if (activeAgent(get()).id !== agent) return;
    set({ cli, checking: false, rechecked: Boolean(asked) });
  },

  newChat: async (agent) => {
    const folder = useFolder.getState().folder;
    const current = activeAgent(get()).id;
    const wanted = agent ?? current;
    // A chat nothing was said in is as good as a new one.
    const empty = reusableChat(get().sessions, get().items, get().activeId, folder, wanted);
    if (empty) {
      if (empty !== get().activeId) await get().select(empty);
      return empty;
    }
    try {
      // The picked model goes along only to a chat of the same agent.
      const model = wanted !== current || get().model === "default" ? null : get().model;
      const row = await agentIpc.sessionCreate(folder, model, wanted);
      set((s) => ({ sessions: [row, ...s.sessions], activeId: row.id, items: { ...s.items, [row.id]: [] }, model: sessionModel(row) }));
      if (wanted !== current) agentChanged();
      return row.id;
    } catch (e) {
      useUi.getState().notify(`Could not start a chat: ${errorMessage(e)}`, "error");
      return null;
    }
  },

  select: async (id) => {
    const row = get().sessions.find((s) => s.id === id);
    const before = activeAgent(get()).id;
    set({ activeId: id, model: sessionModel(row) });
    if (activeAgent(get()).id !== before) agentChanged();
    await loadItems(id);
  },

  remove: async (id) => {
    try {
      await agentIpc.sessionDelete(id);
    } catch (e) {
      useUi.getState().notify(`Could not delete the chat: ${errorMessage(e)}`, "error");
      return;
    }
    const before = activeAgent(get()).id;
    const sessions = get().sessions.filter((s) => s.id !== id);
    const activeId = get().activeId === id ? (sessions[0]?.id ?? null) : get().activeId;
    set((s) => {
      const without = <T,>(map: Record<string, T>) => Object.fromEntries(Object.entries(map).filter(([k]) => k !== id));
      return { sessions, items: without(s.items), pending: without(s.pending), permissions: without(s.permissions), queues: without(s.queues), activeId, model: sessionModel(sessions.find((x) => x.id === activeId)) };
    });
    if (activeAgent(get()).id !== before) agentChanged();
    if (activeId && !get().items[activeId]) await loadItems(activeId);
  },

  rename: async (id, title) => {
    try {
      // The new title arrives as an `agent://session` event.
      await agentIpc.sessionRename(id, title);
    } catch (e) {
      useUi.getState().notify(`Could not rename the chat: ${errorMessage(e)}`, "error");
    }
  },

  setModel: (model) => set({ model }),

  load: async (id) => {
    if (!get().items[id] && !loading.has(id)) await loadItems(id);
  },

  send: async (text, opts) => {
    let sid = get().activeId;
    if (!sid) sid = await get().newChat();
    if (!sid) return false;
    if (!get().items[sid]) set((s) => ({ items: { ...s.items, [sid!]: [] } }));
    const waiting = opts?.keepComposer ? { images: [], attachments: [] } : useComposer.getState().take();
    const own = (opts?.attachments ?? []).map((a, i) => ({ ...a, key: `own${i}` }));
    const message = { text, model: get().model, images: waiting.images, attachments: [...own, ...waiting.attachments] };
    // While the agent works (or older messages wait their turn) the message is queued, in sight.
    if ((get().statuses[sid] ?? "idle") !== "idle" || get().queues[sid]) {
      setQueue(sid, (q) => ({ ...q, list: [...q.list, { ...message, key: `q${nextQueued++}` }] }));
      return true;
    }
    if (await deliver(sid, message)) return true;
    // Nothing reached the transcript (a failure after that is shown there, with Retry).
    useComposer.getState().restore(waiting);
    return false;
  },

  sendQueued: async (sid) => {
    const first = get().queues[sid]?.list[0];
    if (!first || flushing.has(sid) || (get().statuses[sid] ?? "idle") !== "idle") return;
    flushing.add(sid);
    try {
      if (await deliver(sid, first)) setQueue(sid, (q) => ({ held: false, list: q.list.filter((m) => m.key !== first.key) }));
      else setQueue(sid, (q) => ({ ...q, held: true }));
    } finally {
      flushing.delete(sid);
    }
  },

  unqueue: (sid, key) => {
    const found = get().queues[sid]?.list.find((m) => m.key === key);
    setQueue(sid, (q) => ({ ...q, list: q.list.filter((m) => m.key !== key) }));
    return found;
  },

  retry: async () => {
    const sid = get().activeId;
    if (!sid) return;
    try {
      await agentIpc.retry(sid, get().model);
    } catch (e) {
      useUi.getState().notify(errorMessage(e), "error");
    }
  },

  interrupt: () => {
    const sid = get().activeId;
    if (sid) void agentIpc.interrupt(sid);
  },

  respond: (approvalId, choice) => {
    void agentIpc.approvalRespond(approvalId, choice).catch((e) => useUi.getState().notify(errorMessage(e), "error"));
  },

  revoke: (sessionId, permissionId) => {
    void agentIpc.permissionRevoke(sessionId, permissionId).catch((e) => useUi.getState().notify(`Could not withdraw the permission: ${errorMessage(e)}`, "error"));
  },
}));

const imageCache = new Map<string, Promise<string>>();

/** `data:` URL of a stored chat image (images never change, so one fetch each). */
export function chatImageUrl(sessionId: string, imageId: string): Promise<string> {
  const key = `${sessionId}/${imageId}`;
  let p = imageCache.get(key);
  if (!p) {
    p = agentIpc.image(sessionId, imageId);
    p.catch(() => imageCache.delete(key));
    imageCache.set(key, p);
  }
  return p;
}

let started = false;

/** Subscribe to agent events once. Returns the unlisten function. */
export async function startChat(): Promise<() => void> {
  if (started) return () => undefined;
  started = true;
  const unlisten = await Promise.all([
    agentEvents.onItem(({ sessionId, item }) => {
      // Known for every chat, whether or not its transcript is loaded.
      useChat.setState((s) => ({ pending: trackPending(s.pending, sessionId, item) }));
      mutateItems(sessionId, (items) => upsertItem(items, item));
    }),
    agentEvents.onDelta(({ sessionId, itemId, text }) => mutateItems(sessionId, (items) => appendDelta(items, itemId, text))),
    agentEvents.onStatus(({ sessionId, status }) => {
      useChat.setState((s) => ({ statuses: { ...s.statuses, [sessionId]: status } }));
      if (status === "idle") afterTurn(sessionId);
    }),
    agentEvents.onPermissions(({ sessionId, permissions }) => useChat.setState((s) => ({ permissions: { ...s.permissions, [sessionId]: permissions } }))),
    agentEvents.onSession((row) =>
      useChat.setState((s) => ({
        sessions: s.sessions.some((x) => x.id === row.id) ? s.sessions.map((x) => (x.id === row.id ? row : x)) : [row, ...s.sessions],
      })),
    ),
  ]);
  // Handle for scripted verification (see docs/DEVLOG.md).
  (window as unknown as { __amarkChat?: unknown }).__amarkChat = useChat;
  const stopWaiting = startWaiting(useChat);
  await useChat.getState().init();
  return () => {
    started = false;
    stopWaiting();
    unlisten.forEach((u) => u());
  };
}
