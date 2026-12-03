/**
 * Review service: tracks every open file document (baseline, provenance), recomputes the change
 * list, persists the review state, and merges outside writes reported by the file watcher.
 *
 * Everything is driven from the documents store (no hooks in the editors): a text change seen
 * there is attributed to `currentOrigin()` (app unless an incoming/agent/restore operation said
 * otherwise through `withOrigin`).
 */
import { errorMessage, ipc, reviewIpc, type FileChangeEvent } from "../../lib/ipc";
import { basename } from "../../lib/paths";
import { clearOverwriteAuthorization, setDiskDiffersHandler, useDocuments, type Doc } from "../../stores/documents";
import { flushEditors } from "../editor/formatCommands";
import { useSettings } from "../../stores/settings";
import { useUi } from "../../stores/ui";
import { acceptInBaseline, authorsFromLanes, computeChanges, originFromLanes, rejectInCurrent, rejectMany, type Change } from "./changes";
import { applyThroughEditor } from "./apply";
import { agentEditIds, applyEdit, applyTextChange, carryLanes, lanesIn, lanesInit, parseLanes, serializeLanes } from "./lanes";
import { dismissUndo } from "./undo";
import { merge3 } from "./merge3";
import { currentOrigin } from "./origin";
import { getReview, patchReview, useReview, type DocReview } from "./store";
import { getCommentBackend, loadCommentPrefs, useComments } from "../comments/store";
import { installReviewShortcuts } from "./shortcuts";
import { attribute, auditInfoFrom, replayLanes, shortHash } from "./audit";
import { newEditId, recordAgentReason } from "./reasons";
import { auditIpc } from "../policy/ipc";
import { ensureMode, scheduleAuditSummary } from "../policy/store";
import { changeAuthor, markupChanges } from "./exportMarkup";
import { markdownForExport, registerTrackChangesExporter } from "../export/trackChanges";

/** Last text seen per document, to attribute the next change. */
const lastText = new Map<string, string>();
const lastSaved = new Map<string, string>();
const lastPath = new Map<string, string>();
const recomputeTimers = new Map<string, ReturnType<typeof setTimeout>>();
const persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
const loading = new Set<string>();
let watchedKey = "";

const RECOMPUTE_MS = 140;
const PERSIST_MS = 700;

function doc(docId: string): Doc | undefined {
  return useDocuments.getState().docs.find((d) => d.id === docId);
}

export function granularity() {
  return useSettings.getState().prefs.diff_granularity ?? "sentence";
}

// ---- change list ----

export function recompute(docId: string): void {
  const t = recomputeTimers.get(docId);
  if (t) clearTimeout(t);
  recomputeTimers.delete(docId);
  const d = doc(docId);
  const r = getReview(docId);
  if (!d || !r || !r.loaded) return;
  const { changes } = computeChanges({
    baseline: r.baseline,
    current: d.text,
    granularity: granularity(),
    originOf: (f, to, slide) => originFromLanes(lanesIn(r.lanes, f, to, slide)),
    agentEditsOf: (f, to, slide) => agentEditIds(lanesIn(r.lanes, f, to, slide)),
    authorsOf: (f, to, slide) => authorsFromLanes(lanesIn(r.lanes, f, to, slide)),
    ...(r.audit ? { attributeOf: (f: number, to: number, slide?: { from: number; to: number }) => attribute(lanesIn(r.lanes, f, to, slide), commitOrder(r)) } : {}),
  });
  let focusedId = r.focusedId;
  if (focusedId) {
    const old = r.changes.find((c) => c.id === focusedId);
    const same = old && changes.find((c) => c.oldText === old.oldText && c.newText === old.newText && Math.abs(c.curFrom - old.curFrom) < 400);
    focusedId = same ? same.id : null;
  }
  patchReview(docId, { changes, focusedId, rev: r.rev + 1 });
}

const commitOrder = (r: DocReview): string[] => (r.audit ? r.audit.commits.map((c) => c.hash) : []);

function scheduleRecompute(docId: string): void {
  if (recomputeTimers.has(docId)) return;
  recomputeTimers.set(
    docId,
    setTimeout(() => recompute(docId), RECOMPUTE_MS),
  );
}

function schedulePersist(docId: string): void {
  const t = persistTimers.get(docId);
  if (t) clearTimeout(t);
  persistTimers.set(
    docId,
    setTimeout(() => {
      persistTimers.delete(docId);
      void persistNow(docId);
    }, PERSIST_MS),
  );
}

async function persistNow(docId: string): Promise<void> {
  const r = getReview(docId);
  const d = doc(docId);
  if (!r || !d || !r.loaded || !d.path) return;
  // The provenance map describes the editor text and `disk_text` the file: store them together, only while they agree.
  if (d.text !== d.savedText) return;
  try {
    await reviewIpc.baselineSet(d.path, { lanes: serializeLanes(r.lanes), disk_text: d.savedText });
  } catch (e) {
    console.error("review persist failed", errorMessage(e));
  }
}

/** Writes the pending review state of a document now (before `amark cp` / `mv` reads or moves it). */
export async function flushReview(docId: string): Promise<void> {
  const t = persistTimers.get(docId);
  if (t) clearTimeout(t);
  persistTimers.delete(docId);
  await persistNow(docId);
}

// ---- tracking ----

async function track(d: Doc): Promise<void> {
  if (!d.path || loading.has(d.id) || getReview(d.id)) return;
  loading.add(d.id);
  const path = d.path;
  const fresh: DocReview = {
    docId: d.id,
    path,
    baseline: d.savedText,
    origin: { kind: "file", ref: null, label: null },
    lanes: lanesInit(d.text.length),
    changes: [],
    focusedId: null,
    conflict: null,
    missing: false,
    audit: null,
    auditProblem: null,
    rev: 0,
    loaded: false,
  };
  useReview.setState((s) => ({ byDoc: { ...s.byDoc, [d.id]: fresh } }));
  lastText.set(d.id, d.text);
  lastSaved.set(d.id, d.savedText);
  lastPath.set(d.id, path);
  try {
    const row = await reviewIpc.baselineGet(path);
    const disk = d.savedText;
    let baseline = disk;
    let origin = fresh.origin;
    let lanes = lanesInit(disk.length);
    let audit: DocReview["audit"] = null;
    let auditProblem: DocReview["auditProblem"] = null;
    let reuseBaseline = true;
    const mode = await ensureMode(path, d.text);
    if (mode?.mode === "audit") {
      // Audit mode: the baseline is the file at the reviewed commit, and the lanes name the commits.
      try {
        const st = await auditIpc.state(path);
        audit = auditInfoFrom(st);
        if (audit) {
          // Changes accepted one by one are kept in the stored baseline as long as the pointer is the same.
          baseline = row?.origin_kind === "audit" && row.origin_ref === audit.reviewed ? row.content : st.reviewed_text;
          origin = { kind: "audit", ref: audit.reviewed, label: shortHash(audit.reviewed) };
          lanes = replayLanes(st, disk);
          reuseBaseline = false;
          if (st.reset) useUi.getState().notify("The commit you had reviewed up to is gone from this repository; the review starts again at HEAD.", undefined, { keep: true });
        }
      } catch (e) {
        auditProblem = auditProblemOf(e);
      }
    }
    if (!audit && row) {
      baseline = row.content;
      origin = { kind: row.origin_kind, ref: row.origin_ref, label: row.origin_label };
      if (row.disk_text !== null && row.disk_text !== disk) {
        // The file changed while AMark was not watching it: keep the old text as a version and
        // mark what changed as incoming.
        void reviewIpc.snapshotCreate(path, row.disk_text, "outside write").catch(() => undefined);
        lanes = applyTextChange(parseLanes(row.lanes, row.disk_text.length), row.disk_text, disk, "incoming");
      } else {
        lanes = parseLanes(row.lanes, disk.length);
      }
    }
    // Typing between the file load and now.
    const cur = doc(d.id);
    if (!cur) return;
    if (cur.text !== disk) lanes = applyTextChange(lanes, disk, cur.text, "app");
    lastText.set(d.id, cur.text);
    patchReview(d.id, { baseline, origin, lanes, audit, auditProblem, loaded: true });
    await reviewIpc.baselineSet(path, {
      content: row && reuseBaseline ? undefined : baseline,
      ...(audit ? { origin_kind: origin.kind, origin_ref: origin.ref, origin_label: origin.label } : {}),
      lanes: serializeLanes(lanes),
      disk_text: disk,
    });
    const conflictJson = await reviewIpc.conflictGet(path).catch(() => null);
    if (conflictJson) {
      try {
        patchReview(d.id, { conflict: JSON.parse(conflictJson) as DocReview["conflict"] });
      } catch {
        /* ignore */
      }
    }
    recompute(d.id);
  } catch (e) {
    console.error("review track failed", errorMessage(e));
    patchReview(d.id, { loaded: true });
  } finally {
    loading.delete(d.id);
  }
}

/** A failed audit lookup: git not trusted for this repository, or anything else (shown in the Review tab). */
export function auditProblemOf(e: unknown): NonNullable<DocReview["auditProblem"]> {
  const message = errorMessage(e);
  return { kind: /not been trusted/.test(message) ? "untrusted" : "error", message };
}

function untrack(docId: string): void {
  // Undo offers do not outlive their document.
  dismissUndo(docId);
  lastText.delete(docId);
  lastSaved.delete(docId);
  lastPath.delete(docId);
  loading.delete(docId);
  for (const m of [recomputeTimers, persistTimers]) {
    const t = m.get(docId);
    if (t) clearTimeout(t);
    m.delete(docId);
  }
  useReview.setState((s) => {
    const { [docId]: _gone, ...rest } = s.byDoc;
    void _gone;
    return { byDoc: rest };
  });
}

function onDocuments(): void {
  const docs = useDocuments.getState().docs;
  const alive = new Set<string>();
  for (const d of docs) {
    if (d.status !== "ready" || d.kind !== "file" || !d.path) continue;
    alive.add(d.id);
    const r = getReview(d.id);
    if (!r) {
      void track(d);
      continue;
    }
    if (r.path !== d.path) patchReview(d.id, { path: d.path });
    lastPath.set(d.id, d.path);
    if (!r.loaded) continue;
    const prev = lastText.get(d.id);
    if (prev !== undefined && prev !== d.text) {
      lastText.set(d.id, d.text);
      const lanes = applyTextChange(r.lanes, prev, d.text, currentOrigin());
      patchReview(d.id, { lanes });
      scheduleRecompute(d.id);
      schedulePersist(d.id);
    }
    if (lastSaved.get(d.id) !== d.savedText) {
      lastSaved.set(d.id, d.savedText);
      schedulePersist(d.id);
    }
  }
  for (const id of Object.keys(useReview.getState().byDoc)) if (!alive.has(id)) untrack(id);
  const paths = [...new Set(docs.filter((d) => d.kind === "file" && d.path).map((d) => d.path!))].sort();
  const key = paths.join("\n");
  if (key !== watchedKey) {
    watchedKey = key;
    void reviewIpc.watchPaths(paths).catch(() => undefined);
  }
}

// ---- outside writes ----

/** Cause of the version that keeps foreign text before anything can overwrite it (never auto-pruned). */
export const CONFLICT_VERSION_CAUSE = "outside-write (conflict)";

export async function onFileChanged(ev: FileChangeEvent, attempt = 0): Promise<void> {
  // The write of a proposal the user is accepting is not an outside change (the watcher may report
  // it before the accept call has returned).
  const accepted = expected.get(ev.path);
  if (accepted && ev.content === accepted.text && adoptAccepted(ev.path, accepted.text, accepted.from, accepted.by)) return;
  if (ev.kind === "renamed" && ev.to) {
    const to = ev.to;
    if (!useDocuments.getState().docs.some((x) => x.path === ev.path)) return;
    const { followMove } = await import("../git/transfer");
    await followMove(ev.path, to);
    useUi.getState().notify(`${basename(ev.path)} was renamed to ${basename(to)} outside AMark; its history followed.`);
    return;
  }
  const d0 = useDocuments.getState().docs.find((x) => x.path === ev.path);
  if (!d0 || d0.status !== "ready") return;
  const r = getReview(d0.id);
  if (ev.kind === "removed") {
    if (r) patchReview(d0.id, { missing: true });
    return;
  }
  if (r?.missing) patchReview(d0.id, { missing: false });
  // The Formatted view publishes edits with a delay: read its state now, or the merge below would
  // use (and then replace) a stale `ours` and the pending typing would be lost.
  flushEditors(d0.id);
  const d = useDocuments.getState().docs.find((x) => x.id === d0.id);
  if (!d) return;
  const theirs = ev.content;
  if (theirs === null || theirs === d.savedText) return;
  const ours = d.text;
  const base = d.savedText;
  const path = ev.path;
  // Keep what the person had: an automatic version, and the text this write replaces.
  void reviewIpc.snapshotCreate(path, ours, "outside write").catch(() => undefined);
  const m = ours === base ? ({ ok: true, text: theirs } as const) : merge3(base, ours, theirs);
  const setSaved = (text: string) =>
    useDocuments.setState((s) => ({ docs: s.docs.map((x) => (x.id === d.id ? { ...x, savedText: text } : x)) }));
  if (m.ok) {
    if (m.text !== ours) void reviewIpc.overwrittenAdd(path, ours).catch(() => undefined);
    // The merged text replaces what is on disk at the next save: keep that text too.
    if (m.text !== theirs) void reviewIpc.snapshotCreate(path, theirs, "outside write (on disk)").catch(() => undefined);
    setSaved(theirs);
    clearOverwriteAuthorization(d.id);
    applyThroughEditor(d.id, m.text, "incoming");
    if (r?.conflict) clearConflict(d.id);
    useUi.getState().notify(m.text === ours ? "File changed on disk (no visible change)." : "Merged an outside change.");
  } else {
    // The disk text may be overwritten by the next save of the editor text: it must be safe in the
    // version history first (awaited), and only then does the document's saved text move to it.
    try {
      await reviewIpc.snapshotCreate(path, theirs, CONFLICT_VERSION_CAUSE);
    } catch (e) {
      useUi.getState().notify(`Could not keep the outside text safely (${errorMessage(e)}); your document was not changed.`, "error");
      return;
    }
    flushEditors(d.id);
    const now = useDocuments.getState().docs.find((x) => x.id === d.id);
    if (!now) return;
    if (now.text !== ours || now.savedText !== base) {
      // Typing (or another merge) happened while the version was written: decide again on current text.
      if (attempt < 3) return onFileChanged(ev, attempt + 1);
    }
    const conflict = { theirs, at: new Date().toISOString() };
    setSaved(theirs);
    clearOverwriteAuthorization(d.id);
    patchReview(d.id, { conflict });
    void reviewIpc.conflictSet(path, JSON.stringify(conflict)).catch(() => undefined);
    void reviewIpc.overwrittenAdd(path, theirs).catch(() => undefined);
  }
  recompute(d.id);
}

// ---- accepted proposals ----

/** Who wrote an accepted proposal, and why. */
export interface AcceptedBy {
  author: string;
  reason: string;
}

const expected = new Map<string, { from: string; text: string; by: AcceptedBy }>();

/** Announces that `text` is about to be written to `path` by accepting a proposal. Returns the cancel. */
export function expectAccepted(path: string, from: string, text: string, by: AcceptedBy): () => void {
  const e = { from, text, by };
  expected.set(path, e);
  return () => {
    if (expected.get(path) === e) expected.delete(path);
  };
}

const acceptedReason = (by: AcceptedBy) => `Accepted proposal from ${by.author}: ${by.reason}`;

/**
 * The file at `path` now holds `text` because the user accepted a proposal: the open document moves
 * there. Accepting was the review, so the change goes into the baseline and is not listed again
 * (listing it would ask twice, and as if the user had typed it). Where it cannot be folded in (it
 * rewrites text that is itself still waiting for review) it stays listed as the agent's, with the
 * proposal's author and reason. False when there is no open document to do this to, or the typing
 * since cannot be merged (the ordinary outside-write handling decides then).
 */
export function adoptAccepted(path: string, text: string, from: string, by: AcceptedBy): boolean {
  const open = useDocuments.getState().docs.find((x) => x.kind === "file" && x.path === path && x.status === "ready");
  if (!open) return false;
  flushEditors(open.id);
  const d = doc(open.id)!;
  if (d.savedText === text) return true; // already there
  const base = d.savedText;
  const merged = d.text === base ? ({ ok: true, text } as const) : merge3(base, d.text, text);
  if (!merged.ok) return false;
  const r = getReview(d.id);
  if (r?.loaded && r.conflict) clearConflict(d.id);
  const folded = r?.loaded ? merge3(base || from, r.baseline, text) : null;
  const editId = folded && !folded.ok ? newEditId() : null;
  if (folded?.ok) patchReview(d.id, { baseline: folded.text });
  useDocuments.setState((s) => ({ docs: s.docs.map((x) => (x.id === d.id ? { ...x, savedText: text } : x)) }));
  clearOverwriteAuthorization(d.id);
  applyThroughEditor(d.id, merged.text, editId ? `a:${editId}` : "base");
  if (editId) void recordAgentReason(path, editId, acceptedReason(by));
  if (r?.loaded) {
    if (folded?.ok) persistBaseline(d.id);
    recompute(d.id);
  }
  return true;
}

/**
 * The same for a file that is not open: its stored review state moves along, or opening it later
 * would show the accepted text as a change from outside.
 */
export async function adoptAcceptedClosed(path: string, from: string, text: string, by: AcceptedBy): Promise<void> {
  const row = await reviewIpc.baselineGet(path);
  if (!row) return; // never opened: its baseline will be the file as it is then
  const disk = row.disk_text ?? from;
  let lanes = parseLanes(row.lanes, disk.length);
  // Whatever else changed while AMark was not looking stays "outside".
  if (disk !== from) lanes = applyTextChange(lanes, disk, from, "incoming");
  const folded = merge3(from, row.content, text);
  const editId = folded.ok ? null : newEditId();
  lanes = applyTextChange(lanes, from, text, editId ? `a:${editId}` : "base");
  if (editId) await recordAgentReason(path, editId, acceptedReason(by));
  await reviewIpc.baselineSet(path, { content: folded.ok ? folded.text : undefined, lanes: serializeLanes(lanes), disk_text: text });
}

export function clearConflict(docId: string): void {
  const r = getReview(docId);
  if (!r) return;
  patchReview(docId, { conflict: null });
  void reviewIpc.conflictSet(r.path, null).catch(() => undefined);
}

/**
 * Resolve a conflict. The conflict stays (card and stored row) until the chosen resolution has been
 * saved; the foreign text is already a version (see {@link onFileChanged}), and "Take theirs" first
 * keeps the editor text as a version as well, so neither side can be lost.
 */
export async function resolveConflict(docId: string, choice: "theirs" | "mine"): Promise<boolean> {
  flushEditors(docId);
  const r = getReview(docId);
  const d = doc(docId);
  if (!r?.conflict || !d) return false;
  const theirs = r.conflict.theirs;
  try {
    if (choice === "theirs") {
      await reviewIpc.snapshotCreate(r.path, d.text, `${CONFLICT_VERSION_CAUSE}: yours before taking theirs`);
      applyThroughEditor(docId, theirs, "incoming");
    }
    const ok = await useDocuments.getState().flush(docId);
    if (!ok) {
      useUi.getState().notify("Could not save the chosen version; the conflict stays open and nothing was lost.", "error");
      return false;
    }
  } catch (e) {
    useUi.getState().notify(`Could not resolve the conflict: ${errorMessage(e)}`, "error");
    return false;
  }
  clearConflict(docId);
  return true;
}

// ---- actions ----

function need(docId: string): { r: DocReview; d: Doc } {
  const r = getReview(docId);
  const d = doc(docId);
  if (!r || !d) throw new Error("This document is not tracked for review (only saved files are).");
  if (!r.loaded) throw new Error("Review state is still loading; try again in a moment.");
  return { r, d };
}

export function persistBaseline(docId: string): void {
  const r = getReview(docId);
  if (!r) return;
  void reviewIpc
    .baselineSet(r.path, {
      content: r.baseline,
      origin_kind: r.origin.kind,
      origin_ref: r.origin.ref,
      origin_label: r.origin.label,
      lanes: serializeLanes(r.lanes),
    })
    .catch(() => undefined);
}

function freshChanges(docId: string): { r: DocReview; d: Doc } {
  flushEditors(docId);
  recompute(docId);
  return need(docId);
}

function staleMessage(id: string): string {
  return `Change ${id} is not in the current list: the changes moved (the text or the baseline changed since it was listed). List the changes again and use the fresh ids.`;
}

export function acceptChange(docId: string, changeId: string): Change {
  const { r, d } = freshChanges(docId);
  const c = r.changes.find((x) => x.id === changeId);
  if (!c) throw new Error(staleMessage(changeId));
  const baseline = acceptInBaseline(r.baseline, c);
  let lanes = r.lanes;
  if (lanes.runs.length) lanes = applyEdit(lanes, c.curFrom, c.curTo, c.curTo - c.curFrom, "base");
  lanes = { ...lanes, tombs: lanes.tombs.filter((t) => !(t.pos >= c.curFrom && t.pos <= c.curTo)) };
  patchReview(docId, { baseline, lanes, focusedId: null });
  persistBaseline(docId);
  void d;
  recompute(docId);
  // Audit: when the last change is accepted, everything up to HEAD has been reviewed.
  if (r.audit && getReview(docId)!.changes.length === 0) void movePointerToHead(docId);
  return c;
}

/**
 * Audit: nothing is left to review (everything was accepted or rejected), so the reviewed pointer
 * moves to HEAD. The baseline stays what it is (it holds what was accepted, which may include
 * uncommitted text).
 */
export async function movePointerToHead(docId: string): Promise<void> {
  const r = getReview(docId);
  if (!r?.audit) return;
  const expected = r.audit.head;
  try {
    const head = await auditIpc.markReviewed(r.path, expected);
    const cur = getReview(docId);
    if (!head || !cur?.audit) return;
    pointerMoved(docId);
    if (cur.audit.head !== expected) {
      // The review was re-read meanwhile (a newer HEAD): its `headText` is not the text at `head`.
      await reloadAudit(docId);
      return;
    }
    patchReview(docId, { origin: { kind: "audit", ref: head, label: shortHash(head) }, audit: { ...cur.audit, head, reviewed: head, reviewedText: cur.audit.headText, commits: [], totalCommits: 0 } });
    persistBaseline(docId);
    recompute(docId);
    scheduleAuditSummary(100);
  } catch (e) {
    if (await headMovedUnderReview(docId, e)) return;
    useUi.getState().notify(`Could not move the reviewed pointer: ${errorMessage(e)}`, "error");
  }
}

/** The backend's refusal when HEAD is not the one the review was computed from (`audit::HEAD_MOVED`). */
export const HEAD_MOVED = /HEAD moved since this review was drawn/;
/** Said (and kept until dismissed) when a new commit stopped the reviewed mark from moving. */
export const REVIEW_REFRESHED = "A new commit arrived while you were reviewing, so the reviewed mark did not move. The review was refreshed with it: look at the list again.";

/** `auditService.refreshAudit` (that module imports this one, hence loaded on use). */
async function reloadAudit(docId: string): Promise<void> {
  const { refreshAudit } = await import("./auditService");
  await refreshAudit(docId, "keep");
}

/**
 * F5-2: `e` is the backend saying HEAD moved under the review. The pointer stayed; the review is
 * re-read and the user told why. Returns whether that was the case.
 */
export async function headMovedUnderReview(docId: string, e: unknown): Promise<boolean> {
  if (!HEAD_MOVED.test(errorMessage(e))) return false;
  await reloadAudit(docId);
  useUi.getState().notify(REVIEW_REFRESHED, undefined, { keep: true });
  return true;
}

/**
 * F5-3: the durable reviewed pointer of an audit file moved, so an Undo taken before would bring
 * back a baseline and audit state that belong to the old pointer: they are dropped.
 */
export function pointerMoved(docId: string): void {
  dismissUndo(docId);
}

/** Throws when the reviewed pointer is not the one `was` was taken with (F5-3). */
function samePointer(docId: string, was: ReviewMoment): void {
  const now = getReview(docId)?.audit;
  if (now && now.reviewed !== was.audit?.reviewed) throw new Error("The reviewed mark moved since then (Mark reviewed, or the last change was decided), so this can no longer be undone.");
}

/** A change with text from outside AMark in it (an outside write merged into the document). */
export function hasOutsideText(c: Change): boolean {
  return c.origin === "incoming" || (c.origin === "mixed" && !!c.authors?.includes("incoming"));
}

/**
 * The user approved the file as it is (the banner's "Approve this text"): the text that came from
 * outside is accepted in the review too, so the list does not ask about it again. Changes with the
 * user's or an agent's text in them stay listed.
 */
export function acceptOutside(path: string): number {
  const d = useDocuments.getState().docs.find((x) => x.kind === "file" && x.path === path && x.status === "ready");
  if (!d || !getReview(d.id)?.loaded) return 0;
  let n = 0;
  for (;;) {
    const c = freshChanges(d.id).r.changes.find((x) => x.origin === "incoming");
    if (!c) return n;
    acceptChange(d.id, c.id);
    n++;
  }
}

export function rejectChange(docId: string, changeId: string): Change {
  const { r, d } = freshChanges(docId);
  const c = r.changes.find((x) => x.id === changeId);
  if (!c) throw new Error(staleMessage(changeId));
  patchReview(docId, { focusedId: null });
  applyThroughEditor(docId, rejectInCurrent(d.text, c), "base");
  recompute(docId);
  return c;
}

/** The text `rejectChange` / `rejectAll` would leave, without applying it (a `propose` file turns that into a proposal). */
export function rejectedText(docId: string, changeId: string | "all"): string {
  const { r, d } = freshChanges(docId);
  if (changeId === "all") return rejectMany(d.text, r.changes);
  const c = r.changes.find((x) => x.id === changeId);
  if (!c) throw new Error(staleMessage(changeId));
  return rejectInCurrent(d.text, c);
}

export function acceptAll(docId: string): number {
  const { r, d } = freshChanges(docId);
  const n = r.changes.length;
  patchReview(docId, { baseline: d.text, lanes: lanesInit(d.text.length), focusedId: null });
  persistBaseline(docId);
  recompute(docId);
  if (r.audit) void movePointerToHead(docId);
  return n;
}

export function rejectAll(docId: string): number {
  const { r, d } = freshChanges(docId);
  const n = r.changes.length;
  patchReview(docId, { focusedId: null });
  applyThroughEditor(docId, rejectMany(d.text, r.changes), "base");
  recompute(docId);
  return n;
}

export function setBaseline(
  docId: string,
  text: string,
  origin: { kind: string; ref: string | null; label: string | null } = { kind: "current", ref: null, label: "Set from current text" },
): void {
  flushEditors(docId);
  const { d } = need(docId);
  // A baseline the user picked by hand replaces audit's reviewed commit for this session.
  patchReview(docId, { baseline: text, origin, lanes: lanesInit(d.text.length), focusedId: null, ...(origin.kind === "audit" ? {} : { audit: null }) });
  persistBaseline(docId);
  recompute(docId);
}

/** The review state of a document as it is now, for an Undo. */
export interface ReviewMoment {
  text: string;
  baseline: string;
  origin: DocReview["origin"];
  lanes: DocReview["lanes"];
  audit: DocReview["audit"];
}

export function reviewMoment(docId: string): ReviewMoment {
  const { r, d } = freshChanges(docId);
  return { text: d.text, baseline: r.baseline, origin: r.origin, lanes: r.lanes, audit: r.audit };
}

/** Brings back the baseline of an earlier moment (typing since then stays, as the user's). */
export function restoreBaseline(docId: string, was: ReviewMoment): void {
  flushEditors(docId);
  const { r, d } = need(docId);
  samePointer(docId, was);
  patchReview(docId, { baseline: was.baseline, origin: was.origin, audit: was.audit, lanes: carryLanes(was.lanes, was.text, r.lanes, d.text), focusedId: null });
  persistBaseline(docId);
  recompute(docId);
}

/**
 * Takes back a revert: `was` is the moment before it, `after` the text it left. The text returns
 * with the attribution it had, so that rejected agent text does not come back as the user's.
 */
export function restoreReverted(docId: string, was: ReviewMoment, after: string): void {
  flushEditors(docId);
  const { d } = need(docId);
  samePointer(docId, was);
  const merged = d.text === after ? ({ ok: true, text: was.text } as const) : merge3(after, d.text, was.text);
  if (!merged.ok) throw new Error("The text has changed there since, so it cannot be put back like this. Use ⌘Z, or Versions.");
  applyThroughEditor(docId, merged.text, "app");
  flushEditors(docId);
  patchReview(docId, { lanes: carryLanes(was.lanes, was.text, getReview(docId)!.lanes, doc(docId)!.text), focusedId: null });
  persistBaseline(docId);
  recompute(docId);
}

export function focusChange(docId: string, changeId: string | null): void {
  patchReview(docId, { focusedId: changeId });
}

export function stepChange(docId: string, dir: 1 | -1): Change | null {
  recompute(docId);
  const r = getReview(docId);
  if (!r || r.changes.length === 0) return null;
  const idx = r.focusedId ? r.changes.findIndex((c) => c.id === r.focusedId) : -1;
  const next = idx < 0 ? (dir === 1 ? 0 : r.changes.length - 1) : (idx + dir + r.changes.length) % r.changes.length;
  const c = r.changes[next]!;
  patchReview(docId, { focusedId: c.id });
  return c;
}

// ---- lifecycle ----

export async function startReview(): Promise<() => void> {
  // Scripted verification hook (like window.__amark): review state, comment ui and backends.
  (window as unknown as { __amarkReview?: unknown }).__amarkReview = { useReview, useComments, getCommentBackend, markdownForExport, resolveConflict, acceptChange, rejectChange };
  await loadCommentPrefs();
  const offKeys = installReviewShortcuts();
  registerTrackChangesExporter((d) => {
    // Export what is on screen: publish editor edits, recompute against the baseline, then mark up.
    flushEditors(d.id);
    const r = getReview(d.id);
    if (!r?.loaded) return null;
    recompute(d.id);
    const fresh = getReview(d.id);
    const cur = doc(d.id);
    return fresh && cur ? markupChanges(cur.text, fresh.changes, (c) => changeAuthor(c, fresh.audit)) : null;
  });
  const unsubDocs = useDocuments.subscribe(onDocuments);
  onDocuments();
  const unlisten = await reviewIpc.onFileChanged((e) => void onFileChanged(e));
  // A save that found the disk different reconciles right away instead of waiting for the watcher.
  setDiskDiffersHandler((path) => {
    void ipc
      .readFile(path)
      .then((f) => onFileChanged({ path, kind: "modified", content: f.content }))
      .catch(() => undefined);
  });
  const unsubSettings = useSettings.subscribe((s, p) => {
    if (s.prefs.diff_granularity !== p.prefs.diff_granularity) for (const id of Object.keys(useReview.getState().byDoc)) recompute(id);
  });
  return () => {
    offKeys();
    registerTrackChangesExporter(null);
    unsubDocs();
    unsubSettings();
    setDiskDiffersHandler(null);
    unlisten();
  };
}
