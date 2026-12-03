/**
 * Audit mode (M5a), the live part: keeps the git state of audit files fresh (window focus, file
 * events, HEAD moving), follows mode changes, and runs the audit-specific actions of the Review
 * tab (mark reviewed, reject as a commit). The tracking itself starts in `service.ts` (`track`).
 */
import { errorMessage, reviewIpc } from "../../lib/ipc";
import { flushEditors } from "../editor/formatCommands";
import { contentHash } from "../../lib/hash";
import { useDocuments, type Doc } from "../../stores/documents";
import { useUi } from "../../stores/ui";
import { modeOf, scheduleAuditSummary, usePolicy } from "../policy/store";
import { auditIpc } from "../policy/ipc";
import { auditInfoFrom, commitRejectBlocker, replayLanes, shortHash } from "./audit";
import { rejectMany } from "./changes";
import { checkSeen, decisionSet } from "./footnotes";
import { applyTextChange, isCommitLane, type Lanes } from "./lanes";
import { merge3 } from "./merge3";
import { applyRejection, auditProblemOf, noteLeftBehind, headMovedUnderReview, movePointerToHead, onFileChanged, persistBaseline, pointerMoved, recompute, rejectExact } from "./service";
import { noteDecided } from "./session";
import { getReview, patchReview, useReview, type DocReview } from "./store";

const doc = (docId: string): Doc | undefined => useDocuments.getState().docs.find((d) => d.id === docId);

/** Text the review replays up to: the file on disk, then what is typed but unsaved on top. */
function lanesFor(st: Parameters<typeof replayLanes>[0], d: Doc): Lanes {
  let lanes = replayLanes(st, d.savedText);
  if (d.text !== d.savedText) lanes = applyTextChange(lanes, d.savedText, d.text, "app");
  return lanes;
}

/**
 * Re-reads the git state of an audit file. `keep`: the baseline stays (accepted changes survive);
 * `pointer`: the baseline becomes the file at the reviewed commit. A pointer that moved under us
 * always resets the baseline.
 */
export async function refreshAudit(docId: string, baseline: "keep" | "pointer" = "keep"): Promise<void> {
  const r = getReview(docId);
  const d = doc(docId);
  if (!r?.loaded || !d || d.kind !== "file" || !d.path) return;
  try {
    const st = await auditIpc.state(d.path);
    const cur = getReview(docId);
    const now = doc(docId);
    if (!cur || !now) return;
    const audit = auditInfoFrom(st);
    if (!audit) {
      patchReview(docId, { audit: null, auditProblem: null });
      return;
    }
    const resetBaseline = baseline === "pointer" || !cur.audit || cur.audit.reviewed !== audit.reviewed;
    // The durable pointer is elsewhere than the one this review was built on: older Undo offers are void (F5-3).
    if (cur.audit && cur.audit.reviewed !== audit.reviewed) pointerMoved(docId);
    if (st.reset) useUi.getState().notify("The commit you had reviewed up to is gone from this repository; the review starts again at HEAD.", undefined, { keep: true });
    patchReview(docId, {
      audit,
      auditProblem: null,
      lanes: lanesFor(st, now),
      ...(resetBaseline ? { baseline: st.reviewed_text, origin: { kind: "audit", ref: audit.reviewed, label: shortHash(audit.reviewed) } } : {}),
    });
    if (resetBaseline) persistBaseline(docId);
    recompute(docId);
  } catch (e) {
    patchReview(docId, { auditProblem: auditProblemOf(e) });
  }
}

/**
 * "Mark reviewed up to HEAD": the pointer moves; changes still in the working tree stay pending.
 * What was already accepted and is not committed yet (an accepted proposal, an accepted uncommitted
 * change) stays accepted: the new baseline is the file at HEAD with those acceptances folded in
 * (N2-01), as when the pointer moves because nothing is left to review.
 */
export async function markReviewed(docId: string): Promise<boolean> {
  flushEditors(docId);
  const r = getReview(docId);
  if (!r?.audit) throw new Error("This file is not in audit mode.");
  const before = { reviewedText: r.audit.reviewedText, baseline: r.baseline };
  let head: string | null;
  try {
    // Only up to the HEAD this review shows: a commit that landed meanwhile has not been seen (F5-2).
    head = await auditIpc.markReviewed(r.path, r.audit.head);
  } catch (e) {
    if (await headMovedUnderReview(docId, e)) return false;
    throw e;
  }
  if (!head) throw new Error("This repository has no commits yet.");
  pointerMoved(docId);
  await refreshAudit(docId, "pointer");
  const now = getReview(docId);
  if (now?.audit && before.baseline !== before.reviewedText) {
    const folded = merge3(before.reviewedText, before.baseline, now.baseline);
    if (folded.ok && folded.text !== now.baseline) {
      patchReview(docId, { baseline: folded.text });
      persistBaseline(docId);
      recompute(docId);
    }
  }
  scheduleAuditSummary(100);
  return true;
}

function setSavedText(docId: string, text: string): void {
  useDocuments.setState((s) => ({ docs: s.docs.map((x) => (x.id === docId ? { ...x, savedText: text } : x)) }));
}

export interface RejectOutcome {
  /** Short hash of the rejection commit, `null` when the revert stayed uncommitted. */
  committed: string | null;
  /** Why it stayed uncommitted. */
  why?: string;
  count: number;
}

/**
 * Reject one change (or all of them) of an audit file. When the file on disk equals HEAD the reverted
 * text is written and committed alone as `Rejected in AMark: <reason>`; in every other case it is the
 * ordinary uncommitted revert in the editor, and `why` says what prevented the commit.
 */
export async function rejectAudit(docId: string, target: string | "all" | readonly string[], reason: string, seen?: readonly string[]): Promise<RejectOutcome> {
  flushEditors(docId);
  recompute(docId);
  const r = getReview(docId);
  const d = doc(docId);
  if (!r?.loaded || !d) throw new Error("This document is not tracked for review yet.");
  // A list: the changes a confirmation showed (already resolved to the current ids); every one must still be there.
  const many = typeof target !== "string";
  const chosen = target === "all" ? r.changes : many ? r.changes.filter((c) => target.includes(c.id)) : r.changes.filter((c) => c.id === target);
  if (many && chosen.length !== target.length) throw new Error("The changes moved while you were deciding. Nothing was rejected. Look at the list again.");
  if (chosen.length === 0) throw new Error(target === "all" ? "Nothing to reject." : `Change ${String(target)} is not in the current list: the changes moved. Look at the list again.`);
  // The whole decision, once: what was chosen and the other halves of its footnotes. The commit, the
  // fallback, the ledger and the count all use this set, and it must be the set that was shown.
  const picked = decisionSet(r.changes, chosen);
  checkSeen(picked, seen);
  noteLeftBehind("reject", docId, picked);
  // Nothing left to review once this is decided: the mark moves, as when the last change is accepted (N2-04).
  const settle = async () => {
    const now = getReview(docId);
    if (now?.audit && now.changes.length === 0) await movePointerToHead(docId);
  };
  // The editor-only revert, also after the commit was refused (an await later): exactly the picked
  // set, each change as it was picked; never what was typed meanwhile (round 3, item 6). The count
  // is what was rejected.
  const uncommitted = async (why: string): Promise<RejectOutcome> => {
    const count = rejectExact(docId, picked, r.changes);
    if (count === 0) return { committed: null, why: `${why}; and the changes changed meanwhile, so nothing was rejected. Look at the list again`, count: 0 };
    await settle();
    return { committed: null, why, count };
  };
  const blocker = r.audit ? commitRejectBlocker(r.audit, d.text, d.savedText) : "this file is not in audit mode";
  if (blocker) return uncommitted(blocker);
  const before = d.text;
  const next = rejectMany(before, picked);
  try {
    const res = await auditIpc.rejectCommit(r.path, next, reason, r.audit!.head, contentHash(d.savedText));
    noteDecided(docId, picked.map((c) => c.id));
    // The file now holds `next` and the commit has it: move the editor to it (keeping what was typed meanwhile).
    const now = doc(docId);
    if (now && now.text === before) {
      setSavedText(docId, next);
      applyRejection(docId, picked);
    } else {
      await onFileChanged({ path: r.path, kind: "modified", content: next });
    }
    await refreshAudit(docId, "keep");
    await settle();
    scheduleAuditSummary(300);
    return { committed: res.short, count: picked.length };
  } catch (e) {
    const msg = errorMessage(e);
    if (STALE_CARD.test(msg)) {
      // HEAD or the file moved under the card: nothing was written, and the list the user clicked in is out of date.
      await refreshAudit(docId, "keep");
      return { committed: null, why: msg, count: 0 };
    }
    return uncommitted(msg);
  }
}

/** The backend's refusal when the card no longer matches HEAD or the file (see `audit_reject_commit`). */
const STALE_CARD = /since this card was drawn/;

// ---- live updates ----

let timers = new Map<string, ReturnType<typeof setTimeout>>();

function scheduleRefresh(docId: string, ms = 350): void {
  const t = timers.get(docId);
  if (t) clearTimeout(t);
  timers.set(
    docId,
    setTimeout(() => {
      timers.delete(docId);
      void refreshAudit(docId, "keep");
    }, ms),
  );
}

const auditDocs = (): DocReview[] => Object.values(useReview.getState().byDoc).filter((r) => r.loaded && r.audit);

/** Standard lanes for text that came from commits: it arrived from outside the editor. */
function leaveAuditLanes(l: Lanes): Lanes {
  return { runs: l.runs.map((x) => (isCommitLane(x.lane) ? { ...x, lane: "incoming" as const } : x)), tombs: l.tombs.map((x) => (isCommitLane(x.lane) ? { ...x, lane: "incoming" as const } : x)) };
}

function onModeChange(docId: string, now: boolean): void {
  const r = getReview(docId);
  if (!r?.loaded) return;
  if (now && !r.audit) {
    void refreshAudit(docId, "pointer");
  } else if (!now && (r.audit || r.auditProblem)) {
    // Leaving audit mode: the baseline stays what it was (the reviewed commit's text plus what was accepted).
    const a = r.audit;
    patchReview(docId, {
      audit: null,
      auditProblem: null,
      lanes: leaveAuditLanes(r.lanes),
      ...(a ? { origin: { kind: "git", ref: a.reviewed, label: shortHash(a.reviewed) } } : {}),
    });
    persistBaseline(docId);
    recompute(docId);
  }
}

export function startAudit(): () => void {
  (window as unknown as { __amarkAudit?: unknown }).__amarkAudit = { refreshAudit, markReviewed, rejectAudit };
  // Mode changes (the user picked another mode, the policy file or front matter changed).
  const wasAudit = new Map<string, boolean>();
  const unPolicy = usePolicy.subscribe(() => {
    for (const d of useDocuments.getState().docs) {
      if (d.kind !== "file" || !d.path) continue;
      const now = modeOf(d.path) === "audit";
      const before = wasAudit.get(d.path);
      wasAudit.set(d.path, now);
      if (before !== undefined && before !== now) onModeChange(d.id, now);
    }
  });
  // Another program (an agent) wrote the file or committed: the attribution moves.
  let offFile: (() => void) | undefined;
  void reviewIpc.onFileChanged((e) => {
    const d = useDocuments.getState().docs.find((x) => x.path === e.path);
    if (d && getReview(d.id)?.audit) scheduleRefresh(d.id, 700);
    scheduleAuditSummary();
  }).then((un) => {
    offFile = un;
  });
  const onFocus = () => {
    for (const r of auditDocs()) scheduleRefresh(r.docId, 100);
    scheduleAuditSummary(200);
  };
  window.addEventListener("focus", onFocus);
  // Commits made while the window has focus (an agent working in a terminal): a cheap HEAD check.
  const poll = setInterval(() => {
    if (!document.hasFocus()) return;
    for (const r of auditDocs()) {
      void auditIpc.head(r.path).then(
        (h) => {
          const cur = getReview(r.docId);
          if (cur?.audit && h.head && (h.head !== cur.audit.head || h.reviewed !== cur.audit.reviewed)) {
            scheduleRefresh(r.docId, 50);
            scheduleAuditSummary(200);
          }
        },
        () => undefined,
      );
    }
  }, 4000);
  // Saved text moved (our own autosave of typing): uncommitted attribution follows.
  const saved = new Map<string, string>();
  const unDocs = useDocuments.subscribe((s) => {
    for (const d of s.docs) {
      if (saved.get(d.id) !== d.savedText) {
        const had = saved.has(d.id);
        saved.set(d.id, d.savedText);
        if (had && getReview(d.id)?.audit) scheduleRefresh(d.id, 900);
      }
    }
  });
  return () => {
    unPolicy();
    unDocs();
    offFile?.();
    window.removeEventListener("focus", onFocus);
    clearInterval(poll);
    for (const t of timers.values()) clearTimeout(t);
    timers = new Map();
  };
}
