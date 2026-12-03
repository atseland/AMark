import { useEffect } from "react";
import { errorMessage } from "../../lib/ipc";
import { useUi } from "../../stores/ui";
import { useReview } from "../review/store";
import { toggleCompare } from "../versions/store";
import { setBaselineInteractive, viewCommit } from "./actions";
import { loadCommits, useGit } from "./store";

function fail(e: unknown) {
  useUi.getState().notify(errorMessage(e), "error");
}

/** "Git history" part of the Versions drawer: the commits that touched this file (git log --follow). */
export function GitHistory({ docId, path }: { docId: string; path: string }) {
  const list = useGit((s) => s.commits[path]);
  const err = useGit((s) => s.commitsError[path]);
  const epoch = useGit((s) => s.epoch);
  const review = useReview((s) => s.byDoc[docId]);
  useEffect(() => {
    void loadCommits(path);
  }, [path, epoch]);

  if (err) return <div className="border-t border-line px-3 py-2 text-[11.5px] text-faint">Git history unavailable: {err}</div>;
  if (!list) return null; // not loaded yet, or not in a repository
  return (
    <div className="border-t border-line" data-testid="git-history">
      <div className="flex items-center px-3 pt-2 pb-1 text-[11px] tracking-wide text-faint uppercase">
        <span className="flex-1">Git history</span>
        <span className="normal-case">{list.commits.length} commit{list.commits.length === 1 ? "" : "s"}</span>
      </div>
      {list.commits.length === 0 && <div className="px-3 pb-3 text-[12px] text-faint">No commits touch this file yet.</div>}
      {list.commits.map((c) => {
        const isBaseline = review?.origin.kind === "git" && review.origin.ref === c.hash;
        return (
          <div key={c.hash} className="group border-b border-line px-3 py-2" data-testid="git-commit" data-hash={c.hash}>
            <div className="flex items-baseline gap-2">
              <button className="min-w-0 flex-1 truncate text-left text-[12.5px] font-medium hover:underline" title={c.subject} onClick={() => void viewCommit(docId, c).catch(fail)}>
                {c.subject || "(no message)"}
              </button>
              {isBaseline && <span className="rounded bg-selected px-1 text-[10.5px] text-accent">compared with</span>}
            </div>
            <div className="text-[11px] text-faint">
              <span className="font-mono">{c.short}</span> · {c.author} · {new Date(c.date).toLocaleDateString()}
            </div>
            <div className="mt-1 flex flex-wrap gap-1 text-[11.5px] opacity-70 group-hover:opacity-100">
              <button className="rounded px-1.5 hover:bg-hover" onClick={() => void viewCommit(docId, c).catch(fail)}>
                View
              </button>
              <button className="rounded px-1.5 hover:bg-hover" title="Show this version next to the current text" onClick={() => void viewCommit(docId, c).then(() => toggleCompare(docId)).catch(fail)}>
                Compare with current
              </button>
              <button className="rounded px-1.5 hover:bg-hover" title="Review changes against this commit" onClick={() => void setBaselineInteractive(docId, c.hash, c.path)}>
                Compare with this
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
