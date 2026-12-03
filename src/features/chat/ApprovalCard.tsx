import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { formatKey, mainKey, matches } from "../../app/keymap";
import { Icon } from "../../components/Icon";
import { ALWAYS_LASTS, agentInput, expiresWords, cardOf, context, headline, partsText, payload, readsSite, readsWhat, unsure, visible, type Part } from "./approvalText";
import { focusTab } from "./focusTab";
import type { ApprovalChoice, ChatItem, DiffLine } from "./types";

/** Keys on a card that has only just taken the focus are not answers: they were typed for what had it. */
export const KEY_GUARD_MS = 500;

const COMPOSER = '[data-testid="chat-input"]';

export function pretty(v: unknown): string {
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

export function Sentence({ parts }: { parts: Part[] }) {
  return (
    <>
      {parts.map((p, i) => {
        if (typeof p === "string") return <span key={i}>{p}</span>;
        if ("tab" in p) {
          return (
            <button key={i} type="button" data-testid="approval-tab" title={`Show tab ${p.tab}`} onClick={() => void focusTab(p.tab)} className="rounded text-accent underline underline-offset-2 hover:bg-hover">
              tab {p.tab}
            </button>
          );
        }
        return (
          <strong key={i} title={p.title} className="font-semibold text-heading [overflow-wrap:anywhere]">
            {p.strong}
          </strong>
        );
      })}
    </>
  );
}

const DIFF_CLASS: Record<string, string> = { "+": "bg-[var(--rv-agent-bg)]", "-": "bg-[var(--rv-del-bg)]", "~": "text-faint" };
/** The mark in the gutter. A minus sign, not a hyphen, and a column of its own: a Markdown bullet
 * ("- item") must not read as "- - item". */
const DIFF_MARK: Record<string, string> = { "+": "+", "-": "\u2212" };

function Diff({ lines, more, endings }: { lines: DiffLine[]; more: number; endings?: string }) {
  return (
    <div className="mt-1.5" data-testid="approval-diff">
      <div className="max-h-60 overflow-auto rounded bg-[var(--code-bg)] py-1 font-mono text-[11.5px] select-text">
        {lines.length === 0 && <div className="px-1.5 font-sans text-faint">{endings ? "No line reads differently." : "No lines change."}</div>}
        {lines.map((l, i) =>
          l.op === "~" ? (
            <div key={i} className="flex text-faint">
              <span aria-hidden="true" className="w-5 shrink-0 border-r border-line text-center select-none" data-testid="approval-diff-mark" />
              <span className="px-1.5">⋯</span>
            </div>
          ) : (
            <div key={i} className={`flex ${DIFF_CLASS[l.op] ?? ""}`} data-op={l.op}>
              <span aria-hidden="true" className="w-5 shrink-0 border-r border-line text-center font-semibold text-muted select-none" data-testid="approval-diff-mark">
                {DIFF_MARK[l.op] ?? ""}
              </span>
              <span className={`min-w-0 flex-1 px-1.5 whitespace-pre-wrap [overflow-wrap:anywhere] ${l.op === "-" ? "line-through decoration-[var(--rv-del)]" : ""}`} data-testid="approval-diff-text">
                <span className="sr-only">{l.op === "+" ? "added: " : l.op === "-" ? "removed: " : ""}</span>
                {visible(l.text) || " "}
              </span>
            </div>
          ),
        )}
      </div>
      {endings && (
        <div className="mt-1 text-[11.5px] break-words text-muted" data-testid="approval-endings">
          {endings}
        </div>
      )}
      {more > 0 && <div className="text-[11.5px] text-faint">{more} more changed lines are not shown here; Details has the whole request.</div>}
    </div>
  );
}

function Payload({ label, text, code }: { label: string; text: string; code: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const long = text.length > 300 || text.split("\n").length > 8;
  return (
    <div className="mt-1.5">
      <div className="text-[11px] text-faint">{label}</div>
      <pre
        className={`${expanded ? "max-h-[50vh]" : "max-h-36"} overflow-auto rounded bg-[var(--code-bg)] p-1.5 text-[11.5px] whitespace-pre-wrap [overflow-wrap:anywhere] select-text ${code ? "font-mono" : "font-sans"}`}
        data-testid="approval-payload"
      >
        {visible(text)}
      </pre>
      {long && (
        <button type="button" data-testid="approval-expand" aria-expanded={expanded} onClick={() => setExpanded((e) => !e)} className="mt-0.5 text-[11.5px] text-accent hover:underline">
          {expanded ? "Collapse" : `Show more (${text.length} characters)`}
        </button>
      )}
    </div>
  );
}

export function Details({ item }: { item: ChatItem }) {
  return (
    <details className="mt-1.5 text-[11.5px] text-faint">
      <summary className="cursor-default select-none">Details</summary>
      <pre className="mt-1 max-h-48 overflow-auto rounded bg-[var(--code-bg)] p-1.5 font-mono text-[11.5px] whitespace-pre-wrap [overflow-wrap:anywhere] text-muted select-text" data-testid="approval-input">
        {visible(pretty(agentInput(item)))}
      </pre>
    </details>
  );
}

const focusComposer = () => window.dispatchEvent(new CustomEvent("amark:focus-chat"));

/** A card that waits for an answer. */
export function ApprovalCard({ item, onRespond }: { item: ChatItem; onRespond: (approvalId: string, c: ApprovalChoice) => void }) {
  const card = cardOf(item);
  const elevated = Boolean(card.warning);
  const titleId = useId();
  const warningId = useId();
  const box = useRef<HTMLDivElement>(null);
  const focusedAt = useRef(0);
  const [sent, setSent] = useState(false);
  const parts = headline(item);
  const text = payload(item);
  const reads = readsWhat(card);
  const site = readsSite(card);
  const link = card.element?.link;
  // The one answer AMark would recommend is filled. Not for a call of higher risk, and not when
  // AMark cannot say which element the call would meet.
  const plainAllow = elevated || unsure(item);

  // Take the focus only from an empty message box: never from the editor or from half a sentence.
  useEffect(() => {
    const active = document.activeElement;
    if (active instanceof HTMLTextAreaElement && active.matches(COMPOSER) && active.value === "") box.current?.focus();
  }, []);

  const answer = (choice: ApprovalChoice) => {
    if (sent || !item.approvalId) return;
    setSent(true);
    const el = box.current;
    if (el?.contains(document.activeElement)) {
      const next = [...document.querySelectorAll<HTMLElement>('[data-testid="chat-approval"][data-status="pending"]')].find((c) => c !== el);
      if (next) next.focus();
      else focusComposer();
    }
    onRespond(item.approvalId, choice);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing) return;
    const choice: ApprovalChoice | null = matches(e, "approval_always") ? "session" : matches(e, "approval_allow") ? "once" : matches(e, "approval_deny") ? "deny" : null;
    if (choice) {
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat || Date.now() - focusedAt.current < KEY_GUARD_MS) return;
      if (choice !== "session" || card.always) answer(choice);
    } else if (e.target === box.current && e.key.length === 1 && e.key !== " " && !e.metaKey && !e.ctrlKey) {
      // Someone is typing a message: the keystroke goes there.
      focusComposer();
    }
  };

  const button = "rounded px-2.5 py-1 text-[12px] disabled:opacity-50";
  const outline = `${button} border border-control bg-bg hover:bg-hover`;

  return (
    <div
      ref={box}
      role="alertdialog"
      aria-labelledby={titleId}
      aria-describedby={card.warning ? warningId : undefined}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onFocus={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) focusedAt.current = Date.now();
      }}
      data-testid="chat-approval"
      data-status="pending"
      data-risk={elevated ? "elevated" : "normal"}
      className={`group/card rounded-md border p-2.5 text-[12.5px] ${elevated ? "border-warning bg-warning/10" : "border-accent/60 bg-selected/40"}`}
    >
      <div className="mb-1 flex items-center gap-1 text-[11px] font-semibold text-warning">
        <Icon name="alert" size={12} />
        Waiting for you{elevated ? " · higher risk" : ""}
      </div>
      <div id={titleId} className="text-[13px] leading-snug break-words" data-testid="approval-headline" aria-label={partsText(parts)}>
        <Sentence parts={parts} />
      </div>
      {card.warning && (
        <p id={warningId} className="mt-1.5 break-words text-warning" data-testid="approval-warning">
          {card.warning}
        </p>
      )}
      {card.risks && card.risks.length > 0 && (
        <ul className="mt-1 list-disc space-y-0.5 pl-4 break-words text-warning" data-testid="approval-risks">
          {card.risks.map((r) => (
            <li key={r}>{visible(r)}</li>
          ))}
        </ul>
      )}
      {card.url && (
        <div className="mt-1.5 rounded bg-[var(--code-bg)] p-1.5 font-mono text-[11.5px] break-all select-text" data-testid="approval-url">
          {card.url}
        </div>
      )}
      {link && (link.leaves || link.long) && (
        <div className="mt-1.5 rounded bg-[var(--code-bg)] p-1.5 font-mono text-[11.5px] break-all select-text" data-testid="approval-link">
          {visible(link.url)}
        </div>
      )}
      {reads && (
        <div className="mt-1 break-words select-text" data-testid="approval-site">
          <Sentence parts={reads} />
        </div>
      )}
      {site && (
        <div className="mt-1.5 break-words select-text" data-testid="approval-grant">
          “Allow” also lets the agent read pages of <strong className="font-semibold text-heading [overflow-wrap:anywhere]">{site}</strong>, with your sign-in there, until it finishes this turn.
        </div>
      )}
      {context(item).map((line) => (
        <div key={line} className="mt-1 text-[11.5px] break-words text-muted select-text" data-testid="approval-why">
          {line}
        </div>
      ))}
      {card.file?.diff && <Diff lines={card.file.diff} more={card.file.more} endings={card.file.endings} />}
      {text && <Payload {...text} />}
      <Details item={item} />
      <div className="mt-2 flex flex-wrap gap-1.5">
        <button type="button" data-testid="approve-once" disabled={sent} onClick={() => answer("once")} className={plainAllow ? outline : `${button} bg-primary font-medium text-primary-fg hover:opacity-90`}>
          Allow
        </button>
        {card.turnScope && (
          <button type="button" data-testid="approve-turn" disabled={sent} onClick={() => answer("turn")} className={`${outline} max-w-full text-left break-words`}>
            Allow {card.turnScope} until the agent finishes
          </button>
        )}
        {card.always && (
          <button type="button" data-testid="approve-session" disabled={sent} title={`Lasts ${ALWAYS_LASTS}.`} onClick={() => answer("session")} className={`${outline} max-w-full text-left break-words`}>
            Always in this chat: {card.always}
            <span className="block text-[11px] text-faint" data-testid="approve-session-lasts">
              {ALWAYS_LASTS}
            </span>
          </button>
        )}
        <button type="button" data-testid="approve-deny" disabled={sent} onClick={() => answer("deny")} className={`${outline} text-danger`}>
          Deny
        </button>
      </div>
      {card.allowTurn && !site && (
        <div className="mt-1 text-[11.5px] text-muted" data-testid="approval-turn">
          “Allow” lets the agent read this site until it finishes this turn.
        </div>
      )}
      {item.expiresAt !== undefined && (
        <div className="mt-1 text-[11px] text-faint" data-testid="approval-expires">
          If nobody answers by {expiresWords(item.expiresAt)}, this request ends and the agent is told.
        </div>
      )}
      <div className="mt-1 hidden text-[11px] text-faint group-focus-within/card:block" aria-hidden="true">
        {formatKey(mainKey("approval_allow"))} Allow
        {card.always ? ` · ${formatKey(mainKey("approval_always"))} Always` : ""} · Esc Deny
      </div>
    </div>
  );
}
