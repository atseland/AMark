import { useEffect } from "react";
import { IconButton } from "../../components/IconButton";
import { basename, dirname } from "../../lib/paths";
import { errorMessage } from "../../lib/ipc";
import { useDocuments } from "../../stores/documents";
import { useFolder } from "../../stores/folder";
import { useUi } from "../../stores/ui";
import { deferTrust, isTextDoc, refreshGit, setChangesMode, shortRef, statusLetter, stepChangedFile, trustRepo, useGit } from "./store";

/** The old name of a rename: just the file name when it stayed in its folder. */
const renamedFrom = (from: string, to: string) => (dirname(from) === dirname(to) ? basename(from) : from);

/** The letter says what happened; the colour only supports it. */
const COLORS: Record<string, string> = {
  M: "text-warning",
  A: "text-success",
  U: "text-success",
  D: "text-danger",
  R: "text-accent",
  "!": "text-danger",
};

/** "Changed files" section of the Files sidebar (only inside a git repository). */
export function ChangedFiles() {
  const folder = useFolder((s) => s.folder);
  const { repo, status, mode, loading, error, trustDeferred } = useGit();
  const activePath = useDocuments((s) => s.docs.find((d) => d.id === s.activeId)?.path ?? null);
  const openFile = useDocuments((s) => s.openFile);

  useEffect(() => {
    void refreshGit();
  }, [folder]);

  if (!folder) return null;
  if (!repo) {
    return error ? <p className="px-3 py-2 text-[12px] text-faint">Git: {error}</p> : null;
  }
  if (!repo.trusted) {
    if (trustDeferred[repo.root]) return null;
    const name = basename(repo.root);
    return (
      <div className="px-3 py-2 text-[12px] text-muted" data-testid="git-trust-banner" title={repo.root}>
        <p>Trust {name}? That turns git features on. Git may run programs configured in this repository.</p>
        <div className="flex gap-1 pt-1.5">
          <button
            className="rounded bg-primary px-2 py-0.5 text-primary-fg"
            data-testid="git-trust"
            onClick={() => void trustRepo(folder).catch((e) => useUi.getState().notify(errorMessage(e), "error"))}
          >
            Trust
          </button>
          <button className="rounded px-2 py-0.5 hover:bg-hover" data-testid="git-trust-later" onClick={() => deferTrust(repo.root)}>
            Not now
          </button>
        </div>
      </div>
    );
  }
  const entries = status?.entries ?? [];
  const docs = entries.filter((e) => isTextDoc(e.path));
  const others = entries.length - docs.length;
  const where = repo.detached ? `detached at ${repo.head ?? "?"}` : (repo.branch ?? "no commits yet");
  const base = shortRef(repo.base_branch) || null;

  return (
    <div className="pb-2" data-testid="changed-files">
      <div className="flex items-center pr-2 pl-3 text-[12px] tracking-wide text-faint">
        <span className="flex-1 truncate uppercase">Changed files</span>
        <IconButton icon="up" size={14} title="Previous changed file" onClick={() => void stepChangedFile(-1)} />
        <IconButton icon="down" size={14} title="Next changed file" onClick={() => void stepChangedFile(1)} />
        <IconButton icon="refresh" size={14} title="Refresh git status" onClick={() => void refreshGit()} />
      </div>
      <div className="px-3 pb-1 text-[12px] text-muted" title={repo.root}>
        <span className="font-medium text-fg">{where}</span>
        {status?.ahead ? <span> · ↑{status.ahead}</span> : null}
        {status?.behind ? <span> · ↓{status.behind}</span> : null}
      </div>
      <div className="amark-segments mx-3 mb-1 flex w-fit max-w-[calc(100%-24px)] items-start gap-0.5 rounded bg-hover p-0.5 text-[12px]">
        <button
          aria-pressed={mode === "working"}
          className={`shrink-0 rounded-[3px] px-1.5 py-0.5 whitespace-nowrap ${mode === "working" ? "" : "text-muted hover:text-fg"}`}
          onClick={() => setChangesMode("working")}
        >
          Uncommitted
        </button>
        <button
          aria-pressed={mode === "base"}
          className={`min-w-0 truncate rounded-[3px] px-1.5 py-0.5 ${mode === "base" ? "" : "text-muted hover:text-fg"}`}
          title={base ? `Everything that differs from ${base}` : "Everything that differs from the base branch"}
          onClick={() => setChangesMode("base")}
        >
          Since {base ?? "base branch"}
        </button>
      </div>
      {loading && !status && <p className="px-3 text-[12px] text-faint">Reading git status…</p>}
      {error && <p className="px-3 text-[12px] text-danger">{error}</p>}
      {status && docs.length === 0 && !loading && !error && <p className="px-3 text-[12px] text-faint">No changed Markdown files.</p>}
      {docs.map((e) => {
        const letter = statusLetter(e.kind);
        const active = e.abs_path === activePath;
        return (
          <div key={e.path} className="px-1.5">
            <button
              data-testid="changed-file"
              data-path={e.path}
              disabled={e.kind === "deleted"}
              onClick={() => void openFile(e.abs_path).catch((err) => useUi.getState().notify(errorMessage(err), "error"))}
              title={e.orig_path ? `${e.orig_path} → ${e.path}` : e.path}
              className={`flex w-full min-w-0 items-center gap-1.5 rounded px-1.5 py-[3px] text-left text-[12.5px] hover:bg-hover disabled:opacity-50 ${active ? "bg-selected shadow-[inset_3px_0_0_var(--accent)]" : ""}`}
            >
              <span aria-hidden className={`w-3 shrink-0 text-center font-mono text-[12px] ${COLORS[letter] ?? "text-muted"}`}>{letter}</span>
              <span className="sr-only">{e.kind}: </span>
              <span className="min-w-0 truncate">{basename(e.path)}</span>
              {dirname(e.path) !== "." && <span className="min-w-0 truncate text-[12px] text-faint">{dirname(e.path)}</span>}
              {e.orig_path && (
                <span className="min-w-0 truncate text-[12px] text-faint" data-testid="renamed-from">
                  ← {renamedFrom(e.orig_path, e.path)}
                </span>
              )}
            </button>
          </div>
        );
      })}
      {others > 0 && <p className="px-3 pt-1 text-[12px] text-faint">+{others} other changed file{others === 1 ? "" : "s"}</p>}
      {status?.truncated && <p className="px-3 pt-1 text-[12px] text-faint">Very many changes: showing the first ones only.</p>}
    </div>
  );
}
