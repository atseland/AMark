import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type { Doc } from "../../stores/documents";
import { matches } from "../../app/keymap";
import { useFolder } from "../../stores/folder";
import { AskField, Thread, useThread } from "../margin/AskThread";
import { commentAttachment, commentThreadKey } from "../review/ask";
import { lineOf } from "../review/blocks";
import { commentItemId } from "../review/items";
import { selectItem, tagFor } from "../review/session";
import { relativeTo } from "../review/toReview";
import { hasMarker } from "./markerGrammar";
import { parseComments, type Comment } from "./markers";
import { cancelComposer, focusComment, postAndAsk, postComment, postReply, resolveWithUndo } from "./actions";
import { getCommentBackend, isAgentAuthor, reviewerName, useComments } from "./store";
import { fitOf, useLayout } from "../../stores/layout";

function timeAgo(iso?: string): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 14) return `${Math.floor(s / 86400)} d ago`;
  return new Date(t).toLocaleDateString();
}

/** `lane`: cards in the review margin; `popover`: a card opens on the clicked anchor or chip. */
export type CommentMode = "lane" | "popover" | "none";

/**
 * Pure layout decision: the margin's lane for a document that has threads and shows cards, in both
 * views; where the margin is a strip a card opens as a popover on the clicked anchor.
 */
export function commentMode(o: { showCards: boolean; hasComments: boolean; composing: boolean; lane: boolean }): CommentMode {
  if (o.showCards && (o.hasComments || o.composing) && o.lane) return "lane";
  if (o.composing) return "popover";
  if (o.showCards && o.hasComments) return "popover";
  return "none";
}

/** How the comment cards of a document are shown. */
export function useCommentMode(doc: Doc): CommentMode {
  const showCards = useComments((s) => s.showCards);
  const composing = useComments((s) => s.composer?.docId === doc.id);
  const lane = useLayout((s) => fitOf(s).lane);
  const hasComments = useMemo(() => hasMarker(doc.text) && parseComments(doc.text).length > 0, [doc.text]);
  return commentMode({ showCards, hasComments, composing, lane });
}

function ReplyBox({ docId, id }: { docId: string; id: string }) {
  const [value, setValue] = useState("");
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => ref.current?.focus(), []);
  const send = () => {
    try {
      postReply(docId, id, value);
    } catch (e) {
      console.error(e);
    }
  };
  return (
    <div onClick={(e) => e.stopPropagation()}>
      <textarea
        ref={ref}
        value={value}
        rows={2}
        placeholder="Reply…"
        aria-label="Reply to the comment"
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (matches(e, "comment_post")) {
            e.preventDefault();
            send();
          } else if (e.key === "Escape") useComments.getState().setReplying(docId, null);
        }}
        className="w-full resize-none rounded-md border border-control bg-bg px-2 py-1 outline-none focus:border-accent"
      />
      <div className="mt-1 flex justify-end gap-1">
        <button type="button" className="am-btn am-btn-quiet !h-7" onClick={() => useComments.getState().setReplying(docId, null)}>
          Cancel
        </button>
        <button type="button" disabled={!value.trim()} className="am-btn am-btn-primary !h-7" onClick={send}>
          Reply <kbd className="am-kbd">⌘↵</kbd>
        </button>
      </div>
    </div>
  );
}

/** One message of a thread: who, and what. The time is in the tooltip. */
function Message({ author, time, body }: { author: string | undefined; time: string | undefined; body: string }) {
  const name = author ?? "Anonymous";
  const agent = isAgentAuthor(author);
  return (
    <div className="break-words whitespace-pre-wrap" title={time ? `${name}, ${timeAgo(time)}` : name}>
      <b>{name === reviewerName() ? "You" : name}</b>
      {agent && (
        <span className="am-tag am-tag-agent mx-1" data-testid="comment-agent">
          agent
        </span>
      )}{" "}
      {body}
    </div>
  );
}

/** The question asked about a comment when it was written ("Also ask the agent"), and more of them. */
function Asked({ doc, c, tag, selected }: { doc: Doc; c: Comment; tag: string; selected: boolean }) {
  const folder = useFolder((s) => s.folder);
  const key = commentThreadKey(doc.path ?? "", c);
  const turns = useThread(key);
  if (!turns.length) return null;
  return (
    <>
      <Thread turns={turns} />
      {selected && doc.path && (
        <AskField label={`Ask about ${tag}`} about={() => commentAttachment({ tag, path: doc.path!, shown: relativeTo(folder, doc.path!), quote: doc.text.slice(c.anchorFrom, c.anchorTo), line: lineOf(doc.text, c.anchorFrom), comment: c })} />
      )}
    </>
  );
}

export function CommentCard({ doc, c, focused, replying, onClose, tag, tagButton, line, compact, brief }: { doc: Doc; c: Comment; focused: boolean; replying: boolean; onClose?: () => void; tag?: string; tagButton?: ReactNode; line?: ReactNode; compact?: boolean; brief?: boolean }) {
  const go = () => {
    selectItem(doc.id, commentItemId(c.id));
    focusComment(doc.id, c.id, true);
  };
  const name = tag ?? tagFor(doc.id, commentItemId(c.id)) ?? `C${c.index + 1}`;
  const replies = c.replies.length;
  return (
    <div
      onClick={onClose ? undefined : go}
      // The card itself is the keyboard's way to the commented text; its buttons come after it.
      tabIndex={0}
      role="group"
      aria-label={`Comment by ${c.author ?? "Anonymous"}${replies ? `, ${replies} ${replies === 1 ? "reply" : "replies"}` : ""}: ${c.body}`}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
        e.preventDefault();
        go();
      }}
      className={`am-card flex flex-col gap-1.5 px-2.5 py-2 text-[12px] ${focused ? "am-card-on" : ""}`}
      data-comment-card={c.id}
      data-item={commentItemId(c.id)}
      data-selected={focused || undefined}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        {line}
        {tagButton ?? <span className="am-tag am-tag-comment">{name}</span>}
        <span className="font-semibold">{replies ? `${replies} ${replies === 1 ? "reply" : "replies"}` : "Comment"}</span>
        <span className="flex-1" />
        {!compact && (
          <>
            <button
              type="button"
              className="am-btn !h-7"
              aria-label={`Reply to ${name}`}
              onClick={(e) => {
                e.stopPropagation();
                useComments.getState().setReplying(doc.id, c.id);
              }}
            >
              Reply
            </button>
            <button
              type="button"
              className="am-btn !h-7"
              aria-label={`Resolve ${name}`}
              title="Resolve: remove this comment thread and keep the text (you can undo)"
              onClick={(e) => {
                e.stopPropagation();
                resolveWithUndo(doc.id, c.id);
              }}
            >
              Resolve
            </button>
          </>
        )}
        {onClose && (
          <button type="button" className="am-btn am-btn-icon am-btn-quiet !h-7" aria-label="Close" title="Close" onClick={onClose}>
            ×
          </button>
        )}
      </div>
      {!compact && !brief && (
        <>
          <Message author={c.author} time={c.time} body={c.body} />
          {c.replies.map((r, i) => (
            <Message key={i} author={r.author} time={r.time} body={r.body} />
          ))}
          <Asked doc={doc} c={c} tag={name} selected={focused} />
          {replying && <ReplyBox docId={doc.id} id={c.id} />}
        </>
      )}
    </div>
  );
}

/** A comment being written, at its text (board A19). */
export function Composer({ quote }: { quote: string }) {
  const [value, setValue] = useState("");
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => ref.current?.focus(), []);
  const short = quote.replace(/\s+/g, " ").trim();
  return (
    <div className="am-card am-card-on flex flex-col gap-1.5 px-2.5 py-2 text-[12px]" data-comment-composer role="group" aria-label="New comment">
      <span className="am-tag am-tag-comment self-start">new</span>
      <div className="line-clamp-2 font-semibold break-words" title={quote}>
        Comment on “{short.length > 80 ? `${short.slice(0, 80)}…` : short}”
      </div>
      <textarea
        ref={ref}
        value={value}
        rows={3}
        placeholder="Add a comment…"
        aria-label="Comment"
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (matches(e, "comment_post")) {
            e.preventDefault();
            postComment(value);
          } else if (e.key === "Escape") cancelComposer();
        }}
        className="w-full resize-none rounded-lg border border-control bg-bg px-2 py-1.5 outline-none focus:border-accent"
      />
      <div className="flex flex-wrap gap-1.5">
        <button type="button" disabled={!value.trim()} className="am-btn am-btn-primary !h-7" aria-keyshortcuts="Meta+Enter" onClick={() => postComment(value)}>
          Comment <kbd className="am-kbd">⌘↵</kbd>
        </button>
        <button type="button" className="am-btn !h-7" aria-keyshortcuts="Escape" onClick={cancelComposer}>
          Cancel <kbd className="am-kbd">Esc</kbd>
        </button>
        <button type="button" disabled={!value.trim()} className="am-btn !h-7" data-testid="comment-ask" title="Write the comment and send it to the agent as a message" onClick={() => void postAndAsk(value)}>
          Also ask the agent
        </button>
      </div>
      <div className="text-faint">
        Stored in the file as an <code className="font-mono">&lt;!--amark: …--&gt;</code> marker.
      </div>
    </div>
  );
}

/** Where the comment's text is on screen, asked of the visible editor. */
function anchorOf(doc: Doc, id: string): number | null {
  const b = getCommentBackend(doc.id, doc.view);
  const c = b?.comments().find((x) => x.id === id);
  return b && c ? b.anchorTop(c) : null;
}

export function composerAnchor(doc: Doc, token: unknown): number | null {
  return getCommentBackend(doc.id, doc.view)?.anchorTop({ anchorFrom: (token as { from: number }).from } as Comment) ?? null;
}

/**
 * A comment card over the editor, on the clicked anchor or chip: where the margin is a strip, and in
 * the Source view. Positions are read from the active editor and refreshed on scroll and resize.
 */
export function CommentPopover({ doc, host, mode }: { doc: Doc; host: RefObject<HTMLElement | null>; mode: CommentMode }) {
  const popover = mode === "popover";
  const popoverId = useComments((s) => s.popover[doc.id] ?? null);
  const composer = useComments((s) => (s.composer?.docId === doc.id ? s.composer : null));
  const replyingId = useComments((s) => s.replying[doc.id] ?? null);
  const comments = useMemo(() => parseComments(doc.text), [doc.text]);
  const layer = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [y, setY] = useState<number | null>(null);
  const [height, setHeight] = useState(140);
  const shown = comments.find((c) => c.id === popoverId) ?? null;
  const open = popover && (composer !== null || shown !== null);

  const measure = useCallback(() => {
    const base = layer.current?.getBoundingClientRect().top;
    if (base === undefined) return;
    const at = composer ? composerAnchor(doc, composer.token) : shown ? anchorOf(doc, shown.id) : null;
    setY(at === null ? null : at - base);
  }, [composer, shown, doc]);

  // Runs after every render on purpose; state changes only when a number does.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    if (!open) return;
    measure();
    if (box.current) setHeight(box.current.offsetHeight || 140);
  });

  useEffect(() => {
    const h = host.current;
    if (!h || !open) return;
    let raf = 0;
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(measure);
    };
    h.addEventListener("scroll", schedule, true);
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    ro?.observe(h);
    return () => {
      cancelAnimationFrame(raf);
      h.removeEventListener("scroll", schedule, true);
      ro?.disconnect();
    };
  }, [host, open, measure]);

  // A card opened in one view does not pop up again by itself in the other.
  const view = useRef(doc.view);
  useEffect(() => {
    if (view.current === doc.view) return;
    view.current = doc.view;
    useComments.getState().setPopover(doc.id, null);
  }, [doc.id, doc.view]);

  useEffect(() => {
    if (!popover || !popoverId) return;
    const close = () => useComments.getState().setPopover(doc.id, null);
    const down = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t?.closest?.("[data-comment-card],[data-comment-composer],[data-am-c]")) close();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("mousedown", down, true);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", down, true);
      document.removeEventListener("keydown", key);
    };
  }, [popover, popoverId, doc.id]);

  if (!popover) return null;
  if (!open) return <div ref={layer} className="pointer-events-none absolute inset-0" />;
  const hostHeight = host.current?.clientHeight || 600;
  const top = Math.max(8, Math.min((y ?? 0) + 28, hostHeight - height - 8));
  return (
    <div ref={layer} className="comment-popover-layer pointer-events-none absolute inset-0 z-20">
      <div ref={box} className="comment-popover pointer-events-auto absolute right-3 shadow-[var(--shadow-pop)]" style={{ top, width: "min(340px, calc(100% - 24px))", visibility: y === null ? "hidden" : undefined }}>
        {composer ? <Composer quote={composer.quote} /> : <CommentCard doc={doc} c={shown!} focused replying={replyingId === shown!.id} onClose={() => useComments.getState().setPopover(doc.id, null)} />}
      </div>
    </div>
  );
}
