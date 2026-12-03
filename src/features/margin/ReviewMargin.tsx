/**
 * What stands in the margin's lane below the waiting slot (M9, boards A3, A7, A9, A11, A12, A8): the
 * cards of the document's review and its comments aligned with their text, in both views; above them
 * what has no place in the text (the commits of an audit file, proposals for new files, problems);
 * below them what is further down, and the way to the next file.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { formatKey, mainKey } from "../../app/keymap";
import { Icon } from "../../components/Icon";
import { errorMessage } from "../../lib/ipc";
import { dirname } from "../../lib/paths";
import type { Doc } from "../../stores/documents";
import { useUi } from "../../stores/ui";
import { fitOf, useLayout } from "../../stores/layout";
import { CommentCard, Composer, composerAnchor, useCommentMode } from "../comments/CommentGutter";
import { useComments } from "../comments/store";
import { useDocHosts } from "../editor/hosts";
import { GitOffLine } from "../git/GitOffLine";
import { trustRepo } from "../git/store";
import { ProposalCard } from "../proposals/ProposalCard";
import { ProposalsSection } from "../proposals/ProposalsSection";
import { useProposals } from "../proposals/store";
import { EARLIER } from "../review/audit";
import { refreshAudit } from "../review/auditService";
import { blockIndex, lineOf, type Block } from "../review/blocks";
import { needsApproval } from "../review/decide";
import { decidableItems, selectItem, useSelectedId, useSession } from "../review/session";
import { decidable } from "../review/ledger";
import type { ReviewItem } from "../review/items";
import { useReview, type DocReview } from "../review/store";
import { fileNotes, nextFile, stepFile, useWaitingFiles } from "../review/toReview";
import { VersionPaused } from "../versions/VersionPaused";
import { useVersions } from "../versions/store";
import { AlignedCards, type LaneCard } from "./AlignedCards";
import { anchorsOf } from "./anchors";
import { CardTag, ChangeCard, GroupCard, LineNumber, RelatedLine, select, type ChangeItem } from "./ChangeCards";
import { ConflictCard } from "./ConflictCard";
import { canFold, countWords, estimate, foldGroups, groupItems, groupName, type Group } from "./groups";
import { mergeCrowded, type Bounded } from "./place";
import { useMargin } from "./store";

export function Note({ children }: { children: ReactNode }) {
  return <div className="px-3 py-4 text-center text-[12px] text-faint">{children}</div>;
}

/** Viewport y of offsets, kept current through scrolling, resizing and edits. */
function useAnchors(docId: string, host: HTMLElement | null, positions: number[], version: unknown): Array<number | null> {
  const [ys, setYs] = useState<Array<number | null>>([]);
  const latest = useRef(positions);
  latest.current = positions;
  const measure = useCallback(() => {
    const next = anchorsOf(docId, latest.current);
    setYs((prev) => (prev.length === next.length && prev.every((y, i) => (y === null ? next[i] === null : next[i] !== null && Math.abs(y - next[i]!) < 0.5)) ? prev : next));
  }, [docId]);
  const key = positions.join(",");
  useLayoutEffect(measure, [measure, key, version]);
  useEffect(() => {
    let raf = 0;
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(measure);
    };
    window.addEventListener("resize", schedule);
    host?.addEventListener("scroll", schedule, true);
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    if (host) ro?.observe(host);
    const timers = [120, 450, 1300].map((ms) => setTimeout(schedule, ms));
    return () => {
      cancelAnimationFrame(raf);
      timers.forEach(clearTimeout);
      window.removeEventListener("resize", schedule);
      host?.removeEventListener("scroll", schedule, true);
      ro?.disconnect();
    };
  }, [host, measure]);
  return ys;
}

interface Ctx {
  doc: Doc;
  selected: string | null;
  narrow: boolean;
  blocks: Block[];
  replying: string | null;
}

function commentCard(ctx: Ctx, item: Extract<ReviewItem, { kind: "comment" }>, line: boolean, brief = false): ReactNode {
  const selected = ctx.selected === item.id;
  return (
    <CommentCard
      doc={ctx.doc}
      c={item.comment}
      focused={selected}
      replying={ctx.replying === item.comment.id}
      tag={item.tag}
      tagButton={<CardTag doc={ctx.doc} item={item} selected={selected} />}
      line={line ? <LineNumber doc={ctx.doc} pos={item.from} /> : undefined}
      compact={ctx.narrow && !selected}
      brief={brief && !selected}
    />
  );
}

function single(ctx: Ctx, item: ReviewItem, brief = false): ReactNode {
  const { doc, narrow } = ctx;
  const line = doc.view === "source";
  const selected = ctx.selected === item.id;
  if (item.kind === "change") return <ChangeCard doc={doc} item={item} selected={selected} narrow={narrow} line={line} brief={brief} block={ctx.blocks[blockIndex(ctx.blocks, item.from)]} />;
  if (item.kind === "comment") return commentCard(ctx, item, line, brief);
  if (item.kind === "conflict") return <ConflictCard doc={doc} item={item} selected={selected} narrow={narrow} />;
  return (
    <ProposalCard
      doc={doc}
      p={item.proposal}
      selected={selected}
      compact={(narrow || brief) && !selected}
      onSelect={() => select(doc, item)}
      tag={<CardTag doc={doc} item={item} selected={selected} />}
    >
      <RelatedLine doc={doc} item={item} />
    </ProposalCard>
  );
}

/** A line's card while nothing in it is selected (board A12): its tags and what they are. */
function LineCard({ ctx, group }: { ctx: Ctx; group: Group }) {
  const { doc } = ctx;
  const first = group.items[0]!;
  return (
    <div className="am-card flex items-center gap-1.5 px-2.5 py-2 text-[12px]" data-testid="line-card" role="group" aria-label={`Line ${lineOf(doc.text, group.from)}: ${countWords(group.items)}`} onClick={() => select(doc, first)}>
      <LineNumber doc={doc} pos={group.from} />
      {group.items.map((i) => (
        <CardTag key={i.id} doc={doc} item={i} selected={false} />
      ))}
      <span className="min-w-0 truncate font-semibold">{countWords(group.items)}</span>
      <span className="flex-1" />
      <button type="button" className="am-btn am-btn-icon !h-7" aria-expanded={false} aria-label={`Show line ${lineOf(doc.text, group.from)}`} onClick={(e) => (e.stopPropagation(), select(doc, first))}>
        <Icon name="chevronDown" size={14} />
      </button>
    </div>
  );
}

function groupCard(ctx: Ctx, g: Group, brief: boolean): ReactNode {
  if (g.items.length === 1) return single(ctx, g.items[0]!, brief);
  const chosen = g.items.some((i) => i.id === ctx.selected);
  if (g.kind === "line" && !chosen) return <LineCard ctx={ctx} group={g} />;
  const changes = g.items.filter((i): i is ChangeItem => i.kind === "change");
  const rest = g.items.filter((i) => i.kind === "comment" || i.kind === "proposal");
  return (
    <GroupCard
      doc={ctx.doc}
      name={groupName(g, ctx.blocks, ctx.doc.text)}
      note={countWords(g.items)}
      changes={changes}
      selectedId={ctx.selected}
      narrow={ctx.narrow}
      line={ctx.doc.view === "source"}
      blockStack={g.kind === "stack"}
      others={rest.map((i) => <li key={i.id}>{i.kind === "comment" ? commentCard(ctx, i, false) : single(ctx, i, true)}</li>)}
    />
  );
}

function Cards({ doc, items, onBelow }: { doc: Doc; items: ReviewItem[]; onBelow: (below: ReviewItem[]) => void }) {
  const host = useDocHosts((s) => s.byDoc[doc.id] ?? null);
  const selected = useSelectedId(doc.id);
  const narrow = useLayout((s) => fitOf(s).margin < 300);
  const composer = useComments((s) => (s.composer?.docId === doc.id ? s.composer : null));
  const replying = useComments((s) => s.replying[doc.id] ?? null);
  const mode = useCommentMode(doc);
  const rev = useReview((s) => s.byDoc[doc.id]?.rev);
  const source = doc.view === "source";
  const { groups, blocks } = useMemo(() => groupItems(items, doc.text, doc.view), [items, doc.text, doc.view]);
  // Each card's text, and where the blocks begin that bound how far a card may stand from it.
  const positions = useMemo(() => [...groups.map((g) => g.from), ...blocks.map((b) => b.from)], [groups, blocks]);
  const ys = useAnchors(doc.id, host, positions, `${rev}:${doc.view}`);
  const place = (brief: ReadonlySet<string>) => {
    const bounded: Bounded<Group>[] = groups.map((g, i) => {
      const y = ys[i] ?? 0;
      const before = ys[groups.length + g.block - 1];
      const after = ys[groups.length + g.block + 2];
      return { id: g.id, group: g, y, height: estimate(g, narrow, source || brief.has(g.id)), floor: before ?? -Infinity, limit: after ?? Infinity, mergeable: canFold(g) && ys[i] !== undefined && ys[i] !== null };
    });
    return mergeCrowded(
      bounded,
      () => false,
      (a, b) => {
        const group = foldGroups(a.group, b.group);
        return { ...a, group, height: estimate(group, narrow, true) };
      },
    );
  };
  // Where full cards would crowd, they first take their one-line form; only what still does is folded.
  let placed = place(new Set());
  const crowded = new Set<string>();
  if (placed.length < groups.length) {
    const folded = new Set(placed.filter((p) => p.group.kind === "folded").flatMap((p) => p.group.items.map((i) => i.id)));
    for (const g of groups) if (g.items.some((i) => folded.has(i.id))) crowded.add(g.id);
    placed = place(crowded);
  }
  const has = (g: Group) => g.items.some((i) => i.id === selected);
  const ctx: Ctx = { doc, selected, narrow, blocks, replying };
  const cards: LaneCard[] = placed.map(({ group }) => ({
    id: group.id,
    anchor: () => anchorsOf(doc.id, [group.from])[0] ?? null,
    // A conflict waits for an answer: while nothing else is open it is the card that stands still.
    selected: !composer && (has(group) || (!items.some((i) => i.id === selected) && group.items.some((i) => i.kind === "conflict"))),
    reveal: () => select(doc, group.items[0]!),
    node: groupCard(ctx, group, crowded.has(group.id)),
  }));
  if (composer && mode === "lane") cards.push({ id: "__new", anchor: () => composerAnchor(doc, composer.token), selected: true, node: <Composer quote={composer.quote} /> });
  if (!cards.length) return null;
  return <AlignedCards host={host} cards={cards} testId="review-cards" onBelow={(ids) => onBelow(placed.filter((p) => ids.includes(p.id)).flatMap((p) => p.group.items))} />;
}

/** Audit mode (board A11): the commits since the last review, each with the first change it wrote. */
function Commits({ doc, r, items }: { doc: Doc; r: DocReview; items: ReviewItem[] }) {
  const audit = r.audit!;
  const changes = items.filter((i): i is ChangeItem => i.kind === "change");
  const rows = audit.commits.map((c) => ({ key: c.hash, name: c.hash === EARLIER ? "earlier" : c.short, subject: c.subject, item: changes.find((i) => i.change.attribution?.commits.includes(c.hash)) }));
  const uncommitted = changes.find((i) => i.change.attribution?.uncommitted);
  if (uncommitted) rows.push({ key: "tree", name: "working tree", subject: "not committed", item: uncommitted });
  if (!rows.length) return null;
  return (
    <section className="am-card px-2.5 py-2 text-[12px]" aria-label="Commits since last review" data-testid="commit-list">
      <h3 className="mb-1 font-semibold">Commits since last review</h3>
      <ul className="max-h-40 overflow-y-auto">
        {rows.map((row) => (
          <li key={row.key} className="flex items-center gap-2 py-1">
            {row.item ? (
              <button type="button" className="flex min-w-0 flex-1 items-center gap-2 text-left text-accent underline" aria-label={`${row.name} ${row.subject}: show ${row.item.tag}`} onClick={() => select(doc, row.item!)}>
                <span className="shrink-0 font-mono">{row.name}</span>
                <span className="min-w-0 flex-1 truncate text-right">{row.subject}</span>
              </button>
            ) : (
              <span className="flex min-w-0 flex-1 items-center gap-2 text-faint">
                <span className="shrink-0 font-mono">{row.name}</span>
                <span className="min-w-0 flex-1 truncate text-right">{row.subject}</span>
              </span>
            )}
            {row.item && <CardTag doc={doc} item={row.item} selected={false} />}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** What this review has decided already (Review options > In the margin > Resolved). */
function Resolved({ docId }: { docId: string }) {
  const entries = useSession((s) => s.byDoc[docId]?.ledger.entries);
  const done = (entries ?? []).filter((e) => decidable(e.kind) && e.state === "decided");
  return (
    <section className="am-card px-2.5 py-2 text-[12px]" aria-label="Decided in this review" data-testid="resolved-list">
      <h3 className="mb-1 font-semibold">Decided in this review</h3>
      {done.length === 0 && <p className="text-faint">Nothing decided yet. A resolved comment thread is removed from the file; undo brings it back.</p>}
      <ul className="max-h-40 overflow-y-auto">
        {done.map((e) => (
          <li key={`${e.kind}:${e.n}:${e.key}`} className="flex items-center gap-1.5 py-0.5 text-faint">
            <span className="am-tag">{e.kind === "conflict" ? "conflict" : `${e.letter}${e.n}`}</span>
            <span className="min-w-0 truncate">decided{e.newText || e.oldText ? `: ${(e.newText || e.oldText).replace(/\s+/g, " ").trim()}` : ""}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function AuditProblem({ doc, r }: { doc: Doc; r: DocReview }) {
  const problem = r.auditProblem!;
  const fail = (e: unknown) => useUi.getState().notify(errorMessage(e), "error");
  return (
    <div className="am-card px-2.5 py-2 text-[12px]" data-testid="audit-problem">
      {problem.kind === "untrusted" ? (
        <>
          <p>This file is in audit mode, which reads git history. Trust its repository first: git can run programs configured there.</p>
          <button type="button" className="am-btn am-btn-primary mt-1.5" onClick={() => void trustRepo(dirname(doc.path!)).then(() => refreshAudit(doc.id, "pointer"), fail)}>
            Trust
          </button>
        </>
      ) : (
        <p>Audit could not read git: {problem.message}</p>
      )}
    </div>
  );
}

/** "Next file ⌥⌘]": another file has undecided items. */
function NextFile({ doc }: { doc: Doc | undefined }) {
  const files = useWaitingFiles();
  const next = nextFile(files, doc?.path ?? null, 1);
  if (!next || next.path === doc?.path) return null;
  const n = next.undecided;
  return (
    <button type="button" className="am-card mx-2.5 mb-2.5 flex shrink-0 flex-col gap-1 px-2.5 py-2 text-left text-[12px] hover:bg-hover" data-testid="next-file" aria-keyshortcuts="Meta+Alt+]" onClick={() => stepFile(1)}>
      <span className="flex items-center justify-between font-semibold">
        Next file <kbd className="am-kbd">{formatKey(mainKey("file_next"))}</kbd>
      </span>
      <span className="font-mono break-words">
        {next.rel} · {n} {next.commits && !next.items.length ? (n === 1 ? "commit" : "commits") : n === 1 ? "item" : "items"}
      </span>
      <span className="sr-only">{fileNotes(next).join(". ")}</span>
    </button>
  );
}

function Document({ doc }: { doc: Doc }) {
  const r = useReview((s) => s.byDoc[doc.id]);
  const items = useSession((s) => s.byDoc[doc.id]?.items);
  const showChanges = useMargin((s) => s.changes);
  const showResolved = useMargin((s) => s.resolved);
  const showComments = useComments((s) => s.showCards);
  const composing = useComments((s) => s.composer?.docId === doc.id);
  const proposalStatus = useProposals((s) => s.status[doc.path ?? ""]?.state);
  const [below, setBelow] = useState<ReviewItem[]>([]);
  const shown = useMemo(() => (items ?? []).filter((i) => (i.kind === "comment" ? showComments : showChanges || i.kind === "conflict")), [items, showChanges, showComments]);
  if (doc.kind !== "file" || !doc.path) return <Note>Review is available for saved files.</Note>;
  const comments = (items ?? []).filter((i) => i.kind === "comment").length;
  const held = proposalStatus === "unapproved" && needsApproval(doc.id);
  const belowChanges = below.filter((i) => decidable(i.kind)).length;
  const belowComments = below.length - belowChanges;
  const belowWords = [belowChanges ? `${belowChanges} ${belowChanges === 1 ? "change" : "changes"}` : "", belowComments ? `${belowComments} ${belowComments === 1 ? "comment" : "comments"}` : ""].filter(Boolean).join(", ");
  return (
    <>
      <div className="flex max-h-[45%] shrink-0 flex-col gap-2 overflow-y-auto px-2.5 pt-2.5 empty:hidden">
        {r?.auditProblem && <AuditProblem doc={doc} r={r} />}
        {r?.audit && <Commits doc={doc} r={r} items={items ?? []} />}
        {held && (
          <p className="text-[12px] text-faint" data-testid="bulk-in-banner">
            Some changes came from outside AMark and are not approved. Approve or revert them in the notice above the document.
          </p>
        )}
        <ProposalsSection doc={doc} withMine={false} />
        {showResolved && <Resolved docId={doc.id} />}
        {!r?.auditProblem && <GitOffLine path={doc.path} />}
      </div>
      {shown.length || composing ? (
        <Cards doc={doc} items={shown} onBelow={setBelow} />
      ) : (
        <div className="min-h-0 flex-1">
          {!showComments && comments > 0 ? (
            <Note>
              Comment cards are hidden.
              <br />
              <button type="button" className="am-btn mt-2" onClick={() => useComments.getState().toggleCards()}>
                Show comments ({formatKey(mainKey("comment_cards"))})
              </button>
            </Note>
          ) : !showChanges && decidableItems(items ?? []).length > 0 ? (
            <Note>
              Changes are hidden.
              <br />
              <button type="button" className="am-btn mt-2" onClick={() => useMargin.getState().setChanges(true)}>
                Show changes
              </button>
            </Note>
          ) : (
            <Note>No changes to review. To comment, select text and press {formatKey(mainKey("comment_new"))}.</Note>
          )}
        </div>
      )}
      {below.length > 0 && (
        <button type="button" className="am-btn am-btn-quiet mx-2.5 mb-1.5 shrink-0 justify-center" data-testid="below" onClick={() => (selectItem(doc.id, below[0]!.id), select(doc, below[0]!))}>
          Below: {belowWords}
        </button>
      )}
    </>
  );
}

export function ReviewMargin({ doc }: { doc: Doc | undefined }) {
  const viewing = useVersions((s) => !!doc && !!s.viewing[doc.id]);
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="review-margin">
      {doc && viewing ? (
        <VersionPaused doc={doc} />
      ) : doc ? (
        <Document key={doc.id} doc={doc} />
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pt-2.5">
          <ProposalsSection />
          <Note>Open a document to review its changes.</Note>
        </div>
      )}
      {!viewing && <NextFile doc={doc} />}
    </div>
  );
}
