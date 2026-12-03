/**
 * UI-bridge handlers for the M3a tools: versions, comments, review. Registered in handlers.ts.
 * Comment ids are positional (valid until the next edit); change ids carry a content hash and are refused once stale.
 */
import { agentName } from "../features/comments/store";
import { reviewIpc } from "../lib/ipc";
import { activeDoc, docTitle, useDocuments, type Doc } from "../stores/documents";
import { addCommentToText, replyInText, resolveInText } from "../features/comments/actions";
import { gateAccept, gateWrite, proposeText } from "./policyGate";
import { addCommentRaw, addReplyRaw, contextAround, deleteCommentRaw, findAnchor, nowIso, parseComments, visibleText } from "../features/comments/markers";
import { acceptAll, acceptChange, decisionOf, recompute, rejectAll, rejectChange, rejectedText, setBaseline, takeLeftBehind } from "../features/review/service";
import { decisionPrint, decisionSet } from "../features/review/footnotes";
import { getReview } from "../features/review/store";
import { decisionReply, needsApprovalFresh } from "../features/review/decide";
import { modeOf } from "../features/policy/store";
import { loadVersions, restoreVersion, saveVersion, versionLabel } from "../features/versions/store";
import { editNote, NO_CTX, resolvePath, type Args, type Handler } from "./handlers";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function str(args: Args, key: string): string | undefined {
  const v = args[key];
  return typeof v === "string" && v !== "" ? v : undefined;
}
function num(args: Args, key: string): number | undefined {
  const v = args[key];
  return typeof v === "number" ? v : undefined;
}

export async function fileDoc(path: string | undefined): Promise<Doc & { path: string }> {
  let d: Doc | undefined;
  const docs = useDocuments.getState().docs;
  if (!path) d = activeDoc();
  else d = docs.find((x) => x.id === path) ?? docs.find((x) => x.path === resolvePath(path));
  if (!d && path) {
    const id = await useDocuments.getState().openFile(resolvePath(path), { activate: false, by: "agent" });
    for (let i = 0; i < 50 && id; i++) {
      const cur = useDocuments.getState().docs.find((x) => x.id === id);
      if (cur?.status === "ready") {
        d = cur;
        break;
      }
      await sleep(40);
    }
  }
  if (!d) throw new Error(path ? `Could not open ${path}.` : "No document is open. Pass a path.");
  if (d.kind !== "file" || !d.path) throw new Error(`${docTitle(d)} is an unsaved draft; versions, review and file-based tools need a saved file.`);
  return d as Doc & { path: string };
}

/** Wait until the review state of a freshly opened document is loaded. */
export async function tracked(path: string | undefined): Promise<Doc & { path: string }> {
  const d = await fileDoc(path);
  for (let i = 0; i < 75; i++) {
    if (getReview(d.id)?.loaded) break;
    await sleep(40);
  }
  if (!getReview(d.id)?.loaded) throw new Error(`Review state of ${docTitle(d)} is not available yet; try again.`);
  return d;
}

const current = (id: string): Doc => useDocuments.getState().docs.find((x) => x.id === id)!;

/**
 * Saved version `id` of `d`. Ids count across the whole database: only one that is this document's
 * is read, so that a number does not fetch the text of some other file.
 */
async function versionOf(d: Doc & { path: string }, id: number) {
  if (!(await loadVersions(d.path)).some((m) => m.id === id)) throw new Error(`${docTitle(d)} has no saved version ${id} (see list_versions).`);
  return reviewIpc.snapshotGet(id);
}

const PATH = "path";

// ---- versions ----

const list_versions: Handler = async (args) => {
  const d = await fileDoc(str(args, PATH));
  const list = await loadVersions(d.path);
  return {
    document: d.path,
    versions: list.map((m) => ({ id: m.id, name: m.name, label: versionLabel(m), cause: m.cause, created: m.inserted_at, bytes: m.size })),
  };
};

const save_version: Handler = async (args, ctx = NO_CTX) => {
  const d = await fileDoc(str(args, PATH));
  ctx.throwIfCancelled();
  const m = await saveVersion(d.id, str(args, "name"));
  return `Saved version ${m.id}${m.name ? ` “${m.name}”` : ""} of ${d.path}.`;
};

const show_version: Handler = async (args) => {
  const d = await fileDoc(str(args, PATH));
  const id = num(args, "id");
  if (id === undefined) throw new Error("id is required (see list_versions).");
  const s = await versionOf(d, id);
  return `${d.path} — version ${s.id} (${versionLabel(s)}, ${s.inserted_at})\n---\n${s.content}`;
};

const restore_version: Handler = async (args, ctx = NO_CTX) => {
  const d = await fileDoc(str(args, PATH));
  const id = num(args, "id");
  if (id === undefined) throw new Error("id is required (see list_versions).");
  const snap = await versionOf(d, id);
  ctx.throwIfCancelled();
  if ((await gateWrite(d, "restore_version")) === "propose") return proposeText(d, snap.content, `Restore saved version ${id} (${versionLabel(snap)})`);
  // The agent's own edit (round 7, Fable A): a restore by an agent is never the user's text.
  const noted = editNote(d, args);
  await restoreVersion(d.id, id, () => ctx.throwIfCancelled(), `a:${noted.id}`);
  await noted.store();
  return `Restored version ${id} into ${d.path}. The previous text was saved as a version first, and the restore is one undo step.`;
};

// ---- comments ----

const list_comments: Handler = async (args) => {
  const d = await fileDoc(str(args, PATH));
  const text = current(d.id).text;
  const comments = parseComments(text);
  return {
    document: d.path,
    comments: comments.map((c) => ({
      id: c.id,
      author: c.author ?? null,
      time: c.time ?? null,
      body: c.body,
      anchor_text: visibleText(text.slice(c.anchorFrom, c.anchorTo)).text,
      line: text.slice(0, c.anchorFrom).split("\n").length,
      replies: c.replies.map((r) => ({ author: r.author ?? null, time: r.time ?? null, body: r.body })),
    })),
  };
};

const add_comment: Handler = async (args, ctx = NO_CTX) => {
  const d = await fileDoc(str(args, PATH));
  const anchor = str(args, "anchor_text");
  const body = str(args, "body");
  if (!anchor || !body) throw new Error("anchor_text and body are required.");
  const occurrence = num(args, "occurrence") ?? 1;
  ctx.throwIfCancelled();
  const text = current(d.id).text;
  const f = findAnchor(text, anchor, occurrence);
  if (!f) {
    const first = findAnchor(text, anchor, 1);
    throw new Error(
      first
        ? `anchor_text occurs ${first.count} time(s); occurrence ${occurrence} does not exist.`
        : "anchor_text was not found in the document (comment markers are ignored when matching; the match is exact and case-sensitive).",
    );
  }
  if (f.count > 1 && args.occurrence === undefined) {
    throw new Error(`anchor_text occurs ${f.count} times; pass occurrence (1-${f.count}) or a longer anchor_text so the comment lands on the right one.`);
  }
  ctx.throwIfCancelled();
  const author = str(args, "author") ?? agentName(str(args, "_agent"));
  const entry = { author, time: nowIso(), body };
  if ((await gateWrite(d, "add_comment", { commentOk: true })) === "propose") return proposeText(d, addCommentRaw(text, f.from, f.to, entry).text, `Comment on “${anchor.slice(0, 60)}”: ${body.slice(0, 200)}`);
  addCommentToText(d.id, f.from, f.to, entry);
  await sleep(40);
  const after = parseComments(current(d.id).text);
  const added = after.find((c) => c.body === body && (c.author ?? "") === author);
  return `Added comment ${added?.id ?? "(see list_comments)"} on “${anchor}” in ${d.path}.`;
};

const reply_comment: Handler = async (args, ctx = NO_CTX) => {
  const d = await fileDoc(str(args, PATH));
  const id = str(args, "id");
  const body = str(args, "body");
  if (!id || !body) throw new Error("id and body are required (ids from list_comments).");
  ctx.throwIfCancelled();
  const entry = { author: str(args, "author") ?? agentName(str(args, "_agent")), time: nowIso(), body };
  if ((await gateWrite(d, "reply_comment", { commentOk: true })) === "propose") return proposeText(d, addReplyRaw(current(d.id).text, id, entry), `Reply to comment ${id}: ${body.slice(0, 200)}`);
  replyInText(d.id, id, entry);
  return `Replied to ${id} in ${d.path}.`;
};

const resolve_comment: Handler = async (args, ctx = NO_CTX) => {
  const d = await fileDoc(str(args, PATH));
  const id = str(args, "id");
  if (!id) throw new Error("id is required (ids from list_comments).");
  ctx.throwIfCancelled();
  if ((await gateWrite(d, "resolve_comment")) === "propose") return proposeText(d, deleteCommentRaw(current(d.id).text, id), `Resolve comment thread ${id}`);
  resolveInText(d.id, id);
  return `Resolved ${id} in ${d.path}: the thread was removed and the anchored text kept. Comment ids have been renumbered; call list_comments again.`;
};

// ---- review ----

/**
 * What each list_changes showed: for each id, the prints of the set a decision on it takes (it and its
 * `decided_with`). Every call is its own snapshot, named by a token the listed ids carry
 * (`ch3-ab12cd@s7`), so two chats listing the same document never stand in for each other (round 4,
 * item 4). accept_change / reject_change are refused when the set is not the one listed (round 3).
 */
const snapshots = new Map<string, { docId: string; prints: Map<string, string[]> }>();
const MAX_SNAPSHOTS = 200;

/** A token for a list nobody can guess or count on (round 5, item 3). */
function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return `s${[...bytes].map((x) => x.toString(16).padStart(2, "0")).join("")}`;
}

const AGAIN = "Call list_changes again and use an id from that list.";

/** A listed id: the change's id and the snapshot it was listed in (none for a bare id). */
function splitId(id: string): { id: string; snap: string | null } {
  const at = id.lastIndexOf("@");
  return at < 0 ? { id, snap: null } : { id: id.slice(0, at), snap: id.slice(at + 1) };
}

/**
 * The set the agent saw for `id`, from the list_changes that gave it. An id without its list, or of a
 * list AMark no longer has (another document's, or dropped after 200 newer lists), is refused: what
 * the agent saw cannot be known, so nothing is decided (round 5, item 3).
 */
function seenByAgent(docId: string, listedId: string): { id: string; seen: string[] } {
  const { id, snap } = splitId(listedId);
  if (snap === null) throw new Error(`Change ${listedId} does not say which list it came from. ${AGAIN}`);
  const s = snapshots.get(snap);
  const seen = s && s.docId === docId ? s.prints.get(id) : undefined;
  if (!seen) throw new Error(`Change ${listedId} is not from a list of this document that AMark still has. ${AGAIN}`);
  return { id, seen };
}

const list_changes: Handler = async (args) => {
  const d = await tracked(str(args, PATH));
  recompute(d.id);
  const r = getReview(d.id)!;
  const snap = newToken();
  snapshots.set(snap, { docId: d.id, prints: new Map(r.changes.map((c) => [c.id, decisionSet(r.changes, [c]).map(decisionPrint)])) });
  if (snapshots.size > MAX_SNAPSHOTS) snapshots.delete(snapshots.keys().next().value as string);
  const listedId = (id: string) => `${id}@${snap}`;
  const text = current(d.id).text;
  const audit = r.audit;
  return {
    document: d.path,
    mode: modeOf(d.path),
    baseline: { kind: r.origin.kind, ref: r.origin.ref, label: r.origin.label },
    conflict: r.conflict ? "The file changed outside AMark and could not be merged; the user must resolve it." : null,
    // Audit mode: the review is git based. `commits` are the commits since the user last reviewed (oldest first);
    // each change names the commits that wrote it, and `uncommitted` marks text that is only in the working tree.
    ...(audit
      ? {
          audit: {
            reviewed: audit.reviewed,
            head: audit.head,
            commits: audit.commits.map((c) => ({ hash: c.hash, short: c.short, author: c.author, coauthors: c.coauthors, subject: c.subject, date: c.date })),
          },
        }
      : {}),
    changes: r.changes.map((c) => ({
      id: listedId(c.id),
      kind: c.kind,
      origin: c.origin,
      ...(c.unproven ? { writer_not_known: true } : {}),
      ...(audit && c.attribution ? { commits: c.attribution.commits, uncommitted: c.attribution.uncommitted } : {}),
      old_text: c.oldText,
      new_text: c.newText,
      ...(c.partners?.length ? { decided_with: c.partners.map(listedId) } : {}),
      line: text.slice(0, c.curFrom).split("\n").length,
      context: contextAround(text, c.curFrom, c.curTo),
    })),
    note: "Ids carry a hash of the hunk and its position: after any change to the document or baseline an old id is refused (\"changes moved\"); list the changes again. A change with decided_with is accepted or rejected together with those changes (they hold the other half of a footnote it adds). An id names this list (after the @): a decision takes the change as this list showed it, or is refused.",
  };
};

/** Text written outside AMark that the user has not approved is the user's to decide, in the banner (N2-09). */
const UNAPPROVED =
  "This file has text written outside AMark that the user has not approved. Only the user can approve or revert it, in the banner above the document; accepting it is refused.";

/** What the decision left of a footnote, for the agent (round 4: said, never refused). */
function leftWords(docId: string): string {
  const w = takeLeftBehind(docId);
  return w.length ? ` Note: ${w.join("; ")}.` : "";
}

/** The same for a proposed rejection, in its description: what the text would be left with (round 5, item 7). */
function wouldLeave(docId: string): string {
  const w = takeLeftBehind(docId).map((x) => x.replace(" now has ", " would then have "));
  return w.length ? `. Note: ${w.join("; ")}` : "";
}

const accept_change: Handler = async (args, ctx = NO_CTX) => {
  const d = await tracked(str(args, PATH));
  const id = str(args, "id");
  if (!id) throw new Error("id is required (see list_changes).");
  ctx.throwIfCancelled();
  await gateAccept(d, "accept_change");
  // Outside text that is not approved is refused first, whatever the id says.
  const c = getReview(d.id)?.changes.find((x) => x.id === splitId(id).id);
  if (c && (await needsApprovalFresh(d.id, c))) throw new Error(UNAPPROVED);
  const { id: plain, seen } = seenByAgent(d.id, id);
  ctx.throwIfCancelled();
  const set = acceptChange(d.id, plain, seen);
  return `${decisionReply("Accepted", set.map((c) => c.id))}: now part of the baseline.${leftWords(d.id)} Call list_changes again for fresh ids.`;
};

const reject_change: Handler = async (args, ctx = NO_CTX) => {
  const d = await tracked(str(args, PATH));
  const id = str(args, "id");
  if (!id) throw new Error("id is required (see list_changes).");
  ctx.throwIfCancelled();
  const { id: plain, seen } = seenByAgent(d.id, id);
  if ((await gateWrite(d, "reject_change")) === "propose") {
    const along = decisionOf(d.id, [plain]).filter((c) => c.id !== plain).map((c) => c.id);
    const text = rejectedText(d.id, plain, seen);
    const left = wouldLeave(d.id);
    return proposeText(d, text, (along.length ? `Reject the change ${plain} and ${along.join(" and ")} (the other half of a footnote it adds), reverting them to the baseline text` : `Reject the change ${plain} (revert it to the baseline text)`) + left);
  }
  const set = rejectChange(d.id, plain, seen);
  await sleep(40);
  return `${decisionReply("Rejected", set.map((c) => c.id))}: the text was reverted (one undo step).${leftWords(d.id)} Call list_changes again for fresh ids.`;
};

const accept_all: Handler = async (args, ctx = NO_CTX) => {
  const d = await tracked(str(args, PATH));
  ctx.throwIfCancelled();
  await gateAccept(d, "accept_all");
  if (await needsApprovalFresh(d.id)) throw new Error(UNAPPROVED);
  ctx.throwIfCancelled();
  return `Accepted ${acceptAll(d.id)} change(s) in ${d.path}.${leftWords(d.id)}`;
};

const reject_all: Handler = async (args, ctx = NO_CTX) => {
  const d = await tracked(str(args, PATH));
  ctx.throwIfCancelled();
  if ((await gateWrite(d, "reject_all")) === "propose") {
    const text = rejectedText(d.id, "all");
    return proposeText(d, text, `Reject every pending change (revert to the baseline text)${wouldLeave(d.id)}`);
  }
  const n = rejectAll(d.id);
  await sleep(40);
  return `Rejected ${n} change(s) in ${d.path}.${leftWords(d.id)}`;
};

const set_baseline: Handler = async (args, ctx = NO_CTX) => {
  const d = await tracked(str(args, PATH));
  await gateAccept(d, "set_baseline");
  if (await needsApprovalFresh(d.id)) throw new Error(UNAPPROVED);
  const version = num(args, "version_id");
  if (version !== undefined) {
    const s = await versionOf(d, version);
    ctx.throwIfCancelled();
    setBaseline(d.id, s.content, { kind: "version", ref: String(s.id), label: s.name ?? `Version ${s.id}` });
    return `Review baseline of ${d.path} is now version ${version}.`;
  }
  ctx.throwIfCancelled();
  setBaseline(d.id, current(d.id).text);
  return `Review baseline of ${d.path} is now the current text (no changes pending).`;
};

export const reviewHandlers: Record<string, Handler> = {
  list_versions,
  save_version,
  show_version,
  restore_version,
  list_comments,
  add_comment,
  reply_comment,
  resolve_comment,
  list_changes,
  accept_change,
  reject_change,
  accept_all,
  reject_all,
  set_baseline,
};


