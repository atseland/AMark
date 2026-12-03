/**
 * What the user's review controls do (the margin, the change bar and the shortcuts all come here, so
 * that one label has one outcome): rejecting goes through `rejectAudit` for audit files, bulk actions
 * say what they did and offer Undo where it can be offered.
 */
import { create } from "zustand";
import { errorMessage } from "../../lib/ipc";
import { useUi } from "../../stores/ui";
import { rejectAudit, type RejectOutcome } from "./auditService";
import { refreshStatus, useProposals } from "../proposals/store";
import type { Change } from "./changes";
import { decisionPrint, decisionSet } from "./footnotes";
import {
  acceptAll,
  acceptChange,
  acceptSome,
  currentChangeId,
  currentChangeIds,
  decisionOf,
  hasOutsideText,
  rejectAll,
  rejectChange,
  rejectSome,
  restoreBaseline,
  recordPrint,
  restoreReverted,
  reviewMoment,
  seenPrints,
  setBaseline,
  takeLeftBehind,
} from "./service";
import { tagFor } from "./session";
import { getReview } from "./store";
import { offerUndo } from "./undo";

const notify = (m: string, kind?: "error", keep?: boolean) => useUi.getState().notify(m, kind, { keep });
const fail = (e: unknown, _docId?: string) => notify(errorMessage(e), "error");

/**
 * `msg` and what the decision left of a footnote ("[^x] now has no definition"), said after it: a
 * decision is never refused for a footnote half (round 4).
 */
function withLeft(docId: string, msg: string): string {
  const w = takeLeftBehind(docId);
  if (!w.length) return msg;
  const text = w.join("; ");
  return `${/[.!?]$/.test(msg) ? msg : `${msg}.`} ${text[0]!.toUpperCase()}${text.slice(1)}.`;
}
export const changeWord = (n: number) => `${n} change${n === 1 ? "" : "s"}`;

/** "A1", "A1 and A7", "A1, A3 and A7". */
export const andList = (xs: readonly string[]) => (xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

/**
 * What an agent's accept_change / reject_change did, by change id: the change, and the changes that
 * were decided with it because they hold the other half of a footnote it adds.
 */
export function decisionReply(verb: string, ids: readonly string[]): string {
  const [first, ...rest] = ids;
  if (!rest.length) return `${verb} ${first ?? ""}`;
  return `${verb} ${andList(ids)} (${andList(rest)} ${rest.length === 1 ? "holds" : "hold"} the other half of a footnote ${first} adds; they are decided together)`;
}

/** The tags of a decision on `changeId`: its own first, then those of the changes decided with it. */
function decisionTags(docId: string, changeId: string): string[] | null {
  const set = decisionOf(docId, [changeId]);
  const ids = [changeId, ...set.map((c) => c.id).filter((id) => id !== changeId)];
  const tags = ids.map((id) => tagFor(docId, id));
  return tags.every((t): t is string => !!t) ? tags : null;
}

/** What a set decision took along that was not among `ids` (other halves of footnotes), as words. */
function takenAlong(docId: string, ids: readonly string[]): string {
  const extra = decisionOf(docId, ids).filter((c) => !ids.includes(c.id));
  if (!extra.length) return "";
  const tags = extra.map((c) => tagFor(docId, c.id) ?? "a change");
  return `, with ${andList(tags)} (the other half of a footnote)`;
}

/** The reason typed for a rejection in audit mode, shared by the margin and the change bar. */
export const useRejectReason = create<{ byDoc: Record<string, string> }>(() => ({ byDoc: {} }));
export const setRejectReason = (docId: string, reason: string) => useRejectReason.setState((s) => ({ byDoc: { ...s.byDoc, [docId]: reason } }));

/** `what`: the changes named, when the rejection took another along ("A1 with A7 (…)"). */
export function outcomeText(o: RejectOutcome, what?: string): string {
  const n = what ?? changeWord(o.count);
  if (o.committed) return `Rejected ${n} and committed it (${o.committed}).`;
  if (o.count === 0) return `Nothing was rejected: ${o.why}`;
  return `Rejected ${n} in the editor only, not committed: ${o.why}.`;
}

/** One change and the footnote halves that go with it, as words; `undefined` when it goes alone. */
function withHalves(tags: string[] | null): string | undefined {
  if (!tags || tags.length < 2) return undefined;
  return `${tags[0]} with ${andList(tags.slice(1))} (the other half of its footnote)`;
}

/** What the review list says instead of Accept / Reject for outside text that is not approved. */
export const DECIDE_IN_BANNER = "This text came from outside AMark and is not approved: use “Approve this text” or “Revert to approved” in the banner above the document.";

/**
 * Outside text in a file whose approved text it is not (`propose` / `comment`, the "not approved"
 * banner is up) is decided in that banner, not in the review list: Accept here would only move the
 * review baseline and leave the file unapproved, Reject would revert to the review baseline instead
 * of the approved text (N2-09). With `c`: is this change such text; without: is any listed change.
 * Approve in the banner accepts the outside text in the review as well (`acceptOutside`); Revert to
 * approved puts the approved text back, which takes the outside text out of the list.
 */
export function needsApproval(docId: string, c?: Change): boolean {
  const r = getReview(docId);
  if (!r || useProposals.getState().status[r.path]?.state !== "unapproved") return false;
  return c ? hasOutsideText(c) : r.changes.some(hasOutsideText);
}

/** Said when the approval state could not be looked up: an agent's accept is refused then (fail closed). */
export const APPROVAL_UNKNOWN = "The approval state of this file could not be checked, and it has text written outside AMark; accepting is refused. Try again in a moment.";

/**
 * `needsApproval` for callers that are not the user (the agent bridge, F5-4): the cached approval
 * state can lag behind an outside write, so when outside text is listed the state is looked up
 * again before deciding. A failed lookup refuses (throws `APPROVAL_UNKNOWN`).
 */
export async function needsApprovalFresh(docId: string, c?: Change): Promise<boolean> {
  const r = getReview(docId);
  if (!r || !r.changes.some(hasOutsideText)) return false;
  const cached = needsApproval(docId, c);
  const st = await refreshStatus(r.path);
  if (!st) throw new Error(APPROVAL_UNKNOWN);
  const outside = c ? hasOutsideText(c) : true;
  // Any mode: the agent is refused whenever the backend has the file as not approved (the user can still decide).
  return cached || (outside && st.state === "unapproved");
}

function heldForBanner(docId: string, target: string | "all"): boolean {
  const r = getReview(docId);
  const c = target === "all" ? undefined : r?.changes.find((x) => x.id === target);
  if (target !== "all" && !c) return false; // a stale id is refused by the service with its own message
  if (!needsApproval(docId, c)) return false;
  notify(target === "all" ? `Some changes came from outside AMark and are not approved. Approve or revert them in the banner above the document first.` : DECIDE_IN_BANNER, "error");
  return true;
}

/**
 * Accepts one change and offers Undo (N2-03). In audit mode the last accepted change moves the
 * reviewed mark, which cannot be moved back, so that one gets no Undo.
 */
/** Said when the change a user decides about was edited (or decided) after it was shown. */
export function movedWords(tag: string | null): string {
  return `${tag ?? "This change"} changed while you were deciding, or AMark can no longer confirm where it is in the file. Nothing was decided. Look at it again, then decide.`;
}

/** Said after a bulk decision when some of what was shown could not be confirmed (and stays to review). */
const leftWords = (n: number) => (n ? ` ${changeWord(n)} changed while you were deciding and ${n === 1 ? "is" : "are"} still to review.` : "");

/**
 * The changes the user saw (`shownIds`, in the list `listed` as it was shown: a confirmation keeps it
 * from when it opened) as they are numbered now, and the tags of those that could not be confirmed.
 * A change counts only when it and every change its decision takes, as shown, are still there as
 * shown; `seen` holds the prints of that set as shown, so a decision is refused when what it would
 * take now differs (round 4, item 3). Changes that arrived after the list was shown are not among them.
 */
function followShown(docId: string, shownIds: readonly string[], listed: readonly Change[] = getReview(docId)?.changes ?? []): { ids: string[]; moved: (string | null)[]; seen: string[] } {
  const tags = shownIds.map((id) => tagFor(docId, id));
  const byId = new Map(listed.map((c) => [c.id, c]));
  const wanted = decisionSet(
    listed,
    listed.filter((c) => shownIds.includes(c.id)),
  );
  const now = currentChangeIds(
    docId,
    wanted.map((c) => c.id),
    wanted,
  );
  const nowOf = new Map(wanted.map((c, i) => [c.id, now[i] ?? null]));
  const keep = shownIds.filter((id) => byId.has(id) && decisionSet(listed, [byId.get(id)!]).every((x) => !!nowOf.get(x.id)));
  const seen = decisionSet(
    listed,
    listed.filter((c) => keep.includes(c.id)),
  ).map(decisionPrint);
  return { ids: keep.map((id) => nowOf.get(id)!), moved: tags.filter((_, i) => !keep.includes(shownIds[i]!)), seen };
}

/** `currentChangeId`, telling the user when the change is no longer there as shown. */
function follow(docId: string, changeId: string): string | null {
  const tag = tagFor(docId, changeId);
  const id = currentChangeId(docId, changeId);
  if (!id) notify(movedWords(tag), "error");
  return id;
}

export function accept(docId: string, shownId: string): void {
  try {
    const seen = seenPrints(docId, [shownId]);
    const changeId = follow(docId, shownId);
    if (!changeId) return;
    if (heldForBanner(docId, changeId)) return;
    const was = reviewMoment(docId);
    const tags = decisionTags(docId, changeId);
    const n = acceptChange(docId, changeId, seen).length;
    if (was.audit && getReview(docId)?.changes.length === 0) return;
    const since = recordPrint(docId);
    offerUndo(docId, withLeft(docId, tags ? `Accepted ${andList(tags)}` : `Accepted ${changeWord(n)}.`), () => restoreBaseline(docId, was, since));
  } catch (e) {
    fail(e, docId);
  }
}

/**
 * Accepts `shownIds` together (the card's "Accept A1 and A2" when accepting one alone would leave half
 * a footnote, round 4), with one Undo.
 */
export function acceptTogether(docId: string, shownIds: readonly string[]): void {
  try {
    const tags = shownIds.map((id) => tagFor(docId, id));
    const { ids, moved, seen } = followShown(docId, shownIds);
    if (moved.length) return notify(movedWords(moved[0] ?? null), "error");
    const first = getReview(docId)?.changes.filter((c) => ids.includes(c.id)) ?? [];
    if (first.some((c) => needsApproval(docId, c))) return notify(DECIDE_IN_BANNER, "error");
    const was = reviewMoment(docId);
    const n = acceptSome(docId, ids, seen);
    const named = tags.every((t): t is string => !!t) && n === tags.length ? `Accepted ${andList(tags)}` : `Accepted ${changeWord(n)}.`;
    const since = recordPrint(docId);
    if (!was.audit) offerUndo(docId, withLeft(docId, named), () => restoreBaseline(docId, was, since));
  } catch (e) {
    fail(e, docId);
  }
}

/**
 * Rejects one change or all of them. Audit files: revert and commit where that can be done (the
 * outcome is always said). Others: the text is reverted; "all" offers Undo.
 */
export function reject(docId: string, shown: string | "all", shownIds?: readonly string[], listed?: readonly Change[]): void | Promise<void> {
  try {
    const seen = shown === "all" ? undefined : seenPrints(docId, [shown]);
    const target = shown === "all" ? "all" : follow(docId, shown);
    if (!target) return;
    if (heldForBanner(docId, target)) return;
    // What the confirmation showed is what is reverted (audit or not): resolved once, before anything else.
    const shownNow = target === "all" && shownIds ? followShown(docId, shownIds, listed) : null;
    if (getReview(docId)?.audit) {
      const which = shownNow ? shownNow.ids : target;
      // Named before the rejection: afterwards the changes (and their tags) are gone.
      const named = target !== "all" ? withHalves(decisionTags(docId, target)) : undefined;
      const along = shownNow ? takenAlong(docId, shownNow.ids) : "";
      if (shownNow && shownNow.ids.length === 0) return notify(`Nothing was rejected.${leftWords(shownNow.moved.length)}`, "error");
      return rejectAudit(docId, which, (useRejectReason.getState().byDoc[docId] ?? "").trim(), shownNow ? shownNow.seen : seen).then(
        (o) => {
          // The reason belonged to this rejection, committed or not (N2-07); kept only when nothing was rejected.
          if (o.count > 0) setRejectReason(docId, "");
          // Reverted but not committed is a state the user has to know about: it stays until dismissed.
          const what = o.count === 0 ? undefined : (named ?? (along ? `${changeWord(o.count)}${along}` : undefined));
          notify(withLeft(docId, outcomeText(o, what) + (o.count > 0 && shownNow ? leftWords(shownNow.moved.length) : "")), o.count === 0 ? "error" : undefined, !o.committed && o.count > 0);
        },
        (e) => fail(e, docId),
      );
    }
    if (target !== "all") {
      const before = reviewMoment(docId);
      const tags = decisionTags(docId, target);
      const n = rejectChange(docId, target, seen).length;
      const left = reviewMoment(docId).text;
      const since = recordPrint(docId);
      offerUndo(docId, withLeft(docId, tags ? `Rejected ${andList(tags)}` : `Rejected ${changeWord(n)}.`), () => restoreReverted(docId, before, left, since));
      return;
    }
    // What the bar showed is what is reverted: a change that arrived since then stays to review.
    const was = reviewMoment(docId);
    const along = shownNow ? takenAlong(docId, shownNow.ids) : "";
    const n = shownNow ? rejectSome(docId, shownNow.ids, shownNow.seen) : rejectAll(docId);
    const after = reviewMoment(docId).text;
    const since = recordPrint(docId);
    offerUndo(docId, withLeft(docId, `Reverted ${changeWord(n)}${along}.`), () => restoreReverted(docId, was, after, since));
    if (shownNow?.moved.length) notify(`Reverted ${changeWord(n)}.${leftWords(shownNow.moved.length)}`);
  } catch (e) {
    fail(e, docId);
  }
}

/** Accept all. In audit mode the reviewed pointer moves with it and there is no way back: ask first. */
export function acceptEverything(docId: string, shownIds?: readonly string[]): void {
  try {
    if (heldForBanner(docId, "all")) return;
    // Outside audit, what the bar showed is what is accepted (one snapshot, resolved at once): a change
    // that arrived since stays to review. Audit's "Accept all" marks everything committed as reviewed.
    const shown = shownIds && !getReview(docId)?.audit ? followShown(docId, shownIds) : null;
    const was = reviewMoment(docId);
    const along = shown ? takenAlong(docId, shown.ids) : "";
    const n = shown ? acceptSome(docId, shown.ids, shown.seen) : acceptAll(docId);
    const since = recordPrint(docId);
    if (!was.audit) offerUndo(docId, withLeft(docId, `Accepted ${changeWord(n)}${along}.`), () => restoreBaseline(docId, was, since));
    else notify(`Accepted ${changeWord(n)} and marked everything committed as reviewed.`);
    if (shown?.moved.length) notify(`Accepted ${changeWord(n)}.${leftWords(shown.moved.length)}`);
  } catch (e) {
    fail(e, docId);
  }
}

/** A stack's "Accept block": its changes at once, with one Undo. */
export function acceptStack(docId: string, shownIds: readonly string[], place: string): void {
  try {
    // Every member is resolved against one snapshot of the list, refreshed once; then all go as one batch.
    const { ids: changeIds, moved, seen } = followShown(docId, shownIds);
    if (moved.length) return notify(movedWords(moved[0] ?? null), "error");
    const first = getReview(docId)?.changes.filter((c) => changeIds.includes(c.id)) ?? [];
    if (first.some((c) => needsApproval(docId, c))) return notify(DECIDE_IN_BANNER, "error");
    const was = reviewMoment(docId);
    const along = takenAlong(docId, changeIds);
    const n = acceptSome(docId, changeIds, seen);
    const since = recordPrint(docId);
    if (!was.audit) offerUndo(docId, withLeft(docId, `Accepted ${changeWord(n)} in ${place}${along}`), () => restoreBaseline(docId, was, since));
  } catch (e) {
    fail(e, docId);
  }
}

/** "Compare with: this moment": the current text becomes the baseline. */
export function compareFromNow(docId: string): void {
  try {
    const was = reviewMoment(docId);
    setBaseline(docId, was.text);
    const since = recordPrint(docId);
    offerUndo(docId, "Comparing from this moment on.", () => restoreBaseline(docId, was, since));
  } catch (e) {
    fail(e, docId);
  }
}
