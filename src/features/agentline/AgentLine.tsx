/**
 * The agent line under the document column. Idle it is one line: what happened last, the message
 * box, the agent and Send. While the agent works it grows (board A2): the chat, the steps of the
 * turn, the last message and the reply as it comes, the queue, and Stop. While the chat is in the
 * pane it only says so. It is a view of the same chat as the pane (the chat store and the one
 * composer, `chat/composerField`), not a chat of its own. A request that waits is not answered
 * here: it stands by what it is about (`chat/placement.ts`).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Icon, type IconName } from "../../components/Icon";
import { IconButton } from "../../components/IconButton";
import { useDocuments } from "../../stores/documents";
import { fitOf, useLayout } from "../../stores/layout";
import { activeAgent, agentChoices, SHOW_PLANNED } from "../chat/agents";
import { AgentPicker } from "../chat/AgentPicker";
import { agentState, currentTurn, type AgentState } from "../chat/agentState";
import { NewChatButton, NewFolderOffer, useChatEscape, WaitingElsewhere } from "../chat/ChatPanel";
import { Waiting } from "../chat/Composer";
import { useComposerField } from "../chat/composerField";
import { useComposer } from "../chat/composerStore";
import { QueuedMessages } from "../chat/Queued";
import { SessionList } from "../chat/SessionList";
import { useChat } from "../chat/store";
import { rowState, rowWords, STATE_WORD, type RowState } from "../chat/toolText";
import type { ChatItem } from "../chat/types";
import { useReview } from "../review/store";

/** How many steps the line shows; the earlier ones are counted. */
export const STEPS_SHOWN = 3;

const STEP_ICON: Record<RowState, IconName> = { running: "refresh", waiting: "hourglass", done: "check", failed: "close", stopped: "stop", denied: "close", skipped: "close" };

export interface Step {
  id: number;
  state: RowState;
  verb: string;
  target: string;
}

/** The tool calls of a turn as short steps: "read notes.md". */
export function stepsOf(turn: readonly ChatItem[]): Step[] {
  return turn
    .filter((i) => i.kind === "tool")
    .map((item) => {
      const cards = turn.filter((c) => c.kind === "approval" && c.toolUseId && c.toolUseId === item.toolUseId && c.status !== "blocked");
      const state = rowState(item, cards);
      const words = rowWords(item, cards[0]);
      const verb = state === "done" ? words.done : words.base;
      return { id: item.id, state, verb: verb.charAt(0).toLowerCase() + verb.slice(1), target: words.target };
    });
}

/** Steps of one kind in a row are one chip: "read retrieval.md, evals.md". */
export function chipsOf(steps: readonly Step[]): Step[] {
  const out: Step[] = [];
  for (const s of steps) {
    const last = out[out.length - 1];
    if (last && last.verb === s.verb && last.state === s.state && s.target && last.target) {
      if (!last.target.split(", ").includes(s.target)) out[out.length - 1] = { ...last, target: `${last.target}, ${s.target}` };
    } else out.push(s);
  }
  return out;
}

function Steps({ steps }: { steps: Step[] }) {
  const chips = chipsOf(steps);
  const shown = chips.slice(-STEPS_SHOWN);
  const earlier = chips.length - shown.length;
  return (
    <ul className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden" aria-label="Steps of this turn">
      {earlier > 0 && <li className="shrink-0 text-[12px] text-faint">+{earlier}</li>}
      {shown.map((s) => (
        <li key={s.id} data-testid="agent-step" data-state={s.state} className="flex h-6 min-w-0 shrink items-center gap-1.5 rounded-md border border-line bg-bg px-2 text-[12px]">
          <Icon name={STEP_ICON[s.state]} size={12} className="shrink-0" />
          <span className="sr-only">{STATE_WORD[s.state]}: </span>
          <span className="shrink-0 whitespace-nowrap">{s.verb}</span>
          {s.target && <span className="min-w-0 truncate font-mono text-[12px]">{s.target}</span>}
        </li>
      ))}
    </ul>
  );
}

/** "Done · 7 changes": what the last turn came to, said in front of the message box. */
export function statusWords(state: AgentState, changes: number): string {
  if (state.phase === "done") return changes ? `Done · ${changes} change${changes === 1 ? "" : "s"}` : "Done";
  if (state.phase === "stopped") return `Stopped${state.reason ? ` · ${state.reason}` : ""}`;
  return "";
}

/** Pending changes of the open document that the agent wrote. */
function useAgentChanges(): number {
  const activeId = useDocuments((s) => s.activeId);
  return useReview((s) => (activeId ? (s.byDoc[activeId]?.changes.filter((c) => c.origin === "agent" || c.origin === "mixed").length ?? 0) : 0));
}

function AgentButton() {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const agent = useChat(activeAgent);
  const providers = useChat((s) => s.providers);
  const newChat = useChat((s) => s.newChat);
  const choices = useMemo(() => agentChoices(providers, SHOW_PLANNED), [providers]);
  const one = choices.length <= 1;
  return (
    <span className="relative flex shrink-0">
      <button
        ref={button}
        type="button"
        className="am-btn"
        data-testid="agent-line-agent"
        aria-haspopup={one ? undefined : "dialog"}
        aria-expanded={one ? undefined : open}
        aria-label={`Agent: ${agent.name}${one ? "" : ". Choose another agent for a new chat"}`}
        title={one ? `This chat talks to ${agent.name}` : `This chat talks to ${agent.name}. Choosing another starts a new chat.`}
        onClick={() => !one && setOpen((o) => !o)}
      >
        {agent.name}
      </button>
      {open && (
        <AgentPicker
          choices={choices}
          anchor={button}
          title="Chat with"
          className="right-0 bottom-[34px]"
          onPick={(id) => id !== agent.id && void newChat(id)}
          onClose={() => setOpen(false)}
        />
      )}
    </span>
  );
}

/** The message box with the agent and Send or Stop. */
function Box({ status, working }: { status: string; working: boolean }) {
  const { field, submit, busy, blocked, empty, agent } = useComposerField({ max: 120 });
  const interrupt = useChat((s) => s.interrupt);
  const talked = useChat((s) => !!s.activeId && (s.items[s.activeId]?.length ?? 0) > 0);
  const selected = useComposer((s) => s.attachments.length > 0);
  const toPane = () => {
    useLayout.getState().setVisible("chat", true);
    useComposer.getState().focus();
  };
  const placeholder = blocked ? `${agent.product} is not ready` : busy ? "Follow-up (Enter queues it)" : selected ? "Ask about the selection" : talked ? "Message the agent" : "Give the agent a task, or ask about this spec";
  return (
    <div className="am-field rounded-[10px] border border-control bg-bg">
      <Waiting />
      <div className="flex items-end gap-1.5 px-2 py-[5px]">
        {/* Always there, so that a change of state is read out. */}
        <span role="status" aria-live="polite" className="shrink-0 self-center text-[12px] text-faint empty:sr-only" data-testid="agent-line-status">
          {status}
        </span>
        <textarea {...field} rows={1} placeholder={placeholder} className="min-h-7 min-w-0 flex-1 resize-none bg-transparent py-[5px] text-[12.5px] leading-[18px] outline-none placeholder:text-faint" />
        {talked && !working && <IconButton icon="toPane" title="Open chat in pane" data-testid="agent-line-to-pane" onClick={toPane} />}
        <AgentButton />
        {busy && !empty && (
          <button type="button" className="am-btn" data-testid="chat-queue-add" title="Send when the agent is done (Enter)" onClick={() => void submit()}>
            Queue
          </button>
        )}
        {busy ? (
          <button type="button" className="am-btn am-btn-primary" data-testid="chat-stop" title="Stop (Esc)" onClick={interrupt}>
            <Icon name="stop" size={12} />
            Stop
          </button>
        ) : (
          <button type="button" className="am-btn am-btn-primary" data-testid="chat-send" title="Send (Enter)" disabled={empty || blocked} onClick={() => void submit()}>
            Send
          </button>
        )}
      </div>
    </div>
  );
}

const NONE: ChatItem[] = [];

/** The program of the agent is missing or not signed in: the chat says what to do. */
function NotReady() {
  const cli = useChat((s) => s.cli);
  const agent = useChat(activeAgent);
  if (!cli || (cli.found && cli.loggedIn && !cli.refused)) return null;
  const what = !cli.found ? `${agent.product} was not found.` : cli.refused ? `This version of ${agent.product} cannot be used.` : `${agent.product} is not signed in.`;
  return (
    <div className="flex items-center gap-2 text-[12px] text-warning" data-testid="agent-line-not-ready">
      <Icon name="alert" size={13} className="shrink-0" />
      <span className="min-w-0 flex-1">{what}</span>
      <button type="button" className="am-btn" onClick={() => useLayout.getState().setVisible("chat", true)}>
        What to do
      </button>
    </div>
  );
}

/** What a working agent is at, in a word or two. */
function useWorkingWord(items: readonly ChatItem[]): string {
  const starting = useChat((s) => !!s.activeId && s.statuses[s.activeId] === "starting");
  const waiting = currentTurn(items).some((i) => i.kind === "approval" && i.status === "pending");
  return starting ? "Starting…" : waiting ? "Waiting for your answer" : "Working…";
}

function Working({ items, collapsed, setCollapsed }: { items: readonly ChatItem[]; collapsed: boolean; setCollapsed: (v: boolean) => void }) {
  const row = useChat((s) => s.sessions.find((x) => x.id === s.activeId));
  const [list, setList] = useState(false);
  const title = useRef<HTMLButtonElement>(null);
  const turn = currentTurn(items);
  const steps = stepsOf(turn);
  const asked = [...items].reverse().find((i) => i.kind === "user");
  const reply = [...turn].reverse().find((i) => i.kind === "text" && i.text);
  const word = useWorkingWord(items);
  const toPane = () => {
    useLayout.getState().setVisible("chat", true);
    useComposer.getState().focus();
  };
  return (
    <>
      <div className="relative flex items-center gap-1.5">
        {!collapsed && (
          <>
            <button ref={title} type="button" className="am-btn max-w-[11rem] !shrink !justify-start" data-testid="agent-line-title" aria-haspopup="dialog" aria-expanded={list} title="Chats" onClick={() => setList((o) => !o)}>
              <span className="truncate">{row?.title || "New chat"}</span>
            </button>
            <NewChatButton onOpen={() => setList(false)} />
          </>
        )}
        <Steps steps={steps} />
        <IconButton icon="toPane" title="Open chat in pane" data-testid="agent-line-to-pane" onClick={toPane} />
        <button type="button" className="am-btn am-btn-icon" data-testid="agent-line-collapse" aria-expanded={!collapsed} aria-label={collapsed ? "Expand the agent line" : "Collapse the agent line"} title={collapsed ? "Expand" : "Collapse"} onClick={() => setCollapsed(!collapsed)}>
          <Icon name={collapsed ? "chevronUp" : "chevronDown"} size={14} />
        </button>
        {list && <SessionList anchor={title} onClose={() => setList(false)} className="bottom-[34px] left-0 max-h-60 w-80 max-w-full" />}
      </div>
      {!collapsed && asked?.text && (
        <div className="ml-auto max-w-[86%] rounded-[10px] bg-surface px-2.5 py-2 text-[12px]" data-testid="agent-line-asked">
          <span className="line-clamp-2 break-words whitespace-pre-wrap select-text">{asked.text}</span>
        </div>
      )}
      {!collapsed && (
        <div className="text-[12px] leading-[17px]">
          {reply && (
            <span className="line-clamp-3 break-words whitespace-pre-wrap select-text" data-testid="agent-line-reply">
              {reply.text}
            </span>
          )}
          <span role="status" aria-live="polite" className="text-faint" data-testid="agent-line-working">
            {word}
          </span>
        </div>
      )}
    </>
  );
}

export function AgentLine() {
  const inPane = useLayout((s) => fitOf(s).tenant === "chat");
  const items = useChat((s) => (s.activeId ? (s.items[s.activeId] ?? NONE) : NONE));
  const status = useChat((s) => (s.activeId ? (s.statuses[s.activeId] ?? "idle") : "idle"));
  const cli = useChat((s) => s.cli);
  const changes = useAgentChanges();
  const [collapsed, setCollapsed] = useState(false);
  const onKeyDown = useChatEscape();
  const busy = status !== "idle";
  // The next turn starts opened.
  useEffect(() => {
    if (!busy) setCollapsed(false);
  }, [busy]);
  const state = agentState({ items, status, requests: 0, cli });
  const word = useWorkingWord(items);

  return (
    <section data-panel="agent" data-testid="agent-line" aria-label="Agent" tabIndex={-1} onKeyDown={inPane ? undefined : onKeyDown} className="flex shrink-0 justify-center border-t border-line bg-app px-4 py-2">
      <div className="relative flex w-full max-w-[760px] min-w-0 flex-col gap-2">
        {inPane ? (
          <div className="flex min-h-[40px] flex-wrap items-center justify-center gap-2 text-[12px] text-faint">
            Chat is open in the side pane
            <button
              type="button"
              className="am-btn"
              data-testid="agent-line-back"
              onClick={() => {
                useLayout.getState().setVisible("chat", false);
                useComposer.getState().focus();
              }}
            >
              Back to one line
            </button>
          </div>
        ) : (
          <>
            <NotReady />
            <WaitingElsewhere />
            {busy && <Working items={items} collapsed={collapsed} setCollapsed={setCollapsed} />}
            <QueuedMessages onEdit={(t) => takeBack(t)} />
            <NewFolderOffer />
            {/* Collapsed, the word stands in front of the box (board A7). */}
            <Box status={busy ? (collapsed ? word : "") : statusWords(state, changes)} working={busy} />
          </>
        )}
      </div>
    </section>
  );
}

/** A queued message taken back into the box, above what is being written. */
function takeBack(text: string): void {
  const composer = useComposer.getState();
  composer.setDraft(composer.draft.trim() ? `${text}\n${composer.draft}` : text);
  composer.focus();
}
