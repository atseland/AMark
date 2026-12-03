/** The thread of a card ("Ask about A3"): what was asked about it, the agent's answers, and the field. */
import { useEffect, useId, useState } from "react";
import { Markdown } from "../chat/Markdown";
import { useChat } from "../chat/store";
import { ask, loadThread, receivingChat, threadOf, type Turn } from "../review/ask";
import type { Attachment } from "../chat/types";

export function useThread(key: string): Turn[] {
  const sessions = useChat((s) => s.sessions);
  const items = useChat((s) => s.items);
  const statuses = useChat((s) => s.statuses);
  const queues = useChat((s) => s.queues);
  useEffect(() => {
    void loadThread(key);
  }, [key]);
  return threadOf(key, { sessions, items, statuses, queues });
}

export function Thread({ turns }: { turns: Turn[] }) {
  if (!turns.length) return null;
  return (
    <div className="flex max-h-56 flex-col gap-1.5 overflow-y-auto" data-testid="card-thread" role="log" aria-label="Questions about this">
      {turns.map((t, i) => (
        <div key={i} className="flex flex-col gap-1">
          <div className="rounded-md bg-surface px-2 py-1.5 break-words whitespace-pre-wrap select-text" data-testid="thread-question">
            <b>You</b> {t.question}
          </div>
          {t.answer && (
            <div className="break-words select-text" data-testid="thread-answer">
              <b>Agent</b>
              <div className="am-thread-answer">
                <Markdown text={t.answer} />
              </div>
            </div>
          )}
          {t.state === "working" && (
            <div role="status" className="text-faint">
              The agent is working…
            </div>
          )}
          {t.state === "queued" && <div className="text-faint">Queued: sent when the agent is free.</div>}
          {t.state === "failed" && !t.answer && <div className="text-faint">No answer. See the chat.</div>}
        </div>
      ))}
    </div>
  );
}

/** A one-line field with Send. Return sends; the text comes back if nothing was sent. */
export function AskField({ label, about }: { label: string; about: () => Attachment }) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const toId = useId();
  const cli = useChat((s) => s.cli);
  const blocked = cli !== null && (!cli.found || !cli.loggedIn);
  // The question and what is attached to it go to the chat on screen, whichever agent that is.
  const to = receivingChat({ activeId: useChat((s) => s.activeId), sessions: useChat((s) => s.sessions) });
  const send = () => {
    const text = value.trim();
    if (!text || busy || blocked) return;
    setBusy(true);
    setValue("");
    void ask(text, about()).then((ok) => {
      setBusy(false);
      if (!ok) setValue(text);
    });
  };
  return (
    <form
      className="am-field flex flex-wrap items-center gap-x-1.5 rounded-lg border border-control bg-bg py-1 pr-1 pl-2"
      onSubmit={(e) => {
        e.preventDefault();
        send();
      }}
      onClick={(e) => e.stopPropagation()}
    >
      <input
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          // Escape is the field's: it gives the keyboard back to the card.
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            e.currentTarget.closest<HTMLElement>("[data-item]")?.querySelector<HTMLElement>("button.am-tag")?.focus();
          }
          if (e.key === "Enter" && e.nativeEvent.isComposing) e.preventDefault();
        }}
        data-testid="ask-input"
        aria-label={`${label}: question for the agent`}
        aria-describedby={toId}
        placeholder={label}
        className="min-w-0 flex-1 bg-transparent outline-none"
      />
      <button type="submit" className="am-btn !h-7" data-testid="ask-send" disabled={!value.trim() || busy || blocked} title={blocked ? "The agent is not ready: see the chat" : undefined}>
        Send
      </button>
      <div id={toId} className="basis-full pb-0.5 text-[12px] break-words text-faint" data-testid="ask-to">
        {to}
      </div>
    </form>
  );
}
