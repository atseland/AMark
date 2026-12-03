/**
 * The cards of pending changes (boards A3, A7, A11, A12): tag, title, Accept and Reject, the reason,
 * what outside or audit text is, related items, and the question to the agent; three or more changes
 * of one block stacked into one card.
 */
import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { IN_WORDS_MAX } from "../review/changes";
import { formatKey, mainKey } from "../../app/keymap";
import { Icon } from "../../components/Icon";
import { basename } from "../../lib/paths";
import type { Doc } from "../../stores/documents";
import { useFolder } from "../../stores/folder";
import { useProposals } from "../proposals/store";
import { changeAttachment, changeKeyOf } from "../review/ask";
import { blockIndex, blocksOf, lineOf, type Block } from "../review/blocks";
import { commitByline, EARLIER, type AuditInfo } from "../review/audit";
import { acceptStack, acceptTogether, accept, andList, DECIDE_IN_BANNER, reject, setRejectReason, useRejectReason } from "../review/decide";
import { itemName, tagClass } from "../review/decor";
import type { ReviewItem } from "../review/items";
import { legacyReasonFor, loadReasons, reasonForEdits, useReasons } from "../review/reasons";
import { useRelated } from "../review/related";
import { revealItem } from "../review/reveal";
import { selectItem, useSession } from "../review/session";
import { hasOutsideText } from "../review/service";
import { decisionSet } from "../review/footnotes";
import { useReview } from "../review/store";
import { changeTitle, LETTER_WORDS, verbOf } from "../review/titles";
import { openReviewFile, relativeTo } from "../review/toReview";
import { originLabel, splitCoauthors } from "../review/words";
import { AskField, Thread, useThread } from "./AskThread";

export type ChangeItem = Extract<ReviewItem, { kind: "change" }>;

export function select(doc: Doc, item: ReviewItem): void {
  selectItem(doc.id, item.id);
  revealItem(doc.id, item);
}

const stop = (fn: () => void) => (e: MouseEvent) => {
  e.stopPropagation();
  fn();
};

/** The tag in a card: the button that selects the card and shows its text. */
export function CardTag({ doc, item, selected }: { doc: Doc; item: ReviewItem; selected: boolean }) {
  return (
    <button type="button" className={`am-tag am-tag-btn ${tagClass(item)}`} data-card-tag={item.tag} aria-pressed={selected} aria-label={`${itemName(item)}: show it`} title={itemName(item)} onClick={stop(() => select(doc, item))}>
      {item.tag}
    </button>
  );
}

export const LineNumber = ({ doc, pos }: { doc: Doc; pos: number }) => (
  <span className="shrink-0 text-faint tabular-nums" data-testid="card-line">
    L{lineOf(doc.text, pos)}
  </span>
);

function useReason(doc: Doc, item: ChangeItem): string | null {
  const byPath = useReasons((s) => s.byPath);
  const path = doc.path!;
  useEffect(() => {
    void loadReasons(path);
  }, [path]);
  const c = item.change;
  if (c.origin !== "agent" && c.origin !== "mixed") return null;
  return c.agentEdits?.length ? reasonForEdits(path, c.agentEdits, byPath) : legacyReasonFor(path, c.oldText, c.newText);
}

/** Outside text whose file is not approved is decided in the notice above the document (N2-09). */
function useInBanner(doc: Doc, item: ChangeItem): boolean {
  return useProposals((s) => s.status[doc.path ?? ""]?.state === "unapproved") && hasOutsideText(item.change);
}

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** "Not approved · outside AMark, 08:12": text another program wrote, and when AMark first saw it. */
function Outside({ item, audit }: { item: ChangeItem; audit: boolean }) {
  if (audit || item.entry.letter !== "O") return null;
  return (
    <div className="flex items-center gap-1.5" data-testid="card-outside">
      <Icon name="alert" size={13} className="shrink-0" />
      <span>Not approved · outside AMark, {clock(item.entry.at)}</span>
    </div>
  );
}

/** Audit mode: the commit and who wrote it. */
export function Byline({ item, audit }: { item: ChangeItem; audit: AuditInfo | null }) {
  const a = item.change.attribution;
  if (!audit || !a) return null;
  const named = a.commits.map((h) => audit.commits.find((x) => x.hash === h)).filter((x) => !!x);
  const last = named[named.length - 1];
  const who = splitCoauthors(last?.coauthors ?? []);
  const by = last ? commitByline({ ...last, coauthors: who.people }) : "";
  const with_ = who.agents.length ? ` with ${who.agents.join(", ")}` : "";
  return (
    <div className="min-w-0 break-words text-faint" data-testid="card-commit" title={named.map((x) => `${x.short} ${x.subject}\n${commitByline(x)}`).join("\n\n")}>
      {last && (
        <div className="font-mono">
          {last.hash === EARLIER ? last.subject : `${last.short} · ${by}${with_}`}
          {named.length > 1 ? ` (+${named.length - 1} earlier)` : ""}
        </div>
      )}
      {a.uncommitted && <div>{last ? "And not committed yet" : "Not committed yet (only in the file)"}</div>}
    </div>
  );
}

export function RelatedLine({ doc, item }: { doc: Doc; item: ReviewItem }) {
  const related = useRelated(item, doc.path!);
  if (!related.length) return null;
  return (
    <div className="flex flex-col gap-0.5 text-faint" data-testid="card-related">
      {related.slice(0, 4).map((r) => (
        <div key={`${r.path}:${r.tag}`} className="flex flex-wrap items-center gap-1">
          Related: <span className="am-tag am-tag-agent">{r.tag}</span> in <span className="font-mono">{basename(r.rel)}</span>
          <button type="button" className="text-accent underline" aria-label={`Open ${r.tag} in ${r.rel}`} onClick={stop(() => void openReviewFile(r.path, r.tag))}>
            Open
          </button>
        </div>
      ))}
    </div>
  );
}

/**
 * The tags of the changes decided together with this one (the other half of a footnote it adds,
 * `review/footnotes.ts`), joined into one string so the card re-renders only when they change.
 */
function usePartnerTags(doc: Doc, item: ChangeItem): string[] {
  const ids = item.change.partners ?? [];
  const key = useSession((s) => {
    const items = s.byDoc[doc.id]?.items ?? [];
    return ids.map((id) => items.find((i) => i.id === id)?.tag ?? "another change").join("\u0000");
  });
  return key ? key.split("\u0000") : [];
}

/**
 * The tags of the changes a decision on all of `items` takes along that are not among them (the
 * other halves of their footnotes), so a bulk button can say so before it is clicked.
 */
function useTakenAlong(doc: Doc, items: readonly ChangeItem[]): string[] {
  const all = useReview((s) => s.byDoc[doc.id]?.changes);
  const ids = items.map((i) => i.change.id);
  const extra = all ? decisionSet(all, all.filter((c) => ids.includes(c.id))).filter((c) => !ids.includes(c.id)).map((c) => c.id) : [];
  const key = useSession((s) => {
    const list = s.byDoc[doc.id]?.items ?? [];
    return extra.map((id) => list.find((i) => i.id === id)?.tag ?? "another change").join("\u0000");
  });
  return key ? key.split("\u0000") : [];
}

/** Says what else the card's buttons decide, so nothing is decided that the card did not name. */
function PartnerLine({ tags }: { tags: string[] }) {
  if (!tags.length) return null;
  return (
    <div className="text-faint" data-testid="card-partners">
      Also decides {andList(tags)}: the other half of its footnote.
    </div>
  );
}

/**
 * When accepting this change alone would leave half a footnote, the changes that make it whole with
 * it and are nothing but footnote halves (`Change.joint`; round 4, offered as "Accept A1 and A2";
 * round 5: never one that carries other text). Plain Accept still works and says what it leaves.
 */
function useJoint(doc: Doc, item: ChangeItem): { ids: string[]; tags: string[]; named: string[] } {
  const ids = item.change.joint ?? [];
  const key = useSession((s) => {
    const list = s.byDoc[doc.id]?.items ?? [];
    return ids
      .map((id) => {
        const it = list.find((i) => i.id === id);
        return `${it?.tag ?? "another change"}\u0001${it?.kind === "change" ? originLabel(it.change) : ""}`;
      })
      .join("\u0000");
  });
  const pairs = key ? key.split("\u0000").map((x) => x.split("\u0001") as [string, string]) : [];
  return { ids, tags: pairs.map((p) => p[0]), named: pairs.map(([tag, who]) => (who ? `${tag} (${who})` : tag)) };
}

/** Says, before the click, what "Accept A1 and A2" takes along, and whose it is (rounds 5 and 6). */
function JointLine({ doc, item }: { doc: Doc; item: ChangeItem }) {
  const joint = useJoint(doc, item);
  if (!joint.ids.length) return null;
  return (
    <div className="text-faint" data-testid="card-joint">
      Also accepts {andList(joint.named)} with “Accept {andList([item.tag, ...joint.tags])}”: the other half of its footnote. Accept alone leaves it half.
    </div>
  );
}

/** The most characters of one side of a difference a card shows; the rest is said in numbers. */
const PIECE_CUT = 40;
/**
 * Characters that do not show or that turn text around: format characters, U+034F, U+FEFF, and (final
 * check, Fable) blank-looking letters and symbols (Hangul fillers, Braille blank), variation selectors
 * and control characters other than tab and line break.
 */
const FORMAT_CHAR = /\p{Cf}/u;
function hiddenChar(ch: string): boolean {
  const c = ch.codePointAt(0)!;
  return (
    FORMAT_CHAR.test(ch) ||
    c === 0x034f ||
    c === 0xfeff ||
    c === 0x115f ||
    c === 0x1160 ||
    c === 0x3164 ||
    c === 0xffa0 ||
    c === 0x2800 ||
    (c >= 0xfe00 && c <= 0xfe0f) ||
    (c >= 0xe0100 && c <= 0xe01ef) ||
    (c < 0x20 && c !== 0x09 && c !== 0x0a) ||
    (c >= 0x7f && c <= 0x9f)
  );
}

/** `text` with every character that would not show, or would turn the text around, as a visible ⟨U+XXXX⟩ (round 7). */
function Escaped({ text }: { text: string }) {
  const out: ReactNode[] = [];
  let run = "";
  for (const ch of text) {
    if (!hiddenChar(ch)) {
      run += ch;
      continue;
    }
    if (run) out.push(run);
    run = "";
    out.push(
      <span key={out.length} className="rounded-sm px-0.5 font-mono text-faint" data-testid="in-words-escape">
        ⟨U+{ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩
      </span>,
    );
  }
  if (run) out.push(run);
  return <>{out}</>;
}

/**
 * One side of a difference: its text in its own marked and isolated element (never inside quotes the
 * text could close itself, never turning the text around it), cut after {@link PIECE_CUT} characters
 * with how much was left out.
 */
function PieceText({ text, removed }: { text: string; removed: boolean }) {
  const chars = [...text];
  const cut = chars.length > PIECE_CUT;
  return (
    <>
      <span
        className={`whitespace-pre-wrap rounded-sm px-0.5 ${removed ? "line-through" : "am-ins-new"}`}
        style={{ unicodeBidi: "isolate", ...(removed ? { background: "var(--rv-del-bg)", color: "var(--rv-del-fg)" } : {}) }}
        data-testid={removed ? "in-words-old" : "in-words-new"}
      >
        <Escaped text={cut ? chars.slice(0, PIECE_CUT).join("") : text} />
      </span>
      {cut && (
        <span className="text-faint" data-testid="in-words-cut">
          {" "}
          (cut here: {chars.length - PIECE_CUT} more characters, {chars.length} in all)
        </span>
      )}
    </>
  );
}

/**
 * How a change by anyone but you differs from the baseline (display only; rounds 6 and 7): a dropped
 * "not" in a paragraph put back is seen, however many calls the agent took. Each difference is its
 * own element; past {@link IN_WORDS_MAX}, "Show all" lists the rest in the card.
 */
function InWords({ item }: { item: ChangeItem }) {
  const w = item.change.inWords;
  const [all, setAll] = useState(false);
  // "Show all" goes away when pressed: keyboard focus moves to the first piece it brought in, not to the page.
  const firstMore = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (all) firstMore.current?.focus();
  }, [all]);
  if (!w) return null;
  if (w.places === 0) {
    return (
      <div className="text-faint" data-testid="card-in-words">
        Against the baseline: the same text.
      </div>
    );
  }
  const shown = all ? w.pieces : w.pieces.slice(0, IN_WORDS_MAX);
  return (
    <div className="break-words text-faint" data-testid="card-in-words">
      {w.places > shown.length ? `Differs from the baseline in ${w.places} places; the first ${shown.length}:` : w.places > IN_WORDS_MAX ? `Differs from the baseline in ${w.places} places:` : "Against the baseline:"}
      {shown.map((p, i) => (
        <div key={i} className="mt-0.5 pl-2" data-testid="in-words-piece" ref={all && i === IN_WORDS_MAX ? firstMore : undefined} tabIndex={all && i === IN_WORDS_MAX ? -1 : undefined}>
          {p.old && p.new ? (
            <>
              replaces <PieceText text={p.old} removed /> with <PieceText text={p.new} removed={false} />
            </>
          ) : p.old ? (
            <>
              removes <PieceText text={p.old} removed />
            </>
          ) : (
            <>
              adds <PieceText text={p.new} removed={false} />
            </>
          )}
        </div>
      ))}
      {w.pieces.length > shown.length && (
        <button type="button" className="am-btn mt-1 !h-6" data-testid="in-words-all" aria-expanded={false} aria-label={`Show all ${w.places} differences`} onClick={stop(() => setAll(true))}>
          Show all {w.places}
        </button>
      )}
    </div>
  );
}

function AcceptButton({ doc, item, selected }: { doc: Doc; item: ChangeItem; selected: boolean }) {
  const along = usePartnerTags(doc, item);
  const joint = useJoint(doc, item);
  return (
    <>
      <button type="button" className={`am-btn !h-7 ${selected ? "am-btn-primary" : ""}`} data-testid="change-accept" aria-label={`Accept ${andList([item.tag, ...along])}`} aria-keyshortcuts={selected ? "Meta+Alt+A" : undefined} onClick={stop(() => accept(doc.id, item.change.id))}>
        {along.length ? `Accept ${andList([item.tag, ...along])}` : "Accept"}
        {selected && <kbd className="am-kbd">{formatKey(mainKey("change_accept"))}</kbd>}
      </button>
      {joint.ids.length > 0 && (
        <button type="button" className="am-btn !h-7" data-testid="change-accept-joint" title="Accepting this change alone would leave half a footnote: these together keep it whole" onClick={stop(() => acceptTogether(doc.id, [item.change.id, ...joint.ids]))}>
          {`Accept ${andList([item.tag, ...along, ...joint.tags])}`}
        </button>
      )}
    </>
  );
}

function RejectButton({ doc, item, audit }: { doc: Doc; item: ChangeItem; audit: boolean }) {
  const along = usePartnerTags(doc, item);
  return (
    <button type="button" className="am-btn !h-7" data-testid="change-reject" aria-label={`Reject ${andList([item.tag, ...along])}`} title={audit ? "Reject: reverts the text and commits it when the file matches the last commit" : "Reject: put the earlier text back"} onClick={stop(() => void reject(doc.id, item.change.id))}>
      {along.length ? `Reject ${andList([item.tag, ...along])}` : "Reject"}
    </button>
  );
}

const InBanner = () => (
  <span className="text-faint" data-testid="card-in-banner" title={DECIDE_IN_BANNER}>
    Approve or revert in the notice above
  </span>
);

/** What the selected card (or row) adds: the reason, the audit's note, related items, the question. */
function Expanded({ doc, item }: { doc: Doc; item: ChangeItem }) {
  const audit = useReview((s) => s.byDoc[doc.id]?.audit ?? null);
  const why = useReason(doc, item);
  const rejectReason = useRejectReason((s) => s.byDoc[doc.id] ?? "");
  const folder = useFolder((s) => s.folder);
  const path = doc.path!;
  // This occurrence's thread: two changes with the same text each have their own.
  const key = changeKeyOf(path, item.entry);
  const turns = useThread(key);
  const about = () =>
    changeAttachment({
      tag: item.tag,
      uid: item.entry.uid,
      path,
      shown: relativeTo(folder, path),
      who: LETTER_WORDS[item.entry.letter],
      what: verbOf(item.change) === "changed" ? "changed spacing" : `${verbOf(item.change)} text`,
      line: lineOf(doc.text, item.from),
      oldText: item.change.oldText,
      newText: item.change.newText,
      reason: why,
    });
  return (
    <>
      {why && (
        <div className="break-words" data-testid="agent-reason" title="The agent's reason for this change">
          {why}
        </div>
      )}
      {audit && (
        <>
          <div className="text-faint">Reject reverts the text and commits the revert.</div>
          <input
            value={rejectReason}
            onChange={(e) => setRejectReason(doc.id, e.target.value)}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) void reject(doc.id, item.change.id);
            }}
            placeholder="Reason for rejecting (optional)"
            aria-label={`Reason for rejecting ${item.tag}`}
            data-testid="change-reason"
            title="Goes into the commit message: Rejected in AMark: <reason>"
            className="w-full rounded-md border border-control bg-bg px-2 py-1 outline-none focus:border-accent"
          />
        </>
      )}
      <RelatedLine doc={doc} item={item} />
      <Thread turns={turns} />
      <AskField label={`Ask about ${item.tag}`} about={about} />
    </>
  );
}

const words = (item: ChangeItem) => {
  const c = item.change;
  const clip = (s: string) => (s.length > 120 ? `${s.slice(0, 120)}…` : s).replace(/\s+/g, " ").trim();
  return [c.oldText.trim() && `removed “${clip(c.oldText)}”`, c.newText.trim() && `added “${clip(c.newText)}”`].filter(Boolean).join(", ") || "line breaks or spacing";
};

export interface CardProps {
  doc: Doc;
  selected: boolean;
  /** Narrow margin: only the selected card says more than its title. */
  narrow: boolean;
  /** Source view: cards say which line they stand at. */
  line: boolean;
}

export function ChangeCard({ doc, item, selected, narrow, line, block, brief }: CardProps & { item: ChangeItem; block?: Block; /** Cards stand close here: one line until selected. */ brief?: boolean }) {
  const audit = useReview((s) => s.byDoc[doc.id]?.audit ?? null);
  const inBanner = useInBanner(doc, item);
  const title = changeTitle(item.change, block);
  const compact = narrow && !selected;
  const buttons = !inBanner && !compact;
  // The Source view's cards (board A12), and cards that stand close, are one line until selected,
  // with a tick and a cross.
  const icons = (line || brief) && !selected;
  const partners = usePartnerTags(doc, item);
  return (
    <div
      className={`am-card flex flex-col gap-1.5 px-2.5 py-2 text-[12px] ${selected ? "am-card-on" : ""}`}
      data-item={item.id}
      data-testid="change-card"
      data-selected={selected || undefined}
      role="group"
      aria-label={`${itemName(item)}. ${title}: ${words(item)}`}
      onClick={() => select(doc, item)}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        {line && <LineNumber doc={doc} pos={item.from} />}
        <CardTag doc={doc} item={item} selected={selected} />
        <span className="min-w-0 font-semibold" data-testid="card-title">
          {title}
        </span>
        <span className="flex-1" />
        {buttons && icons && <TickCross doc={doc} item={item} />}
        {buttons && !icons && (
          <>
            <AcceptButton doc={doc} item={item} selected={selected} />
            <RejectButton doc={doc} item={item} audit={!!audit} />
          </>
        )}
      </div>
      {inBanner && !compact && <InBanner />}
      <PartnerLine tags={partners} />
      <JointLine doc={doc} item={item} />
      <InWords item={item} />
      <Outside item={item} audit={!!audit} />
      {!compact && (selected || !brief) && <Byline item={item} audit={audit} />}
      {selected && <Expanded doc={doc} item={item} />}
    </div>
  );
}

function TickCross({ doc, item }: { doc: Doc; item: ChangeItem }) {
  const both = andList([item.tag, ...usePartnerTags(doc, item)]);
  return (
    <>
      <button type="button" className="am-btn am-btn-icon !h-7" data-testid="change-accept" aria-label={`Accept ${both}`} title={`Accept ${both}`} onClick={stop(() => accept(doc.id, item.change.id))}>
        <Icon name="check" size={14} />
      </button>
      <button type="button" className="am-btn am-btn-icon !h-7" data-testid="change-reject" aria-label={`Reject ${both}`} title={`Reject ${both}`} onClick={stop(() => void reject(doc.id, item.change.id))}>
        <Icon name="close" size={14} />
      </button>
    </>
  );
}

function StackRow({ doc, item, selected, line, block }: CardProps & { item: ChangeItem; block?: Block }) {
  const audit = useReview((s) => s.byDoc[doc.id]?.audit ?? null);
  const inBanner = useInBanner(doc, item);
  const title = changeTitle(item.change, block);
  const partners = usePartnerTags(doc, item);
  return (
    <li
      className={`flex flex-col gap-1.5 rounded-md ${selected ? "border-l-2 border-accent bg-selected px-2 py-1.5" : "px-0.5"}`}
      data-item={item.id}
      data-testid="stack-row"
      data-selected={selected || undefined}
      aria-label={`${itemName(item)}. ${title}: ${words(item)}`}
      onClick={stop(() => select(doc, item))}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        {line && <LineNumber doc={doc} pos={item.from} />}
        <CardTag doc={doc} item={item} selected={selected} />
        <span className="min-w-0 flex-1" data-testid="card-title">
          {title}
        </span>
        {!selected && !inBanner && <TickCross doc={doc} item={item} />}
      </div>
      {selected && !inBanner && (
        <div className="flex gap-1.5">
          <AcceptButton doc={doc} item={item} selected />
          <RejectButton doc={doc} item={item} audit={!!audit} />
        </div>
      )}
      {inBanner && <InBanner />}
      <PartnerLine tags={partners} />
      <Outside item={item} audit={!!audit} />
      {selected && <InWords item={item} />}
      {selected && <Byline item={item} audit={audit} />}
      {selected && <Expanded doc={doc} item={item} />}
    </li>
  );
}

/** Several items of one place in one card: a stack of a block's changes, or what shares a line. */
export function GroupCard({
  doc,
  name,
  note,
  changes,
  others,
  selectedId,
  narrow,
  line,
  blockStack,
}: Omit<CardProps, "selected"> & {
  name: ReactNode;
  note: string;
  changes: ChangeItem[];
  /** Rows of other kinds (comments that share the place). */
  others?: ReactNode;
  selectedId: string | null;
  /** Three or more changes of one block: "Accept block". */
  blockStack: boolean;
}) {
  const blocks = blocksOf(doc.text);
  const selected = changes.some((c) => c.id === selectedId);
  const along = useTakenAlong(doc, changes);
  const inBanner = useProposals((s) => s.status[doc.path ?? ""]?.state === "unapproved") && changes.some((c) => hasOutsideText(c.change));
  return (
    <div className={`am-card flex flex-col gap-1.5 px-2.5 py-2 text-[12px] ${selected ? "!border-2 !border-accent" : ""}`} data-testid="stack-card" role="group" aria-label={`${typeof name === "string" ? name : "Changes"}, ${note}`}>
      <div className="flex flex-wrap items-baseline gap-1.5">
        <span className="min-w-0 font-semibold" data-testid="stack-name">
          {name}
        </span>
        <span className="text-faint">{note}</span>
      </div>
      {changes.length > 1 && !inBanner && (
        <button
          type="button"
          className="am-btn am-btn-primary !h-7 self-start"
          data-testid="accept-block"
          title={along.length ? `Also accepts ${andList(along)}: the other half of a footnote in these changes` : undefined}
          onClick={stop(() => acceptStack(doc.id, changes.map((c) => c.change.id), typeof name === "string" ? name : "these lines"))}
        >
          {blockStack ? "Accept block" : `Accept ${changes.length} changes`}
          {along.length ? ` with ${andList(along)}` : ""}
        </button>
      )}
      <ul className="flex flex-col gap-1.5 border-t border-line pt-1.5">
        {changes.map((c) => (
          <StackRow key={c.id} doc={doc} item={c} selected={selectedId === c.id} narrow={narrow} line={line && !blockStack} block={blocks[blockIndex(blocks, c.from)]} />
        ))}
        {others}
      </ul>
    </div>
  );
}
