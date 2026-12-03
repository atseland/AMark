import { Fragment, useMemo } from "react";
import { diffText } from "../review/diff";
import { readablePair } from "../sources/readable";

const CONTEXT = 70;
const MAX_HUNKS = 60;

/** The first `n` characters, cut back to the last whitespace so a word is not split. */
function head(text: string, n: number): string {
  const cut = text.slice(0, n);
  const i = cut.search(/\s\S*$/);
  return (i > n / 2 ? cut.slice(0, i) : cut).trimEnd();
}

/** The last `n` characters, starting after a whitespace so a word is not split. */
function tail(text: string, n: number): string {
  const cut = text.slice(-n);
  const m = /\s/.exec(cut);
  return (m && m.index < n / 2 ? cut.slice(m.index + 1) : cut).trimStart();
}

export type Segment = { kind: "same" | "del" | "ins"; text: string };

/** Word-level diff of `from` -> `to` as segments, with long unchanged stretches shortened to their edges. */
export function diffSegments(from: string, to: string): Segment[] {
  const hunks = diffText(from, to);
  const out: Segment[] = [];
  let pos = 0;
  const same = (text: string, first: boolean, last: boolean) => {
    if (!text) return;
    if (first && text.length > CONTEXT) out.push({ kind: "same", text: "… " + tail(text, CONTEXT) });
    else if (last && text.length > CONTEXT) out.push({ kind: "same", text: head(text, CONTEXT) + " …" });
    else if (!first && !last && text.length > CONTEXT * 2 + 10) out.push({ kind: "same", text: head(text, CONTEXT) + " … " + tail(text, CONTEXT) });
    else out.push({ kind: "same", text });
  };
  hunks.slice(0, MAX_HUNKS).forEach((h, i) => {
    same(from.slice(pos, h.aFrom), i === 0, false);
    if (h.aTo > h.aFrom) out.push({ kind: "del", text: from.slice(h.aFrom, h.aTo) });
    if (h.bTo > h.bFrom) out.push({ kind: "ins", text: to.slice(h.bFrom, h.bTo) });
    pos = h.aTo;
  });
  if (hunks.length > MAX_HUNKS) out.push({ kind: "same", text: ` … ${hunks.length - MAX_HUNKS} more change${hunks.length - MAX_HUNKS === 1 ? "" : "s"}` });
  else same(from.slice(pos), hunks.length === 0, true);
  return out;
}

interface Props {
  from: string;
  to: string;
  /** The colour of what is added: the agent's (a proposal) or "outside AMark" (the file on disk). */
  tone?: "agent" | "incoming";
  className?: string;
  testId?: string;
}

/** Struck-through old text and highlighted new text, like the review cards; citations shown readably. */
export function DiffView({ from, to, tone = "agent", className = "", testId = "proposal-diff" }: Props) {
  const segs = useMemo(() => diffSegments(...readablePair(from, to)), [from, to]);
  if (!segs.some((s) => s.kind !== "same")) {
    return (
      <div className="text-[12px] text-faint" data-testid={testId}>
        {from === to ? "No difference." : "Only citation details that are not shown here differ."}
      </div>
    );
  }
  return (
    <div className={`rounded border border-line bg-bg p-2 text-[12.5px] leading-snug break-words whitespace-pre-wrap ${className}`} data-testid={testId}>
      {segs.map((s, i) =>
        s.kind === "del" ? (
          <del key={i} className="am-del">
            {s.text}
          </del>
        ) : s.kind === "ins" ? (
          <Fragment key={i}>
            {/* Removed and added words would otherwise touch ("t̶w̶o̶one"). The arrow is drawn by CSS, so it is
                never part of the text. */}
            {segs[i - 1]?.kind === "del" && <span aria-hidden className="am-then" data-testid="diff-then" />}
            <ins className={`am-ins am-ins-${tone} no-underline`}>{s.text}</ins>
          </Fragment>
        ) : (
          <span key={i} className="text-muted">
            {s.text}
          </span>
        ),
      )}
    </div>
  );
}
