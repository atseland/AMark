/** Welcome with a folder that has items waiting (board A18): one row per file, and "Start review". */
import { runCommand } from "../../app/commands";
import { formatKey, mainKey } from "../../app/keymap";
import { basename } from "../../lib/paths";
import { useDocuments } from "../../stores/documents";
import { useFolder } from "../../stores/folder";
import { openReviewFile, stepFile, type ReviewFile } from "../review/toReview";
import { AuthorCounts } from "../sidebar/ToReview";

const many = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

/** "10 changes · 1 not approved", "1 proposal · changed outside AMark". */
export function waitingNote(f: ReviewFile): string {
  const changes = f.tally.by.A + f.tally.by.Y + f.tally.by.O;
  const parts = [
    f.commits ? `Audit: ${many(f.commits, "new commit")} since you last reviewed` : changes ? many(changes, "change") : "",
    f.tally.by.P ? many(f.tally.by.P, "proposal") : "",
    f.unapproved ? (f.tally.by.O ? `${f.tally.by.O} not approved` : "changed outside AMark") : "",
    f.conflict && !f.unapproved ? "changed outside AMark" : "",
  ].filter(Boolean);
  return parts.join(" · ") || "waits for review";
}

function Start({ command, label }: { command: string; label: string }) {
  const keys = command === "open_file";
  return (
    <button type="button" className="am-btn" onClick={() => runCommand(command)}>
      {label}
      {keys && <kbd className="am-kbd">{formatKey(mainKey(command))}</kbd>}
    </button>
  );
}

export function WaitingWelcome({ files }: { files: ReviewFile[] }) {
  const recent = useFolder((s) => s.recentFiles);
  const openFile = useDocuments((s) => s.openFile);
  const n = files.length;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto" data-testid="welcome">
      <div className="flex min-h-full">
        <div className="m-auto w-full max-w-[34rem] px-6 py-8" data-testid="welcome-waiting">
          <h1 className="text-[22px] font-semibold text-heading">
            {n} {n === 1 ? "spec is" : "specs are"} waiting for you
          </h1>
          <ul className="mt-4 flex flex-col gap-3.5" aria-label="Files waiting for review">
            {files.slice(0, 8).map((f) => (
              <li key={f.path}>
                <button type="button" className="am-card flex w-full flex-col gap-1 px-2.5 py-2 text-left hover:bg-hover" data-testid="welcome-file" onClick={() => void openReviewFile(f.path)}>
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="min-w-0 flex-1 truncate font-mono text-[13px] font-semibold" title={f.path}>
                      {f.rel}
                    </span>
                    <AuthorCounts f={f} />
                  </span>
                  <span className="text-[13px] text-faint">{waitingNote(f)}</span>
                </button>
              </li>
            ))}
          </ul>
          {n > 8 && <p className="mt-2 text-[12px] text-faint">and {n - 8} more in the Files panel, under To review.</p>}
          <div className="mt-4 flex flex-wrap gap-1.5">
            <button type="button" className="am-btn am-btn-primary" data-testid="start-review" aria-keyshortcuts="Meta+Alt+]" onClick={() => stepFile(1)}>
              Start review <kbd className="am-kbd">{formatKey(mainKey("file_next"))}</kbd>
            </button>
            <Start command="new_draft" label="New draft" />
            <Start command="open_file" label="Open file…" />
            <Start command="open_folder" label="Open folder…" />
          </div>
          {recent.length > 0 && (
            <p className="mt-4 text-[13px] text-faint">
              Recent:{" "}
              {recent.slice(0, 3).map((r, i) => (
                <span key={r.path}>
                  {i > 0 && " · "}
                  <button type="button" className="text-accent underline" title={r.path} onClick={() => void openFile(r.path)}>
                    {basename(r.path)}
                  </button>
                </span>
              ))}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
