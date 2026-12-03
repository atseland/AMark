/**
 * The modal dialog wrapper: focus moves in, Tab stays inside, Escape and a click on the backdrop
 * close, and focus returns to where it was. With several open, the topmost one has the keys.
 *
 * A field that uses Escape itself (to clear or revert) carries `data-handles-escape`.
 */
import { useLayoutEffect, useRef, type ReactNode } from "react";
import { useOverlayGuard } from "../features/browser/overlay";

const FOCUSABLE = 'a[href], button, input, select, textarea, [tabindex]';

/** What Tab visits inside `root`, in order. */
export function tabbables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => !(el as HTMLButtonElement).disabled && el.tabIndex >= 0 && !el.closest("[hidden], [inert], .hidden"),
  );
}

const stack: symbol[] = [];

export function Dialog({
  label,
  onClose,
  children,
  className,
  layer = "z-50",
  testId,
}: {
  /** Accessible name. */
  label: string;
  onClose: () => void;
  children: ReactNode;
  /** Size and layout of the box. */
  className: string;
  layer?: string;
  testId?: string;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useOverlayGuard(true);

  useLayoutEffect(() => {
    const el = panel.current;
    if (!el) return;
    const me = Symbol();
    stack.push(me);
    const before = document.activeElement as HTMLElement | null;
    (el.querySelector<HTMLElement>("[data-autofocus]") ?? tabbables(el)[0] ?? el).focus();
    const onKey = (e: KeyboardEvent) => {
      if (stack[stack.length - 1] !== me || e.isComposing) return;
      const target = e.target instanceof Element ? e.target : null;
      // A menu opened from the dialog handles its own keys.
      if (target?.closest('[role="menu"]')) return;
      if (e.key === "Escape") {
        if (target?.closest("[data-handles-escape]")) return;
        e.preventDefault();
        e.stopPropagation();
        close.current();
      } else if (e.key === "Tab" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        // Moved by hand: WebKit's own Tab order skips buttons unless macOS is set to include them.
        e.preventDefault();
        e.stopPropagation();
        const list = tabbables(el);
        if (!list.length) return el.focus();
        const at = list.indexOf(document.activeElement as HTMLElement);
        const next = at < 0 ? (e.shiftKey ? list.length - 1 : 0) : (at + (e.shiftKey ? -1 : 1) + list.length) % list.length;
        list[next]!.focus();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      stack.splice(stack.indexOf(me), 1);
      if (before?.isConnected) before.focus({ preventScroll: true });
    };
  }, []);

  return (
    <div
      className={`fixed inset-0 ${layer} flex items-center justify-center bg-overlay`}
      onMouseDown={(e) => {
        if (e.target !== e.currentTarget) return;
        e.preventDefault();
        close.current();
      }}
    >
      <div ref={panel} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} data-testid={testId} className={`outline-none ${className}`}>
        {children}
      </div>
    </div>
  );
}

/** The box of a question with a few fields (Export is the model, board A22): size and look. */
export const DIALOG_BOX = "flex max-h-[calc(100vh-24px)] w-[460px] max-w-[92vw] flex-col gap-3 overflow-y-auto rounded-lg border border-line bg-bg p-4 text-[13px] shadow-[var(--shadow-dialog)]";

/** Cancel as the boards draw it, with its key. */
export function CancelButton({ onClick, label = "Cancel" }: { onClick: () => void; label?: string }) {
  return (
    <button type="button" className="am-btn" onClick={onClick}>
      {label} <kbd className="rounded-[3px] border border-current px-0.5 font-sans text-[12px]">Esc</kbd>
    </button>
  );
}

/** The visible way out, the same in every dialog. */
export function CloseButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" className="shrink-0 rounded-md px-2 py-1 text-[12px] text-muted hover:bg-hover hover:text-fg" onClick={onClick}>
      Close <kbd className="font-sans text-faint">esc</kbd>
    </button>
  );
}

/** True while a modal dialog is up: commands that act on the document behind it hold back. */
export function dialogOpen(): boolean {
  return document.querySelector('[role="dialog"][aria-modal="true"]') !== null;
}
