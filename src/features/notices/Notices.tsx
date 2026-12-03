/**
 * The app's messages ("toasts"), bottom right of the editor column: never over the browser's native
 * page, so an error that stays does not have to hide it. Two live regions that are always in the
 * page (a screen reader only announces what is added to a region it already knows): information is
 * polite, errors are assertive and stay until dismissed. Information marked `keep` (an outcome that
 * did not go the whole way) stays too, in the warning colour.
 */
import { Icon } from "../../components/Icon";
import { IconButton } from "../../components/IconButton";
import { useUi, type Notice } from "../../stores/ui";

/** Most messages on screen at once; the older ones are counted. */
export const VISIBLE_NOTICES = 3;

function Toast({ notice }: { notice: Notice }) {
  const dismiss = useUi((s) => s.dismiss);
  const hold = useUi((s) => s.hold);
  const release = useUi((s) => s.release);
  const error = notice.kind === "error";
  return (
    <div
      data-testid="notice"
      data-kind={notice.kind}
      data-keep={notice.keep || undefined}
      onMouseEnter={() => hold(notice.id)}
      onMouseLeave={() => release(notice.id)}
      onFocus={() => hold(notice.id)}
      onBlur={() => release(notice.id)}
      className={`pointer-events-auto flex w-max max-w-[min(24rem,100%)] items-start gap-2 rounded-md border bg-card py-1.5 pr-1.5 pl-3 text-[13px] shadow-lg ${
        error ? "border-danger/60 text-danger" : notice.keep ? "border-warning text-fg" : "border-line text-fg"
      }`}
    >
      {notice.keep && !error && <Icon name="alert" size={14} className="mt-1 shrink-0 text-warning" />}
      <span className="min-w-0 py-0.5 break-words select-text">
        {error && <span className="font-semibold">Error: </span>}
        {notice.message}
        {notice.count > 1 && (
          <span className="ml-1.5 rounded-full bg-hover px-1.5 text-[12px] text-muted tabular-nums" data-testid="notice-count">
            ×{notice.count}
          </span>
        )}
      </span>
      <IconButton icon="close" size={12} title={error ? "Dismiss error" : "Dismiss message"} onClick={() => dismiss(notice.id)} />
    </div>
  );
}

export function Notices() {
  const notices = useUi((s) => s.notices);
  const dismissAll = useUi((s) => s.dismissAll);
  const shown = notices.slice(-VISIBLE_NOTICES);
  const hidden = notices.length - shown.length;
  const region = "flex w-full flex-col items-end gap-2 empty:sr-only";
  return (
    <>
      {hidden > 0 && (
        <button
          type="button"
          data-testid="notices-more"
          onClick={dismissAll}
          className="pointer-events-auto rounded-md border border-line bg-card px-2.5 py-1 text-[12px] text-muted shadow-lg hover:text-fg"
        >
          {hidden} earlier message{hidden === 1 ? "" : "s"} · Dismiss all
        </button>
      )}
      <div role="status" aria-live="polite" aria-atomic="false" className={region} data-testid="notices-info">
        {shown.filter((n) => n.kind === "info").map((n) => <Toast key={n.id} notice={n} />)}
      </div>
      <div role="alert" aria-live="assertive" aria-atomic="false" className={region} data-testid="notices-error">
        {shown.filter((n) => n.kind === "error").map((n) => <Toast key={n.id} notice={n} />)}
      </div>
    </>
  );
}
