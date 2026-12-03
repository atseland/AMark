import { Icon } from "../../components/Icon";
import { browserIpc, type BrowserFailure } from "../../lib/ipc";

/** Drawn in the page's place when a load failed: the native view is off screen meanwhile. */
export function LoadFailurePage({ failure, canGoBack, onRetry }: { failure: BrowserFailure; canGoBack: boolean; onRetry: () => void }) {
  return (
    <div role="alert" data-testid="load-failure" className="flex h-full overflow-auto bg-bg p-6">
      <div className="m-auto flex w-full max-w-[360px] flex-col items-center gap-2.5 text-center select-text">
        <div className="flex h-12 w-12 items-center justify-center rounded-full bg-hover text-warning">
          <Icon name="alert" size={24} />
        </div>
        <h2 className="text-[14px] font-semibold text-heading">This page could not be loaded</h2>
        <p className="text-[12.5px] leading-relaxed break-words text-fg">{failure.reason}</p>
        <p data-testid="load-failure-url" className="max-h-20 w-full overflow-auto font-mono text-[11.5px] break-all text-muted">
          {failure.url}
        </p>
        <div className="mt-1 flex flex-wrap justify-center gap-1.5">
          <button type="button" onClick={onRetry} className="no-drag rounded bg-primary px-3 py-1 text-[12.5px] font-medium text-primary-fg hover:opacity-90">
            Try again
          </button>
          {canGoBack && (
            <button type="button" onClick={() => void browserIpc.back()} className="no-drag rounded border border-control px-3 py-1 text-[12.5px] text-fg hover:bg-hover">
              Back
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
