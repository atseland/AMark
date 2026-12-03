import { useEffect, useState } from "react";
import { errorMessage } from "../../lib/ipc";
import { useUi } from "../../stores/ui";
import { compareFromNow } from "../review/decide";
import { setBaselineInteractive } from "./actions";
import { gitIpc, type RefInfo } from "./ipc";
import { loadCommits, shortRef, useGit } from "./store";

function Item({ label, hint, onClick }: { label: string; hint?: string; onClick: () => void }) {
  return (
    <button className="flex w-full items-baseline gap-2 rounded px-2 py-0.5 text-left text-[12px] hover:bg-hover" onClick={onClick}>
      <span className="shrink-0 font-medium">{label}</span>
      {hint && <span className="min-w-0 truncate text-[11px] text-faint">{hint}</span>}
    </button>
  );
}

/** "Compare with…" in the Review tab: this moment, or (in a repository) a commit, branch or tag as the baseline. */
export function BaselinePicker({ docId, path }: { docId: string; path: string }) {
  const [open, setOpen] = useState(false);
  const [refs, setRefs] = useState<RefInfo[]>([]);
  const [custom, setCustom] = useState("");
  const list = useGit((s) => s.commits[path]);
  const repoRoot = list?.root ?? null;
  const [base, setBase] = useState<string | null>(null);

  const epoch = useGit((s) => s.epoch);
  useEffect(() => {
    if (!useGit.getState().commits[path]) void loadCommits(path);
  }, [path, epoch]);
  useEffect(() => {
    if (!open || !repoRoot) return;
    gitIpc.refs(path).then(setRefs, () => setRefs([]));
    gitIpc.settingsGet(repoRoot).then((s) => setBase(s.base_branch ?? s.guessed_base_branch), () => setBase(null));
  }, [open, path, repoRoot]);

  const now = () => {
    setOpen(false);
    compareFromNow(docId);
  };
  const baseShort = shortRef(base);
  const pick = (rev: string, at?: string | null) => {
    setOpen(false);
    void setBaselineInteractive(docId, rev, at);
  };
  const setDefaultBase = (name: string) => {
    gitIpc.settingsSet(repoRoot!, name).then(
      () => {
        setBase(name);
        useUi.getState().notify(`Base branch of this repository: ${shortRef(name)}`);
      },
      (e) => useUi.getState().notify(errorMessage(e), "error"),
    );
  };
  return (
    <div className="mt-1.5" data-testid="git-baseline-picker">
      <button className="rounded px-2 py-0.5 text-[12px] text-muted hover:bg-hover" aria-expanded={open} data-testid="compare-with" onClick={() => setOpen((o) => !o)}>
        Compare with… {open ? "▾" : "▸"}
      </button>
      {open && !list && (
        <div className="mt-1 rounded border border-line bg-bg p-1">
          <Item label="This moment" hint="only what changes from now on" onClick={now} />
        </div>
      )}
      {open && list && (
        <div className="mt-1 max-h-52 overflow-auto rounded border border-line bg-bg p-1">
          <Item label="This moment" hint="only what changes from now on" onClick={now} />
          <Item label="Last commit" hint="HEAD" onClick={() => pick("HEAD")} />
          <Item label="The commit before" hint="HEAD~1" onClick={() => pick("HEAD~1")} />
          {base && (
            <div className="flex items-center">
              <div className="min-w-0 flex-1">
                <Item label={baseShort} hint="base branch" onClick={() => pick(base)} />
              </div>
            </div>
          )}
          {refs.filter((r) => r.kind === "branch" && r.full_name !== base).slice(0, 8).map((r) => (
            <div key={`b-${r.name}`} className="flex items-center">
              <div className="min-w-0 flex-1">
                <Item label={r.name} hint="branch" onClick={() => pick(r.full_name)} />
              </div>
              <button className="shrink-0 px-1 text-[10.5px] text-faint hover:text-fg" title="Use as this repository's base branch" onClick={() => setDefaultBase(r.full_name)}>
                base
              </button>
            </div>
          ))}
          {refs.filter((r) => r.kind === "tag").slice(0, 5).map((r) => (
            <Item key={`t-${r.name}`} label={r.name} hint="tag" onClick={() => pick(r.full_name)} />
          ))}
          {list.commits.slice(0, 10).map((c) => (
            <Item key={c.hash} label={c.short} hint={c.subject} onClick={() => pick(c.hash, c.path)} />
          ))}
          <form
            className="flex gap-1 p-1"
            onSubmit={(e) => {
              e.preventDefault();
              if (custom.trim()) pick(custom.trim());
            }}
          >
            <input
              value={custom}
              onChange={(e) => setCustom(e.target.value)}
              placeholder="branch, tag or hash"
              className="min-w-0 flex-1 rounded border border-control bg-bg px-1.5 text-[12px] outline-none focus:border-accent"
            />
            <button className="rounded bg-primary px-2 text-[12px] text-primary-fg">Use</button>
          </form>
        </div>
      )}
    </div>
  );
}
