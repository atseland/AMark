import { useEffect } from "react";
import { errorMessage } from "../../lib/ipc";
import { useDocuments } from "../../stores/documents";
import { useUi } from "../../stores/ui";
import { getEditor } from "../editor/formatCommands";
import { blameGroups, cancelConfirm, closeBlame, commitFile, hasChanges, loadBlame, loadFileState, setMessage, stageFile, stateLine, unstageFile, useFileGit } from "./file";
import { useGit } from "./store";

function fail(e: unknown) {
  useUi.getState().notify(errorMessage(e), "error");
}

const button = "rounded border border-control px-2 py-0.5 text-[12px] hover:bg-hover disabled:opacity-40";

function reveal(docId: string, line: number, text: string) {
  const d = useDocuments.getState().docs.find((x) => x.id === docId);
  if (d) getEditor(docId, d.view)?.revealLine(line, text);
}

function BlameList({ docId, path }: { docId: string; path: string }) {
  const blame = useFileGit((s) => s.blame[path]);
  if (!blame) return null;
  if (blame.unavailable) return <div className="px-3 pb-2 text-[12px] text-faint">{blame.unavailable}</div>;
  return (
    <div className="max-h-80 overflow-auto border-t border-line" data-testid="blame">
      {blameGroups(blame).map((g) => (
        <div key={g.lines[0]!.line} className="border-b border-line px-3 py-1" data-testid="blame-group">
          <div className="truncate text-[12px] text-faint" title={g.commit.uncommitted ? "Not in any commit yet" : `${g.commit.short} ${g.commit.subject}\n${g.commit.author}`}>
            {g.commit.uncommitted ? (
              "Not committed"
            ) : (
              <>
                <span className="font-mono">{g.commit.short}</span> · {g.commit.author} · {new Date(g.commit.time * 1000).toLocaleDateString()} · {g.commit.subject}
              </>
            )}
          </div>
          {g.lines.map((l) => (
            <button key={l.line} className="flex w-full min-w-0 gap-2 rounded text-left font-mono text-[12px] leading-[1.5] hover:bg-hover" data-testid="blame-line" onClick={() => reveal(docId, l.line, l.text)}>
              <span className="w-7 shrink-0 text-right text-faint">{l.line}</span>
              <span className="min-w-0 truncate whitespace-pre text-muted">{l.text || " "}</span>
            </button>
          ))}
        </div>
      ))}
      {blame.truncated && <div className="px-3 py-1 text-[12px] text-faint">Only the first lines are shown.</div>}
    </div>
  );
}

/** "Git" part of the Versions view for the current file: where it stands, stage / unstage / commit, blame. */
export function GitFile({ docId, path }: { docId: string; path: string }) {
  const state = useFileGit((s) => s.state[path]);
  const error = useFileGit((s) => s.error[path]);
  const message = useFileGit((s) => s.message[path] ?? "");
  const confirm = useFileGit((s) => s.confirm[path]);
  const blameOpen = useFileGit((s) => s.blame[path] !== undefined);
  const busy = useFileGit((s) => s.busy);
  const epoch = useGit((s) => s.epoch);
  const trusted = useGit((s) => s.repo?.trusted);
  const savedText = useDocuments((s) => s.docs.find((d) => d.id === docId)?.savedText);
  useEffect(() => {
    void loadFileState(path);
  }, [path, epoch, trusted]);
  // Autosaves come in bursts while typing; git is asked once they pause.
  useEffect(() => {
    const t = setTimeout(() => void loadFileState(path), 800);
    return () => clearTimeout(t);
  }, [path, savedText]);
  useEffect(() => {
    const t = setTimeout(() => {
      if (useFileGit.getState().blame[path]) void loadBlame(path);
    }, 800);
    return () => clearTimeout(t);
  }, [path, savedText]);

  if (error) return <div className="border-t border-line px-3 py-2 text-[12px] text-faint">Git: {error}</div>;
  if (!state) return null;
  const changed = hasChanges(state);
  const cannot = state.conflicted || !!state.in_progress || !!state.blocked;
  const commit = (confirmed = false) =>
    void commitFile(docId, confirmed).then((o) => {
      if (o.committed) useUi.getState().notify(`Committed ${o.paths.join(" and ")} (${o.short}).`);
    }, fail);
  return (
    <div className="border-t border-line" data-testid="git-file">
      <div className="flex items-center px-3 pt-2 pb-1 text-[12px] tracking-wide text-faint uppercase">
        <span className="flex-1">Git</span>
        <span className="normal-case">{state.branch ?? "detached"}</span>
      </div>
      <div className="px-3 pb-1.5 text-[12px] text-muted" data-testid="git-file-state">
        {stateLine(state)}
      </div>
      {changed && (
        <div className="px-3 pb-2">
          <div className="flex gap-1 pb-1.5">
            <button className={button} data-testid="git-stage" disabled={busy || state.conflicted || (!state.unstaged && !state.untracked)} onClick={() => void stageFile(docId).catch(fail)}>
              Stage
            </button>
            <button className={button} data-testid="git-unstage" disabled={busy || !state.staged} onClick={() => void unstageFile(docId).catch(fail)}>
              Unstage
            </button>
          </div>
          {state.blocked && (
            <div className="mb-1.5 rounded border border-line bg-bg px-2 py-1 text-[12px] text-muted" data-testid="git-blocked">
              {state.blocked}
            </div>
          )}
          {state.in_progress && <div className="mb-1.5 text-[12px] text-muted">{`Finish ${state.in_progress} in git first; single files cannot be committed now.`}</div>}
          <div className="flex gap-1">
            <input
              aria-label="Commit message"
              value={message}
              onChange={(e) => setMessage(path, e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && message.trim() && !cannot) commit();
              }}
              placeholder="Commit message"
              data-testid="git-message"
              className="min-w-0 flex-1 rounded border border-control bg-bg px-2 py-0.5 text-[12.5px] outline-none focus:border-accent"
            />
            <button className="rounded bg-primary px-2 py-0.5 text-[12px] text-primary-fg disabled:opacity-40" data-testid="git-commit-file" disabled={busy || cannot || !message.trim()} onClick={() => commit()}>
              Commit
            </button>
          </div>
          <div className="pt-1 text-[12px] text-faint">Commits only this file, as it is on disk. Repository hooks do not run.</div>
          {confirm && (
            <div className="mt-1.5 rounded border border-line bg-bg px-2 py-1.5 text-[12px] text-muted" data-testid="git-confirm">
              <div>
                {confirm.other_staged_count} other file{confirm.other_staged_count === 1 ? " has" : "s have"} staged changes ({confirm.other_staged.slice(0, 4).join(", ")}
                {confirm.other_staged_count > 4 ? "…" : ""}). They are not part of this commit and stay staged.
              </div>
              <div className="flex gap-1 pt-1">
                <button className="rounded bg-primary px-2 py-0.5 text-primary-fg" data-testid="git-confirm-yes" disabled={busy} onClick={() => commit(true)}>
                  Commit only this file
                </button>
                <button className="rounded px-2 py-0.5 hover:bg-hover" onClick={() => cancelConfirm(path)}>
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      )}
      {state.has_commits && (
        <div className="px-3 pb-2">
          <button className="rounded px-1.5 text-[12px] text-muted hover:bg-hover" data-testid="git-blame-toggle" aria-expanded={blameOpen} title="Which commit wrote each line" onClick={() => (blameOpen ? closeBlame(path) : void loadBlame(path))}>
            {blameOpen ? "Hide blame" : "Show blame"}
          </button>
        </div>
      )}
      <BlameList docId={docId} path={path} />
    </div>
  );
}
