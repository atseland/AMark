/**
 * "Waiting for you" in the title bar: shown whenever a request of an agent waits, and takes the
 * keyboard to it, wherever it stands (`requests.ts`). It counts down when a request ends soon.
 */
import type { Ref } from "react";
import { Icon } from "../../components/Icon";
import { chatBadge } from "./waiting";
import { pendingCount } from "./queue";
import { showRequest, useSoonest } from "./requests";
import { useChat } from "./store";

/** `compact`: the word alone, for a narrow title bar. */
export function WaitingChip({ compact = false, ref }: { compact?: boolean; ref?: Ref<HTMLButtonElement> }) {
  const count = useChat((s) => pendingCount(s.pending));
  const left = useSoonest();
  if (count === 0) return null;
  const label = chatBadge(count).label!;
  const words = `${label}${left ? `, ${left.text} left` : ""}. Go to the request`;
  return (
    <button ref={ref} type="button" data-testid="waiting-chip" onClick={() => void showRequest()} aria-label={words} title={words} className="am-chip-wait no-drag">
      <Icon name="hourglass" size={14} />
      {compact ? "Waiting" : "Waiting for you"}
      {count > 1 && <span className="tabular-nums">· {count}</span>}
      {left && (
        <span className="tabular-nums" data-testid="waiting-countdown">
          {left.text}
        </span>
      )}
    </button>
  );
}
