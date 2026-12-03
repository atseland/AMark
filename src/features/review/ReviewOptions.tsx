/**
 * Review options (board A19), under the review bar's baseline button: what the review compares with,
 * how big a change is, what the margin shows, and Reject all.
 */
import { create } from "zustand";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { formatKey, mainKey } from "../../app/keymap";
import { errorMessage, reviewIpc, type SnapshotMeta } from "../../lib/ipc";
import type { Doc } from "../../stores/documents";
import { useSettings } from "../../stores/settings";
import { useUi } from "../../stores/ui";
import { useOverlayGuard } from "../browser/overlay";
import { useComments } from "../comments/store";
import { BaselinePicker } from "../git/BaselinePicker";
import { setBaselineInteractive } from "../git/actions";
import { loadCommits, useGit } from "../git/store";
import { useMargin } from "../margin/store";
import { setBaselineFromVersion, versionLabel } from "../versions/store";
import { compareFromNow } from "./decide";
import type { Granularity } from "./changes";
import { FIRST_OPENED } from "./service";
import { useReview, type DocReview } from "./store";

/** What the baseline button says: "vs first opened". */
export function baselineShort(origin: DocReview["origin"]): string {
  switch (origin.kind) {
    case "audit":
      return `vs last reviewed (${origin.label ?? ""})`;
    case "version":
      return origin.label === FIRST_OPENED ? "vs first opened" : `vs “${origin.label ?? origin.ref}”`;
    case "git": {
      const label = origin.label ?? origin.ref ?? "";
      const named = /^(last commit|the commit before)/.exec(label)?.[1];
      return named ? `vs ${named}` : `vs git ${label.split(" · ")[0]}`;
    }
    case "current":
      return "vs a moment you chose";
    default:
      return "vs first opened";
  }
}

type Compare = "first" | "now" | "head" | "before" | "branch" | "version" | null;

export function comparingWith(origin: DocReview["origin"]): Compare {
  if (origin.kind === "file") return "first";
  if (origin.kind === "current") return "now";
  if (origin.kind === "version") return origin.label === FIRST_OPENED ? "first" : "version";
  if (origin.kind === "git") {
    const label = origin.label ?? "";
    return label.startsWith("last commit") ? "head" : label.startsWith("the commit before") ? "before" : "branch";
  }
  return null;
}

function Heading({ children }: { children: ReactNode }) {
  return <h3 className="mt-2 mb-1 font-semibold first:mt-0">{children}</h3>;
}

function Choice({ on, onClick, children, disabled, title, expanded, testId }: { on?: boolean; onClick: () => void; children: ReactNode; disabled?: boolean; title?: string; expanded?: boolean; testId?: string }) {
  return (
    <button type="button" aria-pressed={on} aria-expanded={expanded} disabled={disabled} title={title} data-testid={testId} onClick={onClick}>
      {children}
    </button>
  );
}

/**
 * Review > Review Options… (the menu): the popover of the review bar's baseline button, or, with no
 * review bar on screen (nothing to decide yet), the same popover under the bar that is there.
 */
export const useOptionsAsked = create<{ docId: string | null }>(() => ({ docId: null }));

export function openReviewOptions(docId: string): void {
  const button = document.querySelector<HTMLButtonElement>('[data-testid="review-options-button"]');
  if (button && button.getAttribute("aria-expanded") !== "true") return button.click();
  if (!button) useOptionsAsked.setState({ docId });
}

export function ReviewOptions({ doc, anchor, onClose, onRejectAll }: { doc: Doc; anchor: HTMLElement; onClose: () => void; onRejectAll: (() => void) | null }) {
  const r = useReview((s) => s.byDoc[doc.id]);
  const granularity = useSettings((s) => s.prefs.diff_granularity) ?? "sentence";
  const showChanges = useMargin((s) => s.changes);
  const showResolved = useMargin((s) => s.resolved);
  const showComments = useComments((s) => s.showCards);
  const repo = useGit((s) => (doc.path ? s.commits[doc.path] : undefined));
  const [sub, setSub] = useState<"branch" | "version" | null>(null);
  const [versions, setVersions] = useState<SnapshotMeta[] | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ top: number; right: number }>({ top: 90, right: 12 });
  useOverlayGuard(true);

  useLayoutEffect(() => {
    const a = anchor.getBoundingClientRect();
    setAt({ top: a.bottom + 4, right: Math.max(8, window.innerWidth - a.right) });
    (box.current?.querySelector<HTMLElement>('[aria-pressed="true"]') ?? box.current?.querySelector<HTMLElement>("button"))?.focus();
  }, [anchor]);

  useEffect(() => {
    if (doc.path && !useGit.getState().commits[doc.path]) void loadCommits(doc.path);
    if (doc.path) void Promise.resolve(reviewIpc.snapshotList(doc.path)).then((l) => setVersions(l ?? []), () => setVersions([]));
  }, [doc.path]);

  const close = () => {
    onClose();
    anchor.focus();
  };
  useEffect(() => {
    const away = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!box.current?.contains(t) && !anchor.contains(t)) onClose();
    };
    window.addEventListener("mousedown", away, true);
    return () => window.removeEventListener("mousedown", away, true);
  }, [anchor, onClose]);

  if (!r || !doc.path) return null;
  const now = comparingWith(r.origin);
  const first = versions?.find((v) => v.name === FIRST_OPENED);
  const fail = (e: unknown) => useUi.getState().notify(errorMessage(e), "error");
  const done = (fn: () => void) => () => {
    fn();
    close();
  };
  const toFirst = done(() => {
    if (!first) return;
    void reviewIpc.snapshotGet(first.id).then((s) => setBaselineFromVersion(doc.id, s)).catch(fail);
  });
  const git = (rev: string) => done(() => void setBaselineInteractive(doc.id, rev));
  const noGit = !repo;
  const seg = "am-seg am-seg-grid w-full";

  return createPortal(
    <div
      ref={box}
      role="dialog"
      aria-label="Review options"
      data-testid="review-options"
      className="fixed z-50 max-h-[calc(100vh-120px)] w-[300px] overflow-y-auto rounded-lg border border-line bg-bg p-2.5 text-[12px] shadow-[var(--shadow-pop)]"
      style={at}
      // The keyboard went elsewhere (Tab out is kept in; F6, a menu command, a click): it closes.
      onBlur={(e) => {
        const to = e.relatedTarget as Node | null;
        if (to && !e.currentTarget.contains(to) && !anchor.contains(to)) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          close();
        }
      }}
    >
      <Heading>Compare with</Heading>
      <div className={seg} role="group" aria-label="Compare with">
        <Choice on={now === "first"} testId="compare-first" disabled={now !== "first" && !first} title={now !== "first" && !first ? "The first version of this file was not recorded" : undefined} onClick={now === "first" ? close : toFirst}>
          First opened
        </Choice>
        <Choice on={now === "now"} testId="compare-now" onClick={done(() => compareFromNow(doc.id))}>
          This moment
        </Choice>
        <Choice on={now === "head"} testId="compare-head" disabled={noGit} title={noGit ? "No git history for this file" : undefined} onClick={git("HEAD")}>
          Last commit
        </Choice>
        <Choice on={now === "before"} disabled={noGit} onClick={git("HEAD~1")}>
          The commit before
        </Choice>
        <Choice on={now === "branch"} disabled={noGit} expanded={sub === "branch"} testId="compare-branch" onClick={() => setSub(sub === "branch" ? null : "branch")}>
          Base branch…
        </Choice>
        <Choice on={now === "version"} expanded={sub === "version"} testId="compare-version" onClick={() => setSub(sub === "version" ? null : "version")}>
          A version…
        </Choice>
      </div>
      {sub === "branch" && (
        <div className="mt-1">
          <BaselinePicker docId={doc.id} path={doc.path} onPicked={close} />
        </div>
      )}
      {sub === "version" && (
        <ul className="mt-1 max-h-40 overflow-y-auto rounded border border-line p-1" aria-label="Versions">
          {(versions ?? []).length === 0 && <li className="px-1.5 py-1 text-faint">No saved versions yet.</li>}
          {(versions ?? []).map((v) => (
            <li key={v.id}>
              <button type="button" className="flex w-full justify-between gap-2 rounded px-1.5 py-1 text-left hover:bg-hover" onClick={done(() => void reviewIpc.snapshotGet(v.id).then((s) => setBaselineFromVersion(doc.id, s)).catch(fail))}>
                <span className="min-w-0 truncate">{versionLabel(v)}</span>
                <span className="shrink-0 text-faint">{new Date(v.inserted_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <Heading>A change is</Heading>
      <div className="am-seg" role="group" aria-label="A change is">
        {(["word", "sentence", "block"] as Granularity[]).map((g) => (
          <Choice key={g} on={granularity === g} onClick={() => void useSettings.getState().update({ diff_granularity: g })}>
            {g.charAt(0).toUpperCase() + g.slice(1)}
          </Choice>
        ))}
      </div>
      <Heading>In the margin</Heading>
      <div className="am-seg" role="group" aria-label="In the margin">
        <Choice on={showChanges} testId="margin-show-changes" onClick={() => useMargin.getState().setChanges(!showChanges)}>
          Changes
        </Choice>
        <Choice on={showComments} testId="margin-show-comments" onClick={() => useComments.getState().toggleCards()}>
          Comments <kbd className="am-kbd">{formatKey(mainKey("comment_cards"))}</kbd>
        </Choice>
        <Choice on={showResolved} testId="margin-show-resolved" onClick={() => useMargin.getState().setResolved(!showResolved)}>
          Resolved
        </Choice>
      </div>
      {onRejectAll && (
        <div className="mt-2 border-t border-line pt-2">
          <button type="button" className="am-btn" data-testid="reject-all" onClick={() => (onClose(), onRejectAll())}>
            Reject all…
          </button>
        </div>
      )}
    </div>,
    document.body,
  );
}
