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
import { getSession, loadLedger, noteDecided, resetLedger, selectItem, setLedgerPersist, startSession, useSession } from "./session";
import { startPending } from "./toReview";
import { parseLedger, serializeLedger } from "./ledger";
import { acceptMany, acceptWithLanes, computeChanges, rejectMany, rejectWithLanes, type Change } from "./changes";
import { checkSeen, decisionPrint, decisionSet, leftBehind } from "./footnotes";
import { applyThroughEditor } from "./apply";
import { applyTextChange, carryLanes, lanesInit, lanesLength, parseLanes, serializeLanes, withoutYou, type Lane, type Lanes } from "./lanes";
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
/**
 * Recent texts of each document with the record they had (newest last), so an editor Undo or Redo
 * back to one of them brings back who wrote it (round 4, item 7). An entry holds for one baseline
 * generation: every change of the baseline (an accept, Accept all, a baseline set or brought back,
 * an audit refresh, the Undo of an accept) starts a new one, so a record from before never comes
 * back after the baseline went away and returned. A text seen with two different records in one
 * generation (agent text rejected and then typed by you) gives no record: Writer not known (round 5).
 */
interface Seen {
  text: string;
  gen: number;
  lanes: Lanes | null;
  /** Its record, to compare; empty once two records were seen. */
  print: string;
  bytes: number;
}
const seenStates = new Map<string, Seen[]>();
/** Memory for the texts of one document, about 20 MB (two bytes a character). */
const SEEN_BYTES = 20 * 1024 * 1024;
/** Baseline generation of each document, and the baseline it was counted for. */
const generations = new Map<string, { baseline: string; gen: number }>();

function generationOf(docId: string): number {
  return generations.get(docId)?.gen ?? 0;
}

/**
 * Writes to each document's record: counted whenever its lanes are replaced, so that a decision's
 * Undo can tell "nothing written since" from "written since, and back to the same state" (final
 * check, Astra: an agent's accept_all reset the record to what it was right after the decision).
 */
const writes = new Map<string, { lanes: unknown; n: number }>();

/** Counts a new generation whenever the baseline of a document changes (whatever changed it), and every write to its record. */
function watchBaselines(): () => void {
  return useReview.subscribe((st) => {
    for (const [id, r] of Object.entries(st.byDoc)) {
      const was = generations.get(id);
      if (!was) generations.set(id, { baseline: r.baseline, gen: 0 });
      else if (was.baseline !== r.baseline) generations.set(id, { baseline: r.baseline, gen: was.gen + 1 });
      const w = writes.get(id);
      if (!w) writes.set(id, { lanes: r.lanes, n: 0 });
      else if (w.lanes !== r.lanes) writes.set(id, { lanes: r.lanes, n: w.n + 1 });
    }
  });
}

/** Notes a text of `docId` with its record, in the current generation. */
function noteSeen(docId: string, text: string, lanes: Lanes): void {
  const gen = generationOf(docId);
  const list = seenStates.get(docId) ?? [];
  const print = serializeLanes(lanes);
  const at = list.findIndex((x) => x.text === text && x.gen === gen);
  if (at >= 0) {
    const had = list[at]!;
    list.splice(at, 1);
    // Two different records for one text: neither is proof of who wrote it.
    const clash = had.lanes === null || had.print !== print;
    list.push(clash ? { ...had, lanes: null, print: "", bytes: 2 * text.length } : had);
  } else list.push({ text, gen, lanes, print, bytes: 2 * (text.length + print.length) });
  let total = list.reduce((n, x) => n + x.bytes, 0);
  while (total > SEEN_BYTES && list.length > 1) total -= list.shift()!.bytes;
  seenStates.set(docId, list);
}

/** The texts kept for `docId`'s Undo, oldest first (for tests). */
export function seenTexts(docId: string): string[] {
  return (seenStates.get(docId) ?? []).map((x) => x.text);
}

/**
 * The record for `text` that an editor Undo or Redo put back: the baseline itself has no changes;
 * a text seen before in this generation, with one record only, has that record without you in it
 * (rule U, round 6: what it gave to you is Writer not known, as the Undo proves nothing of who wrote
 * it); anything else is not known.
 */
function undoneLanes(docId: string, text: string, baseline: string): Lanes | null {
  if (text === baseline) return lanesInit(text.length);
  const gen = generationOf(docId);
  const hit = seenStates.get(docId)?.find((x) => x.text === text && x.gen === gen);
  return hit?.lanes && lanesLength(hit.lanes) === text.length ? withoutYou(hit.lanes) : null;
}
const lastSaved = new Map<string, string>();
const lastPath = new Map<string, string>();
const recomputeTimers = new Map<string, ReturnType<typeof setTimeout>>();
const persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
const ledgerTimers = new Map<string, ReturnType<typeof setTimeout>>();
const loading = new Set<string>();
let watchedKey = "";
/**
 * A rejection's exact lanes, waiting for the editor to report the text it applied: the step from
 * `from` to `to` gets `lanes` instead of an attribution by diff (which could give the restored range,
 * and other writers' text in it, to the baseline wholesale).
 */
const expectedLanes = new Map<string, { from: string; to: string; lanes: Lanes }>();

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
    lanes: r.lanes,
    ...(r.audit ? { attributeLanes: (set: Set<Lane>) => attribute(set, commitOrder(r)) } : {}),
  });
  // The selection stays on the change it is on: the same id, or else the one change with the same
  // text at the same place of the baseline (an edit above renumbers it). Never a look-alike nearby.
  const focusedId = r.focusedId ? resolveIn(changes, r.focusedId, r.changes.find((c) => c.id === r.focusedId)) : null;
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

/** The review's numbering (and what was decided of it) goes with the file's review state. */
function scheduleLedger(docId: string): void {
  clearTimeout(ledgerTimers.get(docId));
  ledgerTimers.set(
    docId,
    setTimeout(() => void persistLedger(docId), PERSIST_MS),
  );
}

async function persistLedger(docId: string): Promise<void> {
  clearTimeout(ledgerTimers.get(docId));
  ledgerTimers.delete(docId);
  const r = getReview(docId);
  const s = getSession(docId);
  if (!r?.loaded || !s) return;
  try {
    await reviewIpc.baselineSet(r.path, { ledger: serializeLedger(s.ledger) });
  } catch (e) {
    console.error("review numbering not stored", errorMessage(e));
  }
}

/** Writes the pending review state of a document now (before `amark cp` / `mv` reads or moves it). */
export async function flushReview(docId: string): Promise<void> {
  const t = persistTimers.get(docId);
  if (t) clearTimeout(t);
  persistTimers.delete(docId);
  await persistNow(docId);
  if (ledgerTimers.has(docId)) await persistLedger(docId);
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
      if (row.disk_text != null && row.disk_text !== disk) {
        // The file changed while AMark was not watching it: keep the old text as a version and
        // mark what changed as incoming.
        void reviewIpc.snapshotCreate(path, row.disk_text, "outside write").catch(() => undefined);
        lanes = applyTextChange(parseLanes(row.lanes, row.disk_text.length), row.disk_text, disk, "incoming");
      } else {
        lanes = parseLanes(row.lanes, disk.length);
      }
    }
    loadLedger(d.id, parseLedger(row?.ledger));
    // Typing between the file load and now.
    const cur = doc(d.id);
    if (!cur) return;
    // Not proven yours (round 7): an agent's edit can arrive while the record loads.
    if (cur.text !== disk) lanes = applyTextChange(lanes, disk, cur.text, "unknown");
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

/** The name of the version that keeps what "Compare with: First opened" came to mean for a file. */
export const FIRST_OPENED = "First opened";

/**
 * Another baseline is about to take the place of the one the review began with (the file as first
 * opened, with what was accepted since): that is kept as a version, so it can be chosen again.
 */
function keepFirstOpened(docId: string): void {
  const r = getReview(docId);
  if (!r?.loaded || r.origin.kind !== "file") return;
  void Promise.resolve(reviewIpc.snapshotCreate(r.path, r.baseline, "first opened", FIRST_OPENED)).catch(() => undefined);
}

/** A failed audit lookup: git not trusted for this repository, or anything else (shown in the margin). */
export function auditProblemOf(e: unknown): NonNullable<DocReview["auditProblem"]> {
  const message = errorMessage(e);
  return { kind: /not been trusted/.test(message) ? "untrusted" : "error", message };
}

function untrack(docId: string): void {
  // A decision made a moment ago is not lost with the tab (what is stored is read before this goes on).
  if (ledgerTimers.has(docId)) void persistLedger(docId);
  // Undo offers do not outlive their document.
  dismissUndo(docId);
  lastText.delete(docId);
  seenStates.delete(docId);
  generations.delete(docId);
  writes.delete(docId);
  lastSaved.delete(docId);
  lastPath.delete(docId);
  loading.delete(docId);
  for (const m of [recomputeTimers, persistTimers, ledgerTimers]) {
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
      const exp = expectedLanes.get(d.id);
      expectedLanes.delete(d.id);
      noteSeen(d.id, prev, r.lanes);
      const origin = currentOrigin();
      // The editor may have normalised the text it was given: what differs from it is attributed as usual.
      const lanes =
        (origin === "unknown" ? undoneLanes(d.id, d.text, r.baseline) : null) ??
        (exp && exp.from === prev ? applyTextChange(exp.lanes, exp.to, d.text, origin) : applyTextChange(r.lanes, prev, d.text, origin));
      noteSeen(d.id, d.text, lanes);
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

/**
 * Where a change the user saw (`listed`, with id `id`) is in `changes` now. The id itself when it is
 * still there. Ids carry the change's place, so an edit elsewhere in the file renumbers the ones
 * after it: then the change is the one with the same kind and text at the same range of the baseline
 * (the baseline does not move when the text does), and only when exactly one is there. A change
 * whose place cannot be confirmed so is not guessed at by its text alone: two paragraphs can hold the
 * same edit, and deciding the other one would be deciding something the user did not look at.
 */
function resolveIn(changes: readonly Change[], id: string, listed: Change | undefined): string | null {
  if (changes.some((c) => c.id === id)) return id;
  if (!listed) return null;
  const there = changes.filter((c) => c.kind === listed.kind && c.oldText === listed.oldText && c.newText === listed.newText && c.baseFrom === listed.baseFrom && c.baseTo === listed.baseTo);
  return there.length === 1 ? there[0]!.id : null;
}

/**
 * The ids the changes the user saw as `changeIds` have now, each null when that change was edited,
 * decided or can no longer be found at its place meanwhile (the user must look at it again). The list
 * the user saw is taken once, then refreshed once, and every id is resolved against that one snapshot:
 * resolving one by one would recompute between them and lose the list the next one needs.
 */
export function currentChangeIds(docId: string, changeIds: readonly string[], shown?: readonly Change[]): (string | null)[] {
  // The changes as they were shown: a snapshot the caller kept (a confirmation), else the list now.
  const before = shown ?? getReview(docId)?.changes ?? [];
  const listed = changeIds.map((id) => before.find((c) => c.id === id));
  const { r } = freshChanges(docId);
  const taken = new Set<string>();
  return changeIds.map((id, i) => {
    const now = resolveIn(r.changes, id, listed[i]);
    if (!now || taken.has(now)) return null;
    taken.add(now);
    return now;
  });
}

/** {@link currentChangeIds} for one change. */
export function currentChangeId(docId: string, changeId: string): string | null {
  return currentChangeIds(docId, [changeId])[0] ?? null;
}

/**
 * The prints of what a decision on these listed changes takes, as the list shows it now (before it
 * is refreshed): what the user or agent saw. See {@link acceptChange}.
 */
export function seenPrints(docId: string, changeIds: readonly string[]): string[] {
  return decisionOf(docId, changeIds).map(decisionPrint);
}

/**
 * Rejects exactly `picked` (changes of the earlier list `listed`, by their prints), when each is
 * still there as it was and they still make up whole decisions: after an await, typing meanwhile can
 * have changed the list, and what is not as it was is not touched. Identical changes (the same print,
 * "X" twice from one edit) are told apart by their order: the second one listed is the second one now,
 * and when there are not as many of them as were listed, it is not known which is which, and nothing
 * is rejected (round 4, item 4). Returns how many were rejected (0: nothing was).
 */
export function rejectExact(docId: string, picked: readonly Change[], listed: readonly Change[]): number {
  const { r } = freshChanges(docId);
  const found: Change[] = [];
  for (const c of picked) {
    const p = decisionPrint(c);
    const was = listed.filter((x) => decisionPrint(x) === p);
    const now = r.changes.filter((x) => decisionPrint(x) === p);
    const k = was.indexOf(c);
    if (k < 0 || now.length !== was.length) return 0;
    const x = now[k]!;
    if (found.includes(x)) return 0;
    found.push(x);
  }
  if (decisionSet(r.changes, found).length !== found.length) return 0;
  // What it leaves of a footnote, judged on the document as it is now (after the await).
  noteLeftBehind("reject", docId, found);
  noteDecided(
    docId,
    found.map((c) => c.id),
  );
  patchReview(docId, { focusedId: null });
  applyRejection(docId, found);
  recompute(docId);
  return found.length;
}

/** The changes a decision on these takes: each with the other halves of its footnotes (`footnotes.ts`). */
export function decisionOf(docId: string, changeIds: readonly string[]): Change[] {
  const r = getReview(docId);
  if (!r) return [];
  return decisionSet(r.changes, r.changes.filter((c) => changeIds.includes(c.id)));
}

/** What the last decision on each document left of a footnote, in words (round 4: said, never refused). */
const leftBehindBy = new Map<string, string[]>();

/**
 * Notes what deciding `set` leaves of a footnote that was whole before (a reference without its
 * definition, or the other way round), for the notice of that decision ({@link takeLeftBehind}).
 */
export function noteLeftBehind(verb: "accept" | "reject", docId: string, set: readonly Change[]): void {
  const r = getReview(docId)!;
  const text = doc(docId)!.text;
  const words = leftBehind(verb, r.baseline, text, set, () => (verb === "reject" ? rejectMany(text, [...set]) : acceptMany(r.baseline, [...set])));
  if (words.length) leftBehindBy.set(docId, words);
  else leftBehindBy.delete(docId);
}

/** What the last decision left of a footnote ({@link noteLeftBehind}), once; empty when nothing. */
export function takeLeftBehind(docId: string): string[] {
  const w = leftBehindBy.get(docId) ?? [];
  leftBehindBy.delete(docId);
  return w;
}

/** Folds `set` into the baseline. */
function acceptSet(docId: string, r: DocReview, set: Change[]): void {
  noteLeftBehind("accept", docId, set);
  noteDecided(
    docId,
    set.map((x) => x.id),
  );
  const { baseline, lanes } = acceptWithLanes(r.baseline, r.lanes, set);
  patchReview(docId, { baseline, lanes, focusedId: null });
  persistBaseline(docId);
  recompute(docId);
  // Audit: when the last change is accepted, everything up to HEAD has been reviewed.
  if (r.audit && getReview(docId)!.changes.length === 0) void movePointerToHead(docId);
}

/**
 * Puts `text` (`set` rejected in `d.text`) into the editor as one undo step, with the lanes kept
 * exact (see {@link rejectWithLanes}).
 */
export function applyRejection(docId: string, set: Change[], from?: string): string {
  const r = getReview(docId)!;
  const d = doc(docId)!;
  const base = from ?? d.text;
  const { text, lanes } = rejectWithLanes(base, r.lanes, set);
  if (base === d.text && text !== d.text) expectedLanes.set(docId, { from: d.text, to: text, lanes });
  applyThroughEditor(docId, text, "base");
  flushEditors(docId);
  expectedLanes.delete(docId);
  return text;
}

/**
 * Accepts a change, and the changes that hold the other half of its footnotes; returns them all, it
 * first. `seen`: the prints ({@link decisionPrint}) of the set as it was shown; when the set is not
 * that any more, nothing is decided (it throws).
 */
export function acceptChange(docId: string, changeId: string, seen?: readonly string[]): Change[] {
  const { r } = freshChanges(docId);
  const c = r.changes.find((x) => x.id === changeId);
  if (!c) throw new Error(staleMessage(changeId));
  const set = decisionSet(r.changes, [c]);
  checkSeen(set, seen);
  acceptSet(docId, r, set);
  return [c, ...set.filter((x) => x !== c)];
}

/** Accepts several listed changes at once (a stack's "Accept block"); `seen` as for {@link acceptChange}. */
export function acceptSome(docId: string, changeIds: readonly string[], seen?: readonly string[]): number {
  const { r } = freshChanges(docId);
  const picked = changeIds.map((id) => {
    const c = r.changes.find((x) => x.id === id);
    if (!c) throw new Error(staleMessage(id));
    return c;
  });
  if (!picked.length) return 0;
  const set = decisionSet(r.changes, picked);
  checkSeen(set, seen);
  acceptSet(docId, r, set);
  return set.length;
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
  const held = new Set<string>();
  for (;;) {
    const c = freshChanges(d.id).r.changes.find((x) => x.origin === "incoming" && !held.has(decisionPrint(x)));
    if (!c) return n;
    try {
      n += acceptChange(d.id, c.id).length;
    } catch {
      // Half a footnote (round 3, item 7): it stays listed, to be decided with its other half.
      held.add(decisionPrint(c));
    }
  }
}

export function rejectChange(docId: string, changeId: string, seen?: readonly string[]): Change[] {
  const { r } = freshChanges(docId);
  const c = r.changes.find((x) => x.id === changeId);
  if (!c) throw new Error(staleMessage(changeId));
  const set = decisionSet(r.changes, [c]);
  checkSeen(set, seen);
  noteLeftBehind("reject", docId, set);
  noteDecided(
    docId,
    set.map((x) => x.id),
  );
  patchReview(docId, { focusedId: null });
  applyRejection(docId, set);
  recompute(docId);
  return [c, ...set.filter((x) => x !== c)];
}

/** The text `rejectChange` / `rejectAll` would leave, without applying it (a `propose` file turns that into a proposal). */
export function rejectedText(docId: string, changeId: string | "all", seen?: readonly string[]): string {
  const { r, d } = freshChanges(docId);
  if (changeId === "all") {
    noteLeftBehind("reject", docId, r.changes);
    return rejectMany(d.text, r.changes);
  }
  const c = r.changes.find((x) => x.id === changeId);
  if (!c) throw new Error(staleMessage(changeId));
  const set = decisionSet(r.changes, [c]);
  checkSeen(set, seen);
  noteLeftBehind("reject", docId, set);
  return rejectMany(d.text, set);
}

export function acceptAll(docId: string): number {
  const { r, d } = freshChanges(docId);
  const n = r.changes.length;
  noteLeftBehind("accept", docId, r.changes);
  noteDecided(docId, r.changes.map((c) => c.id));
  patchReview(docId, { baseline: d.text, lanes: lanesInit(d.text.length), focusedId: null });
  persistBaseline(docId);
  recompute(docId);
  if (r.audit) void movePointerToHead(docId);
  return n;
}

/** Reverts several listed changes at once (Reject all of what the bar showed); `seen` as for {@link acceptChange}. */
export function rejectSome(docId: string, changeIds: readonly string[], seen?: readonly string[]): number {
  const { r } = freshChanges(docId);
  const picked = changeIds.map((id) => {
    const c = r.changes.find((x) => x.id === id);
    if (!c) throw new Error(staleMessage(id));
    return c;
  });
  if (!picked.length) return 0;
  const set = decisionSet(r.changes, picked);
  checkSeen(set, seen);
  noteLeftBehind("reject", docId, set);
  noteDecided(
    docId,
    set.map((c) => c.id),
  );
  patchReview(docId, { focusedId: null });
  applyRejection(docId, set);
  recompute(docId);
  return set.length;
}

export function rejectAll(docId: string): number {
  const { r } = freshChanges(docId);
  const n = r.changes.length;
  noteLeftBehind("reject", docId, r.changes);
  noteDecided(docId, r.changes.map((c) => c.id));
  patchReview(docId, { focusedId: null });
  applyRejection(docId, r.changes);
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
  keepFirstOpened(docId);
  resetLedger(docId);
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

/**
 * The record and text of a document now, taken right after a decision: its Undo compares with it to
 * see whether anything was written since (round 7).
 */
export function recordPrint(docId: string): string {
  const r = getReview(docId);
  return `${writes.get(docId)?.n ?? 0}\u0000${r ? serializeLanes(r.lanes) : ""}\u0000${doc(docId)?.text ?? ""}`;
}

/**
 * The record an Undo brings back: `was`'s, but when anything was written since the decision (its
 * record is no longer `since`), what it would give to you is Writer not known (round 7, Astra: an
 * agent took your sentence out and put it back; the Undo must not give it to you).
 */
function wasLanes(docId: string, was: ReviewMoment, since: string | undefined): Lanes {
  return since !== undefined && recordPrint(docId) === since ? was.lanes : withoutYou(was.lanes);
}

/** Brings back the baseline of an earlier moment (typing since then stays, as the user's). */
export function restoreBaseline(docId: string, was: ReviewMoment, since?: string): void {
  flushEditors(docId);
  const { r, d } = need(docId);
  samePointer(docId, was);
  patchReview(docId, { baseline: was.baseline, origin: was.origin, audit: was.audit, lanes: carryLanes(wasLanes(docId, was, since), was.text, r.lanes, d.text), focusedId: null });
  persistBaseline(docId);
  recompute(docId);
}

/**
 * Takes back a revert: `was` is the moment before it, `after` the text it left. The text returns
 * with the attribution it had, so that rejected agent text does not come back as the user's.
 */
export function restoreReverted(docId: string, was: ReviewMoment, after: string, since?: string): void {
  flushEditors(docId);
  const { d } = need(docId);
  samePointer(docId, was);
  const back = wasLanes(docId, was, since);
  const merged = d.text === after ? ({ ok: true, text: was.text } as const) : merge3(after, d.text, was.text);
  if (!merged.ok) throw new Error("The text has changed there since, so it cannot be put back like this. Use ⌘Z, or Versions.");
  applyThroughEditor(docId, merged.text, "app");
  flushEditors(docId);
  patchReview(docId, { lanes: carryLanes(back, was.text, getReview(docId)!.lanes, doc(docId)!.text), focusedId: null });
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
  (window as unknown as { __amarkReview?: unknown }).__amarkReview = { useReview, useSession, selectItem, useComments, getCommentBackend, markdownForExport, resolveConflict, acceptChange, rejectChange };
  setLedgerPersist(scheduleLedger);
  const offSession = startSession();
  const offPending = startPending((changed) => reviewIpc.onFileChanged(() => changed()));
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
  const unsubGenerations = watchBaselines();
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
    offSession();
    offPending();
    setLedgerPersist(() => undefined);
    offKeys();
    registerTrackChangesExporter(null);
    unsubDocs();
    unsubGenerations();
    unsubSettings();
    setDiskDiffersHandler(null);
    unlisten();
  };
}
