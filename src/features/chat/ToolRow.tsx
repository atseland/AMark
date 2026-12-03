import { useState } from "react";
import { Icon } from "../../components/Icon";
import { Details, pretty, Sentence } from "./ApprovalCard";
import { earlier, headline, outcome, visible, type Outcome } from "./approvalText";
import { editSummary, rowState, rowWords, STATE_WORD, type RowState } from "./toolText";
import type { ChatItem } from "./types";

const RESULT_LIMIT = 4000;

export function clipResult(s: string): string {
  return s.length > RESULT_LIMIT ? `${s.slice(0, RESULT_LIMIT)}\n… (${s.length - RESULT_LIMIT} more characters)` : s;
}

/** What the rows of one transcript need besides their items. */
export interface RowContext {
  /** Ids of the chat's current permissions. */
  live: ReadonlySet<string>;
  revoke: (permissionId: string) => void;
}

function StateMark({ state }: { state: RowState }) {
  if (state === "running") return <span className="inline-block h-2.5 w-2.5 shrink-0 animate-spin rounded-full border border-faint border-t-accent" aria-hidden="true" />;
  const icon = state === "done" ? "check" : state === "waiting" ? "hourglass" : state === "failed" ? "alert" : "close";
  const tone = state === "failed" ? "text-danger" : state === "waiting" ? "text-warning" : "text-faint";
  return <Icon name={icon} size={12} className={`shrink-0 ${tone}`} />;
}

export function OutcomeLine({ value, revoke }: { value: Outcome; revoke: RowContext["revoke"] }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-1.5 px-2 pb-1.5 pl-[26px] text-[12px] text-muted" data-testid="approval-outcome" data-tone={value.tone}>
      <span className="min-w-0 break-words">{value.text}</span>
      {value.withdraw && (
        <button type="button" data-testid="approval-withdraw" onClick={() => revoke(value.withdraw!)} className="min-h-6 rounded px-1 text-accent underline underline-offset-2 hover:bg-hover">
          Withdraw
        </button>
      )}
    </div>
  );
}

function ShowEdit({ item }: { item: ChatItem }) {
  const edit = editSummary(item);
  if (!edit) return null;
  return (
    <div className="flex flex-wrap items-baseline gap-x-1.5 px-2 pb-1.5 pl-[26px] text-[12px] text-muted" data-testid="chat-edit">
      <span className="min-w-0 flex-1 basis-40 truncate">{edit.line}</span>
      <button
        type="button"
        data-testid="chat-show-edit"
        onClick={() => void import("./showEdit").then((m) => m.showInDocument(edit))}
        className="min-h-6 shrink-0 rounded px-1 text-accent underline underline-offset-2 hover:bg-hover"
      >
        Show in document
      </button>
    </div>
  );
}

/**
 * One tool call, with the answered cards about it folded in. `known`: an earlier card about the very
 * same call, which names its element when this one ran without a card.
 */
export function ToolRow({ item, cards, known, live, revoke }: { item: ChatItem; cards: ChatItem[]; known?: ChatItem } & RowContext) {
  const [open, setOpen] = useState(false);
  const state = rowState(item, cards);
  const words = rowWords(item, cards[0] ?? known);
  const verb = state === "done" ? words.done : words.base;
  const answered = cards.filter((c) => c.status !== "pending");
  // "Denied by you" is already the row's own status word.
  const outcomes = answered
    .filter((c) => !(state === "denied" && c.status === "denied"))
    .map((c) => ({ id: c.id, value: outcome(c, live) }))
    .filter((o): o is { id: number; value: Outcome } => o.value !== null);
  const before = earlier(item, live);
  // A yes is one word on the row's own line; the sentence (with Withdraw) is in the opened row. What
  // did not run keeps its reason in sight.
  const all = [...outcomes, ...(before ? [{ id: -1, value: before }] : [])];
  const allowed = state === "waiting" ? [] : all.filter((o) => o.value.tone === "allowed");
  const other = all.filter((o) => !allowed.includes(o));
  const failed = state === "failed";
  return (
    <div className={`max-w-full rounded-md border ${open ? "" : "w-fit"} ${failed ? "border-danger" : "border-line"} bg-bg text-[12px]`} data-testid="chat-tool" data-status={item.status} data-state={state}>
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="flex min-h-7 w-full items-center gap-1.5 px-2 py-1 text-left">
        <StateMark state={state} />
        <span className="flex min-w-0 flex-1 items-baseline gap-1" title={words.title}>
          <span className="max-w-full shrink-0 truncate font-medium">{verb}</span>
          <span className={`truncate text-muted ${words.code ? "font-mono text-[12px]" : ""}`}>{words.target}</span>
        </span>
        {allowed.length > 0 && (
          <span className="shrink-0 text-[12px] text-faint" data-testid="row-allowed" title={allowed.map((o) => o.value.text).join("\n")}>
            {before ? "Allowed earlier" : "Allowed"}
          </span>
        )}
        {state === "done" ? <span className="sr-only">{STATE_WORD.done}</span> : <span className={`shrink-0 text-[12px] ${failed ? "text-danger" : state === "waiting" ? "text-warning" : "text-faint"}`}>{STATE_WORD[state]}</span>}
        <Icon name="chevron" size={11} className={`shrink-0 text-faint transition-transform ${open ? "rotate-90" : ""}`} />
      </button>
      {(open ? all : other).map((o) => (
        <OutcomeLine key={o.id} value={o.value} revoke={revoke} />
      ))}
      <ShowEdit item={item} />
      {open && (
        <div className="space-y-2 border-t border-line px-2 py-2 select-text">
          {answered.map((c) => (
            <div key={c.id} className="break-words text-muted">
              You were asked: <Sentence parts={headline(c)} />
            </div>
          ))}
          <div className="text-[12px] text-faint">Tool: {item.name}</div>
          {item.input !== undefined && item.input !== null && (
            <div>
              <div className="mb-0.5 text-faint">Input</div>
              <pre className="max-h-48 overflow-auto rounded bg-[var(--code-bg)] p-1.5 font-mono text-[12px] whitespace-pre-wrap [overflow-wrap:anywhere]">{visible(clipResult(pretty(item.input)))}</pre>
            </div>
          )}
          {item.result !== undefined && (
            <div>
              <div className={`mb-0.5 ${failed ? "text-danger" : "text-faint"}`}>{failed ? "Error" : "Result"}</div>
              <pre className="max-h-64 overflow-auto rounded bg-[var(--code-bg)] p-1.5 font-mono text-[12px] whitespace-pre-wrap [overflow-wrap:anywhere]">{clipResult(item.result) || "(empty)"}</pre>
            </div>
          )}
          {item.status === "interrupted" && <div className="text-faint">Stopped before it finished.</div>}
        </div>
      )}
    </div>
  );
}

/** An answered card whose call has no row of its own. */
export function AnsweredCard({ item, live, revoke }: { item: ChatItem } & RowContext) {
  const value = outcome(item, live);
  return (
    <div className="rounded border border-line bg-bg text-[12px]" data-testid="chat-approval" data-status={item.status}>
      <div className="px-2 py-1.5 break-words">
        <Sentence parts={headline(item)} />
        <Details item={item} />
      </div>
      {value && <OutcomeLine value={value} revoke={revoke} />}
    </div>
  );
}
