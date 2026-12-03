import { Icon, type IconName } from "../../components/Icon";
import { statusDetail, type StatusView } from "./status";

export const STATUS_WORD: Record<StatusView["status"], string> = { pending: "checking", verified: "verified", missing: "missing", changed: "changed", gone: "gone", unknown: "unknown" };

/** Each status has a shape of its own beside its word. */
export const STATUS_ICON: Record<StatusView["status"], IconName> = { pending: "hourglass", verified: "check", missing: "alert", changed: "refresh", gone: "close", unknown: "more" };

/** The status as an icon with its word. */
export function StatusMark({ view }: { view: StatusView }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-[12px]" title={statusDetail(view)} data-testid="cite-status" data-status={view.status}>
      <Icon name={STATUS_ICON[view.status]} size={14} />
      {STATUS_WORD[view.status]}
      {view.status === "verified" && view.pageChanged && <span className="text-faint">· page changed</span>}
    </span>
  );
}
