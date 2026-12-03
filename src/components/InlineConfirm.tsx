import { useEffect, useRef } from "react";

/**
 * A question asked in place, before something that cannot be taken back. Cancel has the focus, so
 * that a key press meant for something else never confirms; Escape cancels.
 */
interface Props {
  question: React.ReactNode;
  confirm: string;
  onConfirm: () => void;
  onCancel: () => void;
  testId: string;
  /** `danger`: text or a version is lost. `primary`: cannot be taken back, but nothing is destroyed. */
  tone?: "danger" | "primary";
}

export function InlineConfirm({ question, confirm, onConfirm, onCancel, testId, tone = "danger" }: Props) {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => cancel.current?.focus(), []);
  return (
    <div
      role="alertdialog"
      aria-label={confirm}
      data-testid={testId}
      className={`mt-1.5 rounded border bg-bg px-2 py-1.5 ${tone === "danger" ? "border-danger/50" : "border-control"}`}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onCancel();
        }
      }}
    >
      <div className="text-[12px] leading-snug text-fg">{question}</div>
      <div className="mt-1 flex flex-wrap gap-1">
        <button type="button" className={`rounded px-2 py-0.5 text-[12px] ${tone === "danger" ? "bg-danger-solid text-danger-fg" : "bg-primary text-primary-fg"}`} data-testid={`${testId}-yes`} onClick={onConfirm}>
          {confirm}
        </button>
        <button type="button" ref={cancel} className="rounded border border-control px-2 py-0.5 text-[12px] hover:bg-hover" data-testid={`${testId}-no`} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
