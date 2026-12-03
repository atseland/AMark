/** Rows between the address bar and the page: sign-in prompt and downloads. They are rows, not
 * overlays, because the native page view paints above all HTML. */
import { useState, type FormEvent, type ReactNode } from "react";
import { Icon } from "../../components/Icon";
import { IconButton } from "../../components/IconButton";
import { browserIpc, errorMessage, ipc, type BrowserAuth, type BrowserDownload } from "../../lib/ipc";
import { useUi } from "../../stores/ui";

const report = (e: unknown) => useUi.getState().notify(errorMessage(e), "error");
const row = "flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-line bg-app px-2.5 py-2 text-[12px]";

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
  const field = "h-7 min-w-0 flex-[1_1_8rem] rounded-md border border-control bg-bg px-2 font-mono text-[12px] outline-none focus:border-accent";
  return (
    <form aria-label="Sign in" onSubmit={submit} className="flex shrink-0 flex-col gap-1.5 border-b border-line bg-app px-2.5 py-2 text-[12px]">
      <div className="break-words">
        <strong className="font-semibold">
          {auth.host}:{auth.port} asks you to sign in.
        </strong>
        {auth.realm && <span className="text-faint"> (“{auth.realm}”)</span>} <span className="text-faint">Type here yourself; the agent never sees this.</span>
      </div>
      {auth.insecure && <div className="text-danger">The connection is not encrypted: the password can be read on the way.</div>}
      {auth.failed && <div className="text-danger">The user name or password was not accepted.</div>}
      <div className="flex flex-wrap gap-1.5">
        <input value={username} onChange={(e) => setUsername(e.target.value)} aria-label="User name" placeholder="User name" autoComplete="off" spellCheck={false} autoCapitalize="off" autoCorrect="off" className={field} />
        <input value={password} onChange={(e) => setPassword(e.target.value)} aria-label="Password" placeholder="Password" type="password" autoComplete="off" className={field} />
        <button type="submit" className="am-btn am-btn-primary no-drag bg-primary">
          Sign in
        </button>
        <button type="button" className="am-btn no-drag" onClick={() => void browserIpc.authRespond(auth.id, null, null).catch(report)}>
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

/** A question gets its own lines, so that who asks is never cut off. `extra`: what stands at the end of its buttons. */
function DownloadQuestion({ d, extra }: { d: BrowserDownload; extra?: ReactNode }) {
  return (
    <li className={row}>
      <div className="min-w-0 basis-full break-words" title={`${d.path}\n${downloadOrigin(d)}`}>
        <strong className="font-semibold">Download {d.fileName}?</strong>{" "}
        <span data-testid="download-origin" className="text-faint">
          {downloadOrigin(d)}
        </span>
      </div>
      <button type="button" className="am-btn am-btn-primary no-drag" aria-label={`Save ${d.fileName}`} onClick={() => void browserIpc.downloadRespond(d.id, true).catch(report)}>
        Save
      </button>
      <button type="button" className="am-btn no-drag" aria-label={`Cancel the download of ${d.fileName}`} onClick={() => void browserIpc.downloadRespond(d.id, false).catch(report)}>
        Cancel
      </button>
      {extra}
    </li>
  );
}

/** Everything else takes one line: who sent it is in the tooltip, and a mark says if the agent started it. */
function DownloadRow({ d }: { d: BrowserDownload }) {
  const words = statusText(d);
  return (
    <li data-testid="download-row" data-status={d.status} className="flex h-8 shrink-0 items-center gap-1.5 border-b border-line bg-app pr-1.5 pl-3 text-[12px]">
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

/** Questions first. While one is asked, the other downloads are counted and shown on request. */
export function Downloads({ downloads }: { downloads: BrowserDownload[] }) {
  const [showEarlier, setShowEarlier] = useState(false);
  if (!downloads.length) return null;
  const done = downloads.filter(finished);
  const questions = downloads.filter((d) => d.status === "waiting");
  const others = downloads.filter((d) => d.status !== "waiting");
  const listed = !questions.length || showEarlier;
  const earlier = !!questions.length && !!others.length && (
    <button type="button" data-testid="downloads-earlier" aria-expanded={showEarlier} onClick={() => setShowEarlier((v) => !v)} className="no-drag ml-auto min-h-6 rounded px-1 text-faint underline-offset-2 hover:underline">
      {others.length} earlier download{others.length === 1 ? "" : "s"}
    </button>
  );
  return (
    <div className="shrink-0">
      {listed && done.length > 1 && (
        <div className="flex items-center gap-2 border-b border-line bg-app py-0.5 pr-1.5 pl-3 text-[12px] text-faint">
          <span className="min-w-0 flex-1 truncate">{downloads.length} downloads</span>
          <button type="button" data-testid="downloads-clear" title="Dismiss every finished download (the files stay)" className="am-btn no-drag" onClick={() => done.forEach((d) => void dismiss(d.id))}>
            Clear all
          </button>
        </div>
      )}
      <ul aria-label="Downloads" className="max-h-44 overflow-y-auto">
        {questions.map((d, i) => (
          <DownloadQuestion key={d.id} d={d} extra={i === questions.length - 1 ? earlier : undefined} />
        ))}
        {listed && others.map((d) => <DownloadRow key={d.id} d={d} />)}
      </ul>
    </div>
  );
}
