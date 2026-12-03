import { useCallback, useEffect, useState } from "react";
import { errorMessage } from "../../lib/ipc";
import { dirname } from "../../lib/paths";
import { useUi } from "../../stores/ui";
import { gitIpc } from "./ipc";
import { trustRepo, useGit } from "./store";

/**
 * In a repository the user has not trusted, git status, history, blame and "compare with" are absent.
 * This says so where they would be, with the way to turn them on.
 */
export function GitOffLine({ path }: { path: string }) {
  const epoch = useGit((s) => s.epoch);
  const folderTrusted = useGit((s) => s.repo?.trusted);
  const [off, setOff] = useState<string | null>(null);
  const look = useCallback(async () => {
    try {
      const repo = await gitIpc.repo(dirname(path));
      return repo && !repo.trusted ? repo.root : null;
    } catch {
      return null; // not a repository, or no git
    }
  }, [path]);
  useEffect(() => {
    let live = true;
    void look().then((root) => live && setOff(root));
    return () => {
      live = false;
    };
  }, [look, epoch, folderTrusted]);
  if (!off) return null;
  return (
    <div className="flex flex-wrap items-baseline gap-x-2 border-b border-line px-3 py-1.5 text-[12px] text-muted" data-testid="git-off">
      <span title="Git can run programs configured in a repository. Trust only repositories you know.">Git features are off for this repository.</span>
      <button
        type="button"
        className="rounded border border-control px-2 py-0.5 text-[12px] text-fg hover:bg-hover"
        title={`Trust ${off} and turn its git features on. Git can run programs configured there: trust only repositories you know.`}
        onClick={() =>
          void trustRepo(dirname(path)).then(
            () => {
              setOff(null);
              useGit.setState((s) => ({ epoch: s.epoch + 1 }));
            },
            (e) => useUi.getState().notify(errorMessage(e), "error"),
          )
        }
      >
        Trust
      </button>
    </div>
  );
}
