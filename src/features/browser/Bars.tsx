/** Rows between the address bar and the page: sign-in prompt and downloads. They are rows, not
 * overlays, because the native page view paints above all HTML. */
import { useState, type FormEvent } from "react";
import { Icon } from "../../components/Icon";
import { IconButton } from "../../components/IconButton";
import { browserIpc, errorMessage, ipc, type BrowserAuth, type BrowserDownload } from "../../lib/ipc";
import { useUi } from "../../stores/ui";

const report = (e: unknown) => useUi.getState().notify(errorMessage(e), "error");
const row = "flex shrink-0 items-center gap-2 border-b border-line bg-panel px-3 py-1 text-[12px]";
const button = "no-drag shrink-0 rounded border border-control px-2 py-0.5 text-[12px] text-fg hover:bg-hover";
const primary = "no-drag shrink-0 rounded border border-transparent bg-primary px-2.5 py-0.5 text-[12px] font-medium text-primary-fg hover:opacity-90";

/** The user types here and nowhere else: nothing is focused automatically, so keys meant for the
 * editor cannot end up in a page's password field. */
export function AuthPrompt({ auth }: { auth: BrowserAuth }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setPassword("");
    void browserIpc.authRespond(auth.id, username, password).catch(report);
  };
  const field = "h-7 min-w-0 flex-1 rounded border border-control bg-bg px-2 text-[13px] outline-none focus:border-accent";
  return (
    <form aria-label="Sign in" onSubmit={submit} className="flex shrink-0 flex-col gap-1.5 border-b border-line bg-panel px-3 py-2 text-[12.5px]">
      <div className="break-words">
        <strong className="font-medium">
          {auth.host}:{auth.port}
        </strong>{" "}
        asks you to sign in
        {auth.realm && <span className="text-muted"> (“{auth.realm}”)</span>}.
      </div>
      {auth.insecure && <div className="text-danger">The connection is not encrypted: the password can be read on the way.</div>}
      {auth.failed && <div className="text-danger">The user name or password was not accepted.</div>}
      <div className="flex flex-wrap gap-1.5">
        <input value={username} onChange={(e) => setUsername(e.target.value)} aria-label="User name" placeholder="User name" autoComplete="off" spellCheck={false} autoCapitalize="off" autoCorrect="off" className={field} />
        <input value={password} onChange={(e) => setPassword(e.target.value)} aria-label="Password" placeholder="Password" type="password" autoComplete="off" className={field} />
        <button type="submit" className={primary}>
          Sign in
        </button>
        <button type="button" className={button} onClick={() => void browserIpc.authRespond(auth.id, null, null).catch(report)}>
          Cancel
        </button>
      </div>
    </form>
  );
}

const STATUS: Record<BrowserDownload["status"], string> = {
  waiting: "Waiting for you",
  downloading: "Downloading…",
  done: "Saved to Downloads",
  failed: "Download failed",
  cancelled: "Not saved",
};

/** Who sent the file and who set it off. */
export function downloadOrigin(d: Pick<BrowserDownload, "host" | "byAgent">): string {
  const from = !d.host ? "" : d.host.endsWith(":") ? `from a ${d.host} address` : `from ${d.host}`;
  return [from, d.byAgent ? "started by the agent" : "in your tab"].filter(Boolean).join(" · ");
}

const dismiss = (id: number) => browserIpc.downloadDismiss(id).catch(report);

const finished = (d: BrowserDownload) => d.status !== "waiting" && d.status !== "downloading";

function Mark({ status }: { status: BrowserDownload["status"] }) {
  if (status === "downloading") return <span aria-hidden className="h-3 w-3 shrink-0 animate-spin rounded-full border border-muted border-t-transparent" />;
  const [icon, tone] = status === "done" ? (["check", "text-success"] as const) : status === "failed" ? (["alert", "text-danger"] as const) : (["close", "text-faint"] as const);
  return <Icon name={icon} size={13} className={`shrink-0 ${tone}`} />;
}

const statusText = (d: BrowserDownload) => `${STATUS[d.status]}${d.status === "failed" && d.detail ? `: ${d.detail}` : ""}`;

/** A question gets its own lines, so that who asks is never cut off. */
function DownloadQuestion({ d }: { d: BrowserDownload }) {
  return (
    <li className={`${row} flex-wrap`}>
      <div className="min-w-0 basis-full" title={`${d.path}\n${downloadOrigin(d)}`}>
        <div className="break-words">
          <span className="font-medium">{d.fileName}</span>
          <span className="text-warning"> · {STATUS[d.status]}</span>
        </div>
        <div data-testid="download-origin" className="text-[11.5px] break-words text-muted">
          {downloadOrigin(d)}
        </div>
      </div>
      <button type="button" className={button} onClick={() => void browserIpc.downloadRespond(d.id, true).catch(report)}>
        Save
      </button>
      <button type="button" className={button} onClick={() => void browserIpc.downloadRespond(d.id, false).catch(report)}>
        Don’t save
      </button>
    </li>
  );
}

/** Everything else takes one line: who sent it is in the tooltip, and a mark says if the agent started it. */
function DownloadRow({ d }: { d: BrowserDownload }) {
  const words = statusText(d);
  return (
    <li data-testid="download-row" data-status={d.status} className="flex h-8 shrink-0 items-center gap-1.5 border-b border-line bg-panel pr-1.5 pl-3 text-[12px]">
      <Mark status={d.status} />
      {d.byAgent && (
        <span className="flex shrink-0 text-[var(--rv-agent-fg)]" title="Started by the agent">
          <Icon name="agent" size={13} />
        </span>
      )}
      {/* The status gives way whole: where it does not fit beside the name it wraps out of sight
          (the mark still says it, and so does the tooltip) instead of being cut to a few letters. */}
      <div className="flex h-4 min-w-0 flex-1 flex-wrap items-center gap-x-1.5 overflow-hidden leading-4" title={`${d.fileName} · ${words}\n${downloadOrigin(d)}\n${d.path}`}>
        <span className="max-w-full truncate font-medium">{d.fileName}</span>
        <span className="whitespace-nowrap text-muted">{words}</span>
        <span data-testid="download-origin" className="sr-only">
          {downloadOrigin(d)}
        </span>
      </div>
      {d.status === "done" && (
        // Shows the file; AMark never opens what a page sent.
        <IconButton icon="folder" size={14} title="Show in Finder" className="!h-6 !w-6" onClick={() => void ipc.revealInFinder(d.path).catch(report)} />
      )}
      {finished(d) && <IconButton icon="close" size={12} title="Dismiss" className="!h-6 !w-6" onClick={() => void dismiss(d.id)} />}
    </li>
  );
}

export function Downloads({ downloads }: { downloads: BrowserDownload[] }) {
  if (!downloads.length) return null;
  const done = downloads.filter(finished);
  return (
    <div className="shrink-0">
      {done.length > 1 && (
        <div className="flex h-7 items-center gap-2 border-b border-line bg-panel pr-1.5 pl-3 text-[11.5px] text-muted">
          <span className="min-w-0 flex-1 truncate">{downloads.length} downloads</span>
          <button type="button" data-testid="downloads-clear" title="Dismiss every finished download (the files stay)" className={button} onClick={() => done.forEach((d) => void dismiss(d.id))}>
            Clear all
          </button>
        </div>
      )}
      <ul aria-label="Downloads" className="max-h-36 overflow-y-auto">
        {downloads.map((d) => (d.status === "waiting" ? <DownloadQuestion key={d.id} d={d} /> : <DownloadRow key={d.id} d={d} />))}
      </ul>
    </div>
  );
}
