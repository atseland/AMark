import { useUi } from "../../stores/ui";
import { useDocuments } from "../../stores/documents";
import { errorMessage } from "../../lib/ipc";
import { setBaseline } from "../review/service";
import { getReview } from "../review/store";
import { useVersions } from "../versions/store";
import { gitIpc, type Commit, type ShownFile } from "./ipc";
import { shortRef } from "./store";

export function gitLabel(f: Pick<ShownFile, "rev" | "short" | "subject">): string {
  const subject = f.subject.length > 48 ? `${f.subject.slice(0, 47)}…` : f.subject;
  const named = f.rev === "HEAD" ? "last commit" : f.rev === "HEAD~1" ? "the commit before" : shortRef(f.rev);
  const rev = /^[0-9a-f]{7,40}$/i.test(f.rev) ? "" : `${named} · `;
  return `${rev}${f.short}${subject ? ` ${subject}` : ""}`;
}

function filePath(docId: string): string {
  const d = useDocuments.getState().docs.find((x) => x.id === docId);
  if (!d || d.kind !== "file" || !d.path) throw new Error("Save the draft as a file first; git works on files.");
  return d.path;
}

/** Shows a commit's version of the document read-only in place of the editor. */
export async function viewCommit(docId: string, c: Pick<Commit, "hash" | "path">): Promise<void> {
  const f = await gitIpc.show(filePath(docId), c.hash, c.path);
  if (f.lossy) useUi.getState().notify("That version is not valid UTF-8 text; it is shown with replacement characters and cannot be restored or used as a baseline.", "error");
  useVersions.setState((s) => ({
    viewing: {
      ...s.viewing,
      [docId]: {
        snapshot: { id: -1, name: gitLabel(f), cause: "git", inserted_at: f.date, size: f.content.length, content: f.content },
        compare: false,
        git: { hash: f.hash, short: f.short, lossy: f.lossy },
      },
    },
  }));
}

/** Review baseline = the document as of a git revision (origin kind "git"). */
export async function setBaselineToGitRef(docId: string, rev: string, atPath?: string | null, ctx?: { throwIfCancelled: () => void }): Promise<ShownFile> {
  ctx?.throwIfCancelled();
  if (!getReview(docId)) throw new Error("This document is not tracked for review yet.");
  const f = await gitIpc.show(filePath(docId), rev, atPath);
  if (f.lossy) throw new Error(`${f.path} at ${f.rev} is not valid UTF-8 text, so it cannot be used as a review baseline.`);
  // Nothing may change after the caller gave up (agent cancelled / timed out).
  ctx?.throwIfCancelled();
  if (!getReview(docId)) throw new Error("This document is not tracked for review yet.");
  setBaseline(docId, f.content, { kind: "git", ref: f.hash, label: gitLabel(f) });
  return f;
}

export async function setBaselineInteractive(docId: string, rev: string, atPath?: string | null): Promise<void> {
  try {
    const f = await setBaselineToGitRef(docId, rev, atPath);
    useUi.getState().notify(`The review now compares with ${gitLabel(f)}.`);
  } catch (e) {
    useUi.getState().notify(errorMessage(e), "error");
  }
}
