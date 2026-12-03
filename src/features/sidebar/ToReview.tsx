/** The Files panel's "To review" view (board A13): one card per file that waits, and the files that do not. */
import { formatKey, mainKey } from "../../app/keymap";
import { Icon } from "../../components/Icon";
import { isMarkdownPath } from "../../lib/paths";
import type { TreeNode } from "../../lib/ipc";
import { useDocuments } from "../../stores/documents";
import { MODES } from "../policy/store";
import { useModes } from "../policy/treeModes";
import { fileNotes, openReviewFile, relativeTo, stepFile, summaryOf, useWaitingFiles, type ReviewFile } from "../review/toReview";

function filesOf(node: TreeNode, out: TreeNode[] = []): TreeNode[] {
  if (!node.is_dir) out.push(node);
  else node.children?.forEach((c) => filesOf(c, out));
  return out;
}

export function ModeTag({ mode }: { mode: string | undefined }) {
  if (!mode) return null;
  const label = MODES.find((m) => m.id === mode)?.label ?? mode;
  return (
    <span className="am-tag" data-mode={mode} title={`Agent mode: ${label}`}>
      <span aria-hidden>{label.charAt(0)}</span>
      <span className="sr-only">agent mode {label}</span>
    </span>
  );
}

const WHO = { A: "by the agent", Y: "by you", O: "outside AMark", P: "proposed" } as const;

/** "A 7  Y 2  O 1  1 conflict": who wrote what waits in a file. Said in words for a screen reader. */
export function AuthorCounts({ f }: { f: ReviewFile }) {
  const classes = { A: "agent", Y: "app", O: "incoming", P: "proposal" } as const;
  return (
    <span className="flex flex-wrap items-center gap-1">
      {(["A", "Y", "O", "P"] as const).map((l) =>
        f.tally.by[l] ? (
          <span key={l} className={`am-tag am-tag-${classes[l]}`} title={`${f.tally.by[l]} ${WHO[l]}`}>
            <span aria-hidden>
              {l} {f.tally.by[l]}
            </span>
            <span className="sr-only">
              {f.tally.by[l]} {WHO[l]},{" "}
            </span>
          </span>
        ) : null,
      )}
      {f.conflict && <span className="am-tag am-tag-conflict">1 conflict</span>}
    </span>
  );
}

export function ToReview({ folder, tree }: { folder: string; tree: TreeNode }) {
  const files = useWaitingFiles();
  const summary = summaryOf(files);
  const active = useDocuments((s) => s.docs.find((d) => d.id === s.activeId)?.path);
  const waiting = new Set(files.map((f) => f.path));
  const quiet = filesOf(tree)
    .filter((n) => (isMarkdownPath(n.name) || n.name.endsWith(".toml")) && !waiting.has(n.path))
    .slice(0, 30);
  const modeOf = useModes([...files.map((f) => f.path), ...quiet.map((n) => n.path)], tree);
  const openFile = useDocuments((s) => s.openFile);
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="to-review">
      <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 px-2.5 py-1.5 text-[12px]">
        <b className="flex-1 whitespace-nowrap" data-testid="to-review-summary">
          {summary.items} {summary.items === 1 ? "item" : "items"} · {summary.decided} decided
        </b>
        <span className="am-meter w-[48px]" role="progressbar" aria-label="Decided in all files" aria-valuemin={0} aria-valuemax={summary.items} aria-valuenow={summary.decided}>
          <i style={{ width: `${summary.items ? Math.round((100 * summary.decided) / summary.items) : 0}%` }} />
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-2">
        {files.length === 0 && <p className="py-2 text-[12px] text-faint">Nothing waits for review in this folder.</p>}
        <ul className="flex flex-col gap-2" aria-label="Files to review">
          {files.map((f) => (
            <li key={f.path}>
              <button type="button" className={`am-card flex w-full flex-col gap-1.5 px-2.5 py-2 text-left text-[12px] ${f.path === active ? "am-card-on" : "hover:bg-hover"}`} aria-current={f.path === active ? "true" : undefined} data-testid="review-file" data-path={f.path} onClick={() => void openReviewFile(f.path)}>
                <span className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate font-mono text-[12px] font-semibold" title={f.path}>
                    {f.rel}
                  </span>
                  <ModeTag mode={modeOf(f.path)?.mode} />
                </span>
                <span className="flex items-center gap-2">
                  <span className="min-w-0 flex-1">
                    <AuthorCounts f={f} />
                  </span>
                  {f.tally.total > 0 && (
                    <span className="shrink-0 tabular-nums" aria-label={`${f.tally.decided} of ${f.tally.total} decided`}>
                      {f.tally.decided} / {f.tally.total}
                    </span>
                  )}
                </span>
                {fileNotes(f).map((n) => (
                  <span key={n} className="flex items-center gap-1.5 text-faint" data-testid="review-note">
                    {f.unapproved && n.includes("not approved") && <Icon name="alert" size={13} className="shrink-0" />}
                    {n}
                  </span>
                ))}
              </button>
            </li>
          ))}
        </ul>
        {quiet.length > 0 && (
          <>
            <h3 className="mt-3 mb-1 text-[12px] font-semibold text-faint">No open changes</h3>
            <ul>
              {quiet.map((n) => (
                <li key={n.path}>
                  <button type="button" className="flex min-h-7 w-full items-center gap-1.5 rounded px-1.5 text-left text-[12px] hover:bg-hover" onClick={() => void openFile(n.path)}>
                    <Icon name="check" size={12} className="shrink-0 text-faint" />
                    <span className="min-w-0 flex-1 truncate font-mono">{relativeTo(folder, n.path)}</span>
                    <ModeTag mode={modeOf(n.path)?.mode} />
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
      <button type="button" className="am-btn mx-2.5 mb-2.5 shrink-0 justify-between" aria-keyshortcuts="Meta+Alt+]" data-testid="next-undecided" disabled={!files.length} onClick={() => stepFile(1)}>
        Next undecided file <kbd className="am-kbd">{formatKey(mainKey("file_next"))}</kbd>
      </button>
    </div>
  );
}
