import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { Doc } from "../../stores/documents";
import { matches } from "../../app/keymap";
import { hasMarker } from "./markerGrammar";
import { parseComments, type Comment } from "./markers";
import { cancelComposer, focusComment, postComment, postReply, resolveWithUndo } from "./actions";
import { getCommentBackend, isAgentAuthor, useComments } from "./store";

export const GUTTER_WIDTH = 284;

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

/** Below this pane width (px) cards are not a column: they open as a popover on the clicked anchor. */
export const NARROW_PANE = 760;

export type CommentMode = "rail" | "popover" | "none";

/**
 * Pure layout decision: a column only for a Formatted view that has threads, shows cards and is wide
 * enough; otherwise (a narrow pane, Source view) a card opens as a popover on the clicked anchor or chip.
 */
export function commentMode(o: { view: "formatted" | "source"; showCards: boolean; hasComments: boolean; composing: boolean; width: number }): CommentMode {
  if (o.view === "formatted" && o.showCards && (o.hasComments || o.composing) && o.width >= NARROW_PANE) return "rail";
  if (o.composing) return "popover";
  if (o.showCards && o.hasComments) return "popover";
  return "none";
}

/** How the comment cards of a document are laid out next to the editor, given the pane width. */
export function useCommentMode(doc: Doc, width: number): CommentMode {
  const showCards = useComments((s) => s.showCards);
  const composing = useComments((s) => s.composer?.docId === doc.id);
  const hasComments = useMemo(() => hasMarker(doc.text) && parseComments(doc.text).length > 0, [doc.text]);
  return commentMode({ view: doc.view, showCards, hasComments, composing, width });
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
    <div className="mt-2">
      <textarea
        ref={ref}
        value={value}
        rows={2}
        placeholder="Reply…"
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (matches(e, "comment_post")) {
            e.preventDefault();
            send();
          } else if (e.key === "Escape") useComments.getState().setReplying(docId, null);
        }}
        className="w-full resize-none rounded border border-control bg-bg px-2 py-1 text-[13px] outline-none focus:border-accent"
      />
      <div className="mt-1 flex justify-end gap-1">
        <button className="rounded px-2 py-0.5 text-[11.5px] text-muted hover:bg-hover" onClick={() => useComments.getState().setReplying(docId, null)}>
          Cancel
        </button>
        <button disabled={!value.trim()} className="rounded bg-primary px-2 py-0.5 text-[11.5px] text-primary-fg disabled:opacity-40" onClick={send}>
          Reply ⌘↵
        </button>
      </div>
    </div>
  );
}

/** Name (cut when long), an "agent" mark and the time, which stays on one line. */
function Byline({ author, time }: { author: string | undefined; time: string | undefined }) {
  const name = author ?? "Anonymous";
  return (
    <span className="flex min-w-0 items-baseline gap-1.5">
      <span className="min-w-0 truncate font-medium text-fg" title={name}>
        {name}
      </span>
      {isAgentAuthor(author) && (
        <span className="rv-badge rv-badge-agent shrink-0 self-center" data-testid="comment-agent">
          agent
        </span>
      )}
      <span className="shrink-0 text-[11px] whitespace-nowrap text-faint" title={time}>
        {timeAgo(time)}
      </span>
    </span>
  );
}

function Card({ doc, c, focused, replying, onClose }: { doc: Doc; c: Comment; focused: boolean; replying: boolean; onClose?: () => void }) {
  const go = () => focusComment(doc.id, c.id, true);
  return (
    <div
      onClick={onClose ? undefined : go}
      // The card itself is the keyboard's way to the commented text; its buttons come after it.
      tabIndex={0}
      role="group"
      aria-label={`Comment by ${c.author ?? "Anonymous"}${c.replies.length ? `, ${c.replies.length} ${c.replies.length === 1 ? "reply" : "replies"}` : ""}: ${c.body}`}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
        e.preventDefault();
        go();
      }}
      className={`rounded-md border border-l-4 border-line bg-card px-3 py-2 text-[13px] leading-5 shadow-[var(--shadow-card)] ${focused ? "ring-1 ring-[var(--comment)]" : ""}`}
      style={{ borderLeftColor: "var(--comment)" }}
      data-comment-card={c.id}
    >
      <div className="flex items-baseline gap-2">
        <Byline author={c.author} time={c.time} />
        <button
          className="ml-auto shrink-0 rounded px-1.5 text-[11px] text-muted hover:bg-hover hover:text-fg"
          title="Resolve: remove this comment thread and keep the text (you can undo)"
          onClick={(e) => {
            e.stopPropagation();
            resolveWithUndo(doc.id, c.id);
          }}
        >
          Resolve
        </button>
        {onClose && (
          <button className="shrink-0 rounded px-1.5 text-[13px] leading-none text-muted hover:bg-hover hover:text-fg" aria-label="Close" title="Close" onClick={onClose}>
            ×
          </button>
        )}
      </div>
      <div className="mt-1 whitespace-pre-wrap break-words text-fg">{c.body}</div>
      {c.replies.map((r, i) => (
        <div key={i} className="mt-2 border-t border-line pt-1.5">
          <div className="flex items-baseline gap-2">
            <Byline author={r.author} time={r.time} />
          </div>
          <div className="whitespace-pre-wrap break-words text-fg">{r.body}</div>
        </div>
      ))}
      {replying ? (
        <ReplyBox docId={doc.id} id={c.id} />
      ) : (
        <button
          className="mt-1.5 text-[12px] text-accent hover:underline"
          onClick={(e) => {
            e.stopPropagation();
            useComments.getState().setReplying(doc.id, c.id);
          }}
        >
          Reply
        </button>
      )}
    </div>
  );
}

function Composer({ quote }: { quote: string }) {
  const [value, setValue] = useState("");
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return (
    <div className="rounded-md border border-l-4 border-line bg-card px-3 py-2 text-[13px] shadow-md" style={{ borderLeftColor: "var(--comment)" }} data-comment-composer>
      <div className="mb-1 truncate text-[11px] text-faint" title={quote}>
        “{quote.replace(/\s+/g, " ")}”
      </div>
      <textarea
        ref={ref}
        value={value}
        rows={3}
        placeholder="Add a comment…"
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (matches(e, "comment_post")) {
            e.preventDefault();
            postComment(value);
          } else if (e.key === "Escape") cancelComposer();
        }}
        className="w-full resize-none rounded border border-control bg-bg px-2 py-1 outline-none focus:border-accent"
      />
      <div className="mt-1 flex justify-end gap-1">
        <button className="rounded px-2 py-0.5 text-[11.5px] text-muted hover:bg-hover" onClick={cancelComposer}>
          Cancel
        </button>
        <button disabled={!value.trim()} className="rounded bg-primary px-2 py-0.5 text-[11.5px] text-primary-fg disabled:opacity-40" onClick={() => postComment(value)}>
          Comment ⌘↵
        </button>
      </div>
    </div>
  );
}

/**
 * Comment cards in a right gutter, each aligned with the start of its anchor. Positions are read from
 * the active editor (viewport Y) and refreshed on scroll, resize and document changes.
 */
export function CommentGutter({ doc, host, mode }: { doc: Doc; host: RefObject<HTMLElement | null>; mode: CommentMode }) {
  const visible = mode !== "none";
  const popover = mode === "popover";
  const popoverId = useComments((s) => s.popover[doc.id] ?? null);
  const composer = useComments((s) => (s.composer?.docId === doc.id ? s.composer : null));
  const focusedId = useComments((s) => s.focused[doc.id] ?? null);
  const replyingId = useComments((s) => s.replying[doc.id] ?? null);
  const comments = useMemo(() => parseComments(doc.text), [doc.text]);
  const gutter = useRef<HTMLDivElement>(null);
  const [anchors, setAnchors] = useState<Record<string, number>>({});
  const [composerTop, setComposerTop] = useState(0);
  const [heights, setHeights] = useState<Record<string, number>>({});
  const nodes = useRef(new Map<string, HTMLElement>());

  const measure = useCallback(() => {
    const g = gutter.current;
    const b = getCommentBackend(doc.id, doc.view);
    if (!g || !b) return;
    const base = g.getBoundingClientRect().top;
    const byId = new Map(b.comments().map((c) => [c.id, c]));
    const next: Record<string, number> = {};
    for (const c of comments) {
      const bc = byId.get(c.id);
      const y = bc ? b.anchorTop(bc) : null;
      if (y !== null) next[c.id] = y - base;
    }
    setAnchors((prev) => {
      const keys = Object.keys(next);
      return keys.length === Object.keys(prev).length && keys.every((k) => Math.abs((prev[k] ?? -9999) - next[k]!) < 0.5) ? prev : next;
    });
    if (composer) {
      const y = b.anchorTop({ anchorFrom: (composer.token as { from: number }).from } as Comment);
      if (y !== null) setComposerTop(y - base);
    }
  }, [comments, composer, doc.id, doc.view]);

  useLayoutEffect(() => {
    if (visible) measure();
  }, [visible, measure, doc.text, focusedId]);

  useEffect(() => {
    const h = host.current;
    if (!h || !visible) return;
    let raf = 0;
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(measure);
    };
    h.addEventListener("scroll", schedule, true);
    const ro = new ResizeObserver(schedule);
    ro.observe(h);
    // Content height changes when lines wrap or the editor measures itself: positions move with it.
    const observed = new Set<Element>();
    const observeContent = () =>
      h.querySelectorAll(".cm-content, .ProseMirror").forEach((el) => {
        if (!observed.has(el)) {
          observed.add(el);
          ro.observe(el);
        }
      });
    observeContent();
    const timers = [400, 1200].map((ms) =>
      setTimeout(() => {
        observeContent(); // the Formatted editor is created asynchronously
        schedule();
      }, ms),
    ); // editors finish layout shortly after mount
    return () => {
      cancelAnimationFrame(raf);
      timers.forEach(clearTimeout);
      h.removeEventListener("scroll", schedule, true);
      ro.disconnect();
    };
  }, [host, visible, measure, doc.view]);

  // Card heights are only known after rendering: re-measure after every render (state only changes when a height does).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    const next: Record<string, number> = {};
    for (const [id, el] of nodes.current) next[id] = el.offsetHeight;
    setHeights((prev) => {
      const k = Object.keys(next);
      return k.length === Object.keys(prev).length && k.every((x) => prev[x] === next[x]) ? prev : next;
    });
  });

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

  if (!visible) return null;

  if (popover) {
    const shown = comments.find((c) => c.id === popoverId && c.id in anchors);
    const y = composer ? composerTop : shown ? anchors[shown.id]! : 0;
    if (!composer && !shown) return <div ref={gutter} className="pointer-events-none absolute inset-0" />;
    const hostH = host.current?.clientHeight ?? 600;
    const h = heights[composer ? "__new" : shown!.id] ?? 140;
    const top = Math.max(8, Math.min(y + 28, hostH - h - 8));
    return (
      <div ref={gutter} className="comment-popover-layer pointer-events-none absolute inset-0 z-20">
        <div
          ref={(el) => {
            const k = composer ? "__new" : shown!.id;
            if (el) nodes.current.set(k, el);
            else nodes.current.delete(k);
          }}
          className="comment-popover pointer-events-auto absolute right-3 shadow-lg"
          style={{ top, width: "min(340px, calc(100% - 24px))" }}
        >
          {composer ? (
            <Composer quote={composer.quote} />
          ) : (
            <Card doc={doc} c={shown!} focused replying={replyingId === shown!.id} onClose={() => useComments.getState().setPopover(doc.id, null)} />
          )}
        </div>
      </div>
    );
  }

  // Stack cards so none overlap, keeping each as near its anchor as possible.
  const items = comments
    .map((c) => ({ id: c.id, c, y: anchors[c.id] ?? 0, known: c.id in anchors }))
    .sort((a, b) => a.y - b.y);
  const placed = new Map<string, number>();
  let bottom = -Infinity;
  const entries: Array<{ kind: "c"; id: string; c: Comment } | { kind: "new"; id: string }> = items.map((i) => ({ kind: "c", id: i.id, c: i.c }));
  const ys = new Map(items.map((i) => [i.id, i.y]));
  if (composer) {
    entries.push({ kind: "new", id: "__new" });
    ys.set("__new", composerTop);
  }
  entries.sort((a, b) => ys.get(a.id)! - ys.get(b.id)!);
  for (const e of entries) {
    const y = Math.max(ys.get(e.id)!, bottom + 8);
    placed.set(e.id, y);
    bottom = y + (heights[e.id] ?? 80);
  }

  return (
    <div ref={gutter} className="comment-rail pointer-events-none absolute top-0 right-0 bottom-0 z-10 overflow-hidden border-l border-line" style={{ width: GUTTER_WIDTH }}>
      {entries.map((e) => (
        <div
          key={e.id}
          ref={(el) => {
            if (el) nodes.current.set(e.id, el);
            else nodes.current.delete(e.id);
          }}
          className="pointer-events-auto absolute right-3 left-1"
          style={{ top: placed.get(e.id) ?? 0 }}
        >
          {e.kind === "new" ? (
            <Composer quote={composer!.quote} />
          ) : (
            <Card doc={doc} c={e.c} focused={focusedId === e.id} replying={replyingId === e.id} />
          )}
        </div>
      ))}
    </div>
  );
}
