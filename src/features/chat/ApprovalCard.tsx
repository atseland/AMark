import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { ariaKey, formatKey, mainKey, matches } from "../../app/keymap";
import { Icon } from "../../components/Icon";
import { agentInput, alwaysLasts, expiresWords, cardOf, context, headline, partsText, payload, readsSite, readsWhat, unsure, visible, type Part } from "./approvalText";
import { layoutChangedAt, useCardRect } from "./cardGuard";
import { focusTab } from "./focusTab";
import { countdown } from "./placement";
import { PENDING_CARD, useNow } from "./requests";
import { seenAt } from "./seen";
import type { ApprovalChoice, ChatItem, DiffLine } from "./types";

/**
 * Keys on a card that has only just taken the focus are not answers: they were typed for what had
 * it. The same window holds for clicks and keys after the card appeared, after its rectangle in
 * the window changed, and after the layout around it changed (`cardGuard.ts`).
 */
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
      <div className="max-h-60 overflow-auto rounded bg-bg py-1 font-mono text-[12px] text-fg select-text">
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
        <div className="mt-1 text-[12px] break-words text-muted" data-testid="approval-endings">
          {endings}
        </div>
      )}
      {more > 0 && <div className="text-[12px] text-faint">{more} more changed lines are not shown here; Details has the whole request.</div>}
    </div>
  );
}

function Payload({ label, text, code }: { label: string; text: string; code: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const long = text.length > 300 || text.split("\n").length > 8;
  return (
    <div className="mt-1.5">
      <div className="text-[12px] text-faint">{label}</div>
      <pre
        className={`${expanded ? "max-h-[50vh]" : "max-h-36"} overflow-auto rounded bg-bg p-1.5 text-[12px] whitespace-pre-wrap [overflow-wrap:anywhere] text-fg select-text ${code ? "font-mono" : "font-sans"}`}
        data-testid="approval-payload"
      >
        {visible(text)}
      </pre>
      {long && (
        <button type="button" data-testid="approval-expand" aria-expanded={expanded} onClick={() => setExpanded((e) => !e)} className="mt-0.5 text-[12px] text-accent underline-offset-2 hover:underline">
          {expanded ? "Collapse" : `Show more (${text.length} characters)`}
        </button>
      )}
    </div>
  );
}

export function Details({ item }: { item: ChatItem }) {
  return (
    <details className="text-[12px] text-faint">
      <summary className="cursor-default select-none">Details</summary>
      <pre className="mt-1 max-h-48 overflow-auto rounded bg-[var(--code-bg)] p-1.5 font-mono text-[12px] whitespace-pre-wrap [overflow-wrap:anywhere] text-muted select-text" data-testid="approval-input">
        {visible(pretty(agentInput(item)))}
      </pre>
    </details>
  );
}

const focusComposer = () => window.dispatchEvent(new CustomEvent("amark:focus-chat"));

/** After the last answer: the message box, or the document where there is none (focus mode). */
function focusOnward(): void {
  if (document.querySelector(COMPOSER)) focusComposer();
  else document.querySelector<HTMLElement>('[data-panel="editor"] [contenteditable="true"]')?.focus();
}

/** A card that held the keyboard and was drawn again in another place takes it along. */
let carried: { id: string; at: number } | null = null;
const CARRY_MS = 1000;

function Key({ id }: { id: string }) {
  const key = mainKey(id);
  return (
    <kbd aria-hidden="true" className="am-kbd">
      {key === "Escape" ? "Esc" : formatKey(key)}
    </kbd>
  );
}

/** How long is left of a request that ends soon, as numbers and a meter. The end time is also said in words. */
function useTimeLeft(item: ChatItem): { text: string; share: number } | null {
  const now = useNow(item.expiresAt);
  const left = countdown(item.expiresAt, now);
  if (!left) return null;
  const whole = item.expiresAt! - seenAt(item.approvalId ?? "");
  return { text: left.text, share: whole > 0 ? Math.min(1, left.left / whole) : 0 };
}

export interface ApprovalCardProps {
  item: ChatItem;
  onRespond: (approvalId: string, c: ApprovalChoice) => void;
  /** The chat that asks, when it is not the shown one. "Always" is granted to that chat, and says so by name. */
  from?: string;
  /** When the cards around this one last changed places: a click aimed at what stood here is not an answer. */
  movedAt?: number;
}

/** A card that waits for an answer. */
export function ApprovalCard({ item, onRespond, from, movedAt = 0 }: ApprovalCardProps) {
  const card = cardOf(item);
  const elevated = Boolean(card.warning);
  const titleId = useId();
  const warningId = useId();
  const box = useRef<HTMLDivElement>(null);
  const focusedAt = useRef(0);
  const shownAt = useRef(0);
  const rect = useCardRect(box);
  const [sent, setSent] = useState(false);
  /** The keys, or a click, came too soon to count. */
  const [holding, setHolding] = useState(false);
  const holdTimer = useRef<number | undefined>(undefined);
  const parts = headline(item);
  const text = payload(item);
  const reads = readsWhat(card);
  const site = readsSite(card);
  const link = card.element?.link;
  const left = useTimeLeft(item);
  // The one answer AMark would recommend is filled. Not for a call of higher risk, and not when
  // AMark cannot say which element the call would meet.
  const plainAllow = elevated || unsure(item);

  const hold = () => {
    setHolding(true);
    window.clearTimeout(holdTimer.current);
    holdTimer.current = window.setTimeout(() => setHolding(false), KEY_GUARD_MS);
  };
  useEffect(() => () => window.clearTimeout(holdTimer.current), []);
  // The line that says "in a moment" changes the card's height by the card's own doing: not a move.
  const settle = rect.settle;
  useLayoutEffect(() => settle(), [holding, settle]);
  /** Since when the card has stood where it stands, as it is, with the layout as it is. */
  const stoodSince = () => Math.max(shownAt.current, movedAt, rect.movedAt(), layoutChangedAt());

  useLayoutEffect(() => {
    shownAt.current = Date.now();
    const el = box.current;
    const id = item.approvalId ?? "";
    if (carried?.id === id && Date.now() - carried.at < CARRY_MS) {
      carried = null;
      el?.focus({ preventScroll: true });
    }
    return () => {
      if (el?.contains(document.activeElement)) carried = { id, at: Date.now() };
    };
  }, [item.approvalId]);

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
      const next = [...document.querySelectorAll<HTMLElement>(PENDING_CARD)].find((c) => c !== el);
      if (next) next.focus();
      else focusOnward();
    }
    onRespond(item.approvalId, choice);
  };

  const click = (choice: ApprovalChoice) => (e: MouseEvent) => {
    // Every way of pressing waits for the card to stand still. `detail` counts mouse clicks; a button
    // pressed from the keyboard has none, and then also waits as long after the focus came in as a key does.
    const since = e.detail > 0 ? stoodSince() : Math.max(focusedAt.current, stoodSince());
    if (Date.now() - since < KEY_GUARD_MS) return hold();
    answer(choice);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing) return;
    const choice: ApprovalChoice | null = matches(e, "approval_always") ? "session" : matches(e, "approval_allow") ? "once" : matches(e, "approval_deny") ? "deny" : null;
    if (choice) {
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      if (Date.now() - Math.max(focusedAt.current, stoodSince()) < KEY_GUARD_MS) return hold();
      if (choice !== "session" || card.always) answer(choice);
    } else if (e.target === box.current && e.key.length === 1 && e.key !== " " && !e.metaKey && !e.ctrlKey) {
      // Someone is typing a message: the keystroke goes there.
      focusComposer();
    }
  };

  const outline = "am-btn am-request-btn";
  const filled = "am-btn am-btn-primary am-request-btn";

  return (
    <div
      ref={box}
      role="alertdialog"
      aria-labelledby={titleId}
      aria-describedby={card.warning ? warningId : undefined}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onFocus={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        focusedAt.current = Date.now();
        hold();
      }}
      data-testid="chat-approval"
      data-status="pending"
      data-approval={item.approvalId}
      data-risk={elevated ? "elevated" : "normal"}
      className="am-request shrink-0 text-[12px]"
    >
      <div className="flex items-center gap-1.5 font-semibold">
        <Icon name="hourglass" size={14} className="shrink-0" />
        <span className="min-w-0 flex-1">Waiting for you{elevated ? " · higher risk" : ""}</span>
        {left && (
          <span aria-hidden="true" className="shrink-0 tabular-nums" data-testid="approval-countdown">
            {left.text}
          </span>
        )}
      </div>
      {left && (
        <div aria-hidden="true" className="am-meter" data-testid="approval-meter">
          <i style={{ width: `${Math.round(left.share * 100)}%` }} />
        </div>
      )}
      {from !== undefined && (
        <div className="break-words" data-testid="approval-from">
          From the chat “{from}”
        </div>
      )}
      <div id={titleId} className="text-[13px] leading-snug break-words" data-testid="approval-headline" aria-label={partsText(parts)}>
        <Sentence parts={parts} />
      </div>
      {card.warning && (
        <p id={warningId} className="font-medium break-words" data-testid="approval-warning">
          {card.warning}
        </p>
      )}
      {card.risks && card.risks.length > 0 && (
        <ul className="list-disc space-y-0.5 pl-4 break-words" data-testid="approval-risks">
          {card.risks.map((r) => (
            <li key={r}>{visible(r)}</li>
          ))}
        </ul>
      )}
      {card.url && (
        <div className="rounded bg-bg p-1.5 font-mono break-all text-fg select-text" data-testid="approval-url">
          {card.url}
        </div>
      )}
      {link && (link.leaves || link.long) && (
        <div className="rounded bg-bg p-1.5 font-mono break-all text-fg select-text" data-testid="approval-link">
          {visible(link.url)}
        </div>
      )}
      {reads && (
        <div className="break-words select-text" data-testid="approval-site">
          <Sentence parts={reads} />
        </div>
      )}
      {site && (
        <div className="break-words select-text" data-testid="approval-grant">
          “Allow” also lets the agent read pages of <strong className="font-semibold [overflow-wrap:anywhere]">{site}</strong>, with your sign-in there, until it finishes this turn.
        </div>
      )}
      {context(item).map((line) => (
        <div key={line} className="break-words select-text" data-testid="approval-why">
          {line}
        </div>
      ))}
      {card.file?.diff && <Diff lines={card.file.diff} more={card.file.more} endings={card.file.endings} />}
      {text && <Payload {...text} />}
      <Details item={item} />
      <div className="flex flex-wrap items-start gap-1.5">
        <button type="button" data-testid="approve-once" aria-keyshortcuts={ariaKey(mainKey("approval_allow"))} disabled={sent} onClick={click("once")} className={plainAllow ? outline : filled}>
          Allow
          <Key id="approval_allow" />
        </button>
        {card.turnScope && (
          <button type="button" data-testid="approve-turn" disabled={sent} onClick={click("turn")} className={outline}>
            Allow {card.turnScope} until the agent finishes
          </button>
        )}
        {card.always && (
          <button type="button" data-testid="approve-session" aria-keyshortcuts={ariaKey(mainKey("approval_always"))} disabled={sent} title={`Lasts ${alwaysLasts(from !== undefined)}.`} onClick={click("session")} className={`${outline} min-w-0 flex-[1_1_14rem] !justify-between`}>
            <span className="min-w-0">
              {from === undefined ? "Always in this chat" : `Always in the chat “${from}”`}: {card.always}
              <span className="block" data-testid="approve-session-lasts">
                {alwaysLasts(from !== undefined)}
              </span>
            </span>
            <Key id="approval_always" />
          </button>
        )}
        <button type="button" data-testid="approve-deny" aria-keyshortcuts={ariaKey(mainKey("approval_deny"))} disabled={sent} onClick={click("deny")} className={outline}>
          Deny
          <Key id="approval_deny" />
        </button>
      </div>
      {card.allowTurn && !site && <div data-testid="approval-turn">“Allow” lets the agent read this site until it finishes this turn.</div>}
      {/* With the countdown on screen the sentence is for who does not see it. */}
      {item.expiresAt !== undefined && (
        <div className={left ? "sr-only" : ""} data-testid="approval-expires">
          If nobody answers by {expiresWords(item.expiresAt)}, this request ends and the agent is told.
        </div>
      )}
      {/* There from the start, so that what appears in it is read out. */}
      <div role="status" className="empty:sr-only" data-testid="approval-guard">
        {holding ? "Keys work in a moment." : ""}
      </div>
    </div>
  );
}
