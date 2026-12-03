/**
 * Handlers behind the `amark` command line tool and `amark mcp` (Rust: `src-tauri/src/cli`). The
 * app's CLI server forwards each endpoint as the bridge tool `cli_<name>`; the answers are plain
 * JSON with a versioned `schema` field (`amark.review/1`, `amark.diff/1`, ...).
 *
 * Read-only except `cli_open`. A document that is not open yet is loaded as a background tab so
 * the review state (baseline, provenance) is the same one the user would see.
 */
import { ipc, reviewIpc } from "../lib/ipc";
import { canonical, docTitle, useDocuments, type Doc } from "../stores/documents";
import { useFolder } from "../stores/folder";
import { contextAround } from "../features/comments/markers";
import { computeChanges, type Change } from "../features/review/changes";
import { granularity } from "../features/review/service";
import { getReview } from "../features/review/store";
import { loadVersions, versionLabel } from "../features/versions/store";
import { gitLabel } from "../features/git/actions";
import { gitIpc } from "../features/git/ipc";
import { followTransfer, prepareTransfer } from "../features/git/transfer";
import { handlers, resolvePath, type Args, type Handler } from "./handlers";
import { fileDoc, reviewHandlers, tracked } from "./reviewHandlers";

const str = (a: Args, k: string) => (typeof a[k] === "string" && a[k] !== "" ? (a[k] as string) : undefined);

const lineOf = (text: string, offset: number) => text.slice(0, offset).split("\n").length;
const current = (id: string): Doc => useDocuments.getState().docs.find((x) => x.id === id)!;

// ---- refs ----

export interface ResolvedRef {
  ref: string;
  label: string;
  text: string;
}

/** `current | baseline | <n> | v<n> | git:<rev>` of a saved document. */
export async function resolveRef(d: Doc & { path: string }, ref: string): Promise<ResolvedRef> {
  const r = ref.trim();
  if (r === "current") return { ref: "current", label: "current text", text: current(d.id).text };
  if (r === "baseline") {
    const t = await tracked(d.path);
    const rv = getReview(t.id)!;
    return { ref: "baseline", label: `baseline (${rv.origin.label ?? rv.origin.kind})`, text: rv.baseline };
  }
  const v = /^v?(\d+)$/i.exec(r);
  if (v) {
    const id = Number(v[1]);
    const list = await loadVersions(d.path);
    const meta = list.find((m) => m.id === id);
    if (!meta) throw new Error(`${docTitle(d)} has no saved version ${id}. Run \`amark versions\` to list them.`);
    const s = await reviewIpc.snapshotGet(id);
    return { ref: `v${id}`, label: `version ${id} (${versionLabel(s)})`, text: s.content };
  }
  if (r.startsWith("git:")) {
    const rev = r.slice(4);
    if (!rev) throw new Error("git: needs a revision, for example git:HEAD~1");
    const f = await gitIpc.show(d.path, rev);
    return { ref: r, label: f.lossy ? `${gitLabel(f)} (not valid UTF-8: shown lossy)` : gitLabel(f), text: f.content };
  }
  throw new Error(`Unknown ref '${ref}'. Use current, baseline, a version number, or git:<rev>.`);
}

function changeJson(c: Change, text: string) {
  return {
    id: c.id,
    kind: c.kind,
    old_text: c.oldText,
    new_text: c.newText,
    line: lineOf(text, c.curFrom),
    context: contextAround(text, c.curFrom, c.curTo),
  };
}

// ---- commands ----

const cli_documents: Handler = async (args) => {
  const { docs, activeId } = useDocuments.getState();
  const openOnly = args.open_only === true;
  const top = typeof args.top === "number" && args.top > 0 ? Math.floor(args.top) : undefined;
  const out: Array<{ path: string; title: string; state: string; dirty: boolean; opened_at?: string }> = [];
  const seen = new Set<string>();
  for (const d of docs) {
    if (d.kind !== "file" || !d.path) continue;
    seen.add(d.path);
    out.push({ path: d.path, title: docTitle(d), state: d.id === activeId ? "active" : "open", dirty: d.text !== d.savedText });
  }
  if (!openOnly) {
    const recents = await ipc.recentsList("file", 100);
    for (const r of recents) {
      if (seen.has(r.path)) continue;
      const kind = await ipc.pathKind(r.path);
      out.push({ path: r.path, title: r.path.split("/").pop() ?? r.path, state: kind === "missing" ? "missing" : "recent", dirty: false, opened_at: r.opened_at });
    }
  }
  return { schema: "amark.documents/1", folder: useFolder.getState().folder, documents: top ? out.slice(0, top) : out };
};

const cli_review: Handler = async (args) => {
  const d = await tracked(str(args, "path"));
  const changes = (await reviewHandlers.list_changes!({ path: d.path })) as {
    document: string;
    mode: string;
    audit?: unknown;
    baseline: { kind: string; ref: string | null; label: string | null };
    conflict: string | null;
    changes: Array<{ origin: string }>;
  };
  const comments = (await reviewHandlers.list_comments!({ path: d.path })) as { comments: unknown[] };
  const origin = str(args, "origin");
  const filtered = origin ? changes.changes.filter((c) => c.origin === origin) : changes.changes;
  return {
    schema: "amark.review/1",
    document: d.path,
    mode: changes.mode,
    ...(changes.audit ? { audit: changes.audit } : {}),
    baseline: changes.baseline,
    conflict: changes.conflict,
    origin_filter: origin ?? null,
    pending: filtered.length,
    changes: filtered,
    comments: comments.comments,
  };
};

const cli_versions: Handler = async (args) => {
  const d = await fileDoc(str(args, "path"));
  const saved = (await loadVersions(d.path)).map((m) => ({
    ref: `v${m.id}`,
    kind: "saved",
    id: m.id,
    name: m.name,
    label: versionLabel(m),
    cause: m.cause,
    created: m.inserted_at,
    bytes: m.size,
  }));
  let commits: Array<Record<string, unknown>> = [];
  let repo: string | null = null;
  try {
    const log = await gitIpc.log(d.path, 50);
    if (log) {
      repo = log.root;
      commits = log.commits.map((c) => ({ ref: `git:${c.short}`, kind: "git", hash: c.hash, label: c.subject, author: c.author, created: c.date }));
    }
  } catch {
    // git trouble must not hide the saved versions
  }
  const all = [...saved, ...commits].sort((a, b) => Date.parse(String(b.created)) - Date.parse(String(a.created)));
  return {
    schema: "amark.versions/1",
    document: d.path,
    git_repository: repo,
    versions: [
      { ref: "current", kind: "working", label: "Text in the editor", created: null },
      { ref: "baseline", kind: "working", label: "Review baseline", created: null },
      ...all,
    ],
  };
};

const cli_show: Handler = async (args) => {
  const d = await fileDoc(str(args, "path"));
  const at = str(args, "at") ?? "current";
  const r = await resolveRef(d, at);
  return { schema: "amark.show/1", document: d.path, at: r.ref, label: r.label, text: r.text };
};

const cli_diff: Handler = async (args) => {
  const d = await fileDoc(str(args, "path"));
  const from = str(args, "from");
  if (!from) throw new Error("from is required (current, baseline, a version number or git:<rev>).");
  const a = await resolveRef(d, from);
  const b = await resolveRef(d, str(args, "to") ?? "current");
  const { changes, identical } = computeChanges({ baseline: a.text, current: b.text, granularity: granularity() });
  return {
    schema: "amark.diff/1",
    document: d.path,
    from: { ref: a.ref, label: a.label },
    to: { ref: b.ref, label: b.label },
    identical,
    changes: changes.map((c) => changeJson(c, b.text)),
  };
};

const cli_open: Handler = async (args) => {
  const targets = Array.isArray(args.targets) ? (args.targets as Array<Record<string, unknown>>) : [];
  const opened: string[] = [];
  const failed: Array<{ path: string; error: string }> = [];
  for (const t of targets) {
    const p = typeof t.path === "string" ? t.path : "";
    try {
      const abs = await canonical(resolvePath(p));
      const kind = await ipc.pathKind(abs);
      if (kind === "dir") await useFolder.getState().openFolder(abs);
      else if (kind === "file") {
        await handlers.open_document!({ path: abs, line: typeof t.line === "number" ? t.line : undefined, heading: typeof t.heading === "string" ? t.heading : undefined });
      } else throw new Error("no such file or folder");
      opened.push(abs);
    } catch (e) {
      failed.push({ path: p, error: e instanceof Error ? e.message : String(e) });
    }
  }
  if (opened.length === 0 && failed.length) throw new Error(failed.map((f) => `${f.path}: ${f.error}`).join("; "));
  return { schema: "amark.open/1", opened, failed };
};

// `amark cp` / `mv` do the file work themselves; the app saves first and follows afterwards.
const transferArgs = (args: Args) => {
  const operation = str(args, "operation");
  const from = str(args, "from");
  const to = str(args, "to");
  if ((operation !== "move" && operation !== "copy") || !from || !to) throw new Error("operation (move or copy), from and to are required.");
  return { operation: operation as "move" | "copy", from: resolvePath(from), to: resolvePath(to) };
};

const cli_prepare_transfer: Handler = async (args) => {
  const t = transferArgs(args);
  await prepareTransfer(t.from, t.to);
  return { ready: true };
};

const cli_transferred: Handler = async (args) => {
  const t = transferArgs(args);
  await followTransfer(t.operation, t.from, t.to);
  return { followed: true };
};

export const cliHandlers: Record<string, Handler> = { cli_documents, cli_review, cli_versions, cli_show, cli_diff, cli_open, cli_prepare_transfer, cli_transferred };
