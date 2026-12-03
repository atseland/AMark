import { useEffect, useState } from "react";
import { Icon } from "../../components/Icon";
import { ApprovalCard } from "./ApprovalCard";
import { friendlyError } from "./errors";
import { toolLabel } from "./itemState";
import { Markdown } from "./Markdown";
import { chatImageUrl } from "./store";
import { AnsweredCard, clipResult, ToolRow, type RowContext } from "./ToolRow";
import type { AgentInfo, ApprovalChoice, ChatItem, ImageRef } from "./types";

function StoredImage({ sessionId, image }: { sessionId: string; image: ImageRef }) {
  const [url, setUrl] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const [large, setLarge] = useState(false);
  useEffect(() => {
    let alive = true;
    chatImageUrl(sessionId, image.id).then(
      (u) => alive && setUrl(u),
      () => alive && setMissing(true),
    );
    return () => {
      alive = false;
    };
  }, [sessionId, image.id]);
  if (missing) return <div className="rounded border border-line px-2 py-1 text-[12px] text-faint">Image not available</div>;
  if (!url) return <div className="h-16 w-24 animate-pulse rounded bg-hover" />;
  return (
    <button type="button" onClick={() => setLarge((l) => !l)} title={image.name ?? "Image"} className="block max-w-full">
      <img src={url} alt={image.name ?? "attached image"} data-testid="chat-user-image" className={`max-w-full rounded-lg border border-line ${large ? "" : "max-h-36"}`} />
    </button>
  );
}

export function UserItem({ item, sessionId }: { item: ChatItem; sessionId: string }) {
  return (
    <div className="flex flex-col items-end gap-1" data-testid="chat-user">
      {item.images && item.images.length > 0 && (
        <div className="flex max-w-[88%] flex-wrap justify-end gap-1">
          {item.images.map((i, n) => (
            <StoredImage key={`${i.id}-${n}`} sessionId={sessionId} image={i} />
          ))}
        </div>
      )}
      {item.attachments?.map((a, n) => (
        <details key={n} className="max-w-[88%] rounded-lg border border-line bg-bg text-[12px]" data-testid="chat-user-attachment">
          <summary className="flex cursor-default list-none items-center gap-1.5 px-2 py-1 text-muted select-none">
            <Icon name="selection" size={12} />
            <span className="truncate">{a.label}</span>
          </summary>
          <pre className="max-h-48 overflow-auto border-t border-line px-2 py-1.5 font-mono text-[11.5px] whitespace-pre-wrap break-words select-text">{clipResult(a.text)}</pre>
        </details>
      ))}
      {item.text && <div className="max-w-[88%] rounded-2xl rounded-br-md bg-selected px-3 py-1.5 whitespace-pre-wrap break-words select-text">{item.text}</div>}
    </div>
  );
}

export function TextItem({ item }: { item: ChatItem }) {
  if (!item.text) return item.streaming ? <div className="text-faint">…</div> : null;
  return (
    <div data-testid="chat-assistant">
      <Markdown text={item.text} />
    </div>
  );
}

export function ThinkingItem({ item }: { item: ChatItem }) {
  if (!item.text && !item.streaming) return null;
  return (
    <details className="group text-muted" data-testid="chat-thinking">
      <summary className="flex cursor-default list-none items-center gap-1.5 text-[12px] text-faint select-none">
        <Icon name="chevron" size={11} className="transition-transform group-open:rotate-90" />
        {item.streaming ? "Thinking…" : "Thought"}
      </summary>
      <div className="mt-1 border-l-2 border-line pl-3 text-[12px] whitespace-pre-wrap select-text">{item.text}</div>
    </details>
  );
}

/** A call the agent edit policy refused: one sentence, the reason the agent got behind a toggle. */
function BlockedItem({ item }: { item: ChatItem }) {
  const reason = item.text ?? "";
  const first = /^.*?[.](?=\s|$)(?![a-z])/s.exec(reason.replace(/\.amark\/policy\.toml/g, "the policy file"))?.[0] ?? reason;
  return (
    <div className="rounded-md border border-line bg-bg p-2.5 text-[12.5px]" data-testid="chat-approval" data-status="blocked">
      <div className="font-medium">{toolLabel(item.name).tool}: refused by the file&apos;s agent mode</div>
      <div className="mt-0.5 text-muted select-text">{first}</div>
      <details className="mt-1 text-[11.5px] text-faint">
        <summary className="cursor-default select-none">What the agent was told</summary>
        <div className="mt-1 select-text" data-testid="approval-rule">
          {reason}
        </div>
      </details>
    </div>
  );
}

export function ErrorItem({ item, agent }: { item: ChatItem; agent?: AgentInfo }) {
  const { message, details } = friendlyError(item.text ?? "", agent);
  return (
    <div className="rounded border border-danger/40 bg-danger/10 px-2.5 py-1.5 text-[12.5px] select-text" data-testid="chat-error" role="alert">
      <div className="flex gap-1.5 break-words text-danger">
        <Icon name="alert" size={13} className="mt-0.5 shrink-0" />
        <span className="min-w-0 [overflow-wrap:anywhere]">{message}</span>
      </div>
      {details && (
        <details className="mt-1 text-[11.5px] text-muted">
          <summary className="cursor-default select-none">Details</summary>
          <pre className="mt-1 max-h-48 overflow-auto font-mono text-[11.5px] whitespace-pre-wrap [overflow-wrap:anywhere]" data-testid="chat-error-details">
            {clipResult(details)}
          </pre>
        </details>
      )}
    </div>
  );
}

export function NoticeItem({ item }: { item: ChatItem }) {
  return <div className="text-center text-[11.5px] text-faint">{item.text}</div>;
}

export interface TranscriptContext extends RowContext {
  sessionId: string;
  /** The chat's agent, named in its errors (Claude when not said). */
  agent?: AgentInfo;
  respond: (approvalId: string, c: ApprovalChoice) => void;
}

/**
 * The transcript as rows: a card that waits stands on its own; an answered one is folded into the
 * row of the call it was about; a card the edit policy refused (`blocked`) and one without a row
 * stand where they came. The parity suite's transcript applies the same rule (`folded` in
 * `src-tauri/src/agent/parity/scenarios.rs`): change both together.
 */
export function renderItems(items: ChatItem[], ctx: TranscriptContext) {
  const calls = new Set(items.filter((i) => i.kind === "tool" && i.toolUseId).map((i) => i.toolUseId!));
  const cards = new Map<string, ChatItem[]>();
  for (const i of items) {
    if (i.kind !== "approval" || i.status === "blocked" || !i.toolUseId || !calls.has(i.toolUseId)) continue;
    cards.set(i.toolUseId, [...(cards.get(i.toolUseId) ?? []), i]);
  }
  const rows = { live: ctx.live, revoke: ctx.revoke };
  // The same call (same ref, same input) is about the same element: the page refuses a ref that changed.
  const sameCall = (i: ChatItem) => `${i.name}\n${JSON.stringify(i.input)}`;
  const named = new Map(items.filter((i) => i.kind === "approval" && i.card?.element?.state === "found").map((i) => [sameCall(i), i]));
  return items.map((item) => {
    switch (item.kind) {
      case "user":
        return <UserItem key={`${ctx.sessionId}-${item.id}`} item={item} sessionId={ctx.sessionId} />;
      case "text":
        return <TextItem key={item.id} item={item} />;
      case "thinking":
        return <ThinkingItem key={item.id} item={item} />;
      case "tool":
        return <ToolRow key={item.id} item={item} cards={(item.toolUseId && cards.get(item.toolUseId)) || []} known={item.permission ? named.get(sameCall(item)) : undefined} {...rows} />;
      case "approval":
        if (item.status === "blocked") return <BlockedItem key={item.id} item={item} />;
        if (item.status === "pending") return <ApprovalCard key={`${ctx.sessionId}-${item.id}`} item={item} onRespond={ctx.respond} />;
        return item.toolUseId && calls.has(item.toolUseId) ? null : <AnsweredCard key={item.id} item={item} {...rows} />;
      case "error":
        return <ErrorItem key={item.id} item={item} agent={ctx.agent} />;
      case "notice":
        return <NoticeItem key={item.id} item={item} />;
    }
  });
}
