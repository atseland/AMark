import { useEffect, useRef } from "react";
import { IconButton } from "../../components/IconButton";
import { findStatus, useBrowserFind } from "./store";

interface RowProps {
  label: string;
  query: string;
  status: string;
  /** Bumped to move keyboard focus into the field. */
  focusToken: number;
  onQuery: (query: string) => void;
  onStep: (backwards: boolean) => void;
  onClose: () => void;
}

/** The find field with its buttons, for the page and for the source viewer's text. */
export function FindRow({ label, query, status, focusToken, onQuery, onStep, onClose }: RowProps) {
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    // The page view may still hold the native focus for a moment.
    const t = setTimeout(() => {
      input.current?.focus();
      input.current?.select();
    }, 30);
    return () => clearTimeout(t);
  }, [focusToken]);

  return (
    <div role="search" className="flex shrink-0 items-center gap-1 border-b border-line bg-panel px-2 py-1">
      <input
        ref={input}
        value={query}
        onChange={(e) => onQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            onStep(e.shiftKey);
          } else if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          }
        }}
        spellCheck={false}
        autoCorrect="off"
        autoCapitalize="off"
        aria-label={label}
        placeholder={label}
        className="h-7 min-w-0 flex-1 rounded border border-control bg-bg px-2.5 text-[13px] outline-none focus:border-accent"
      />
      <span aria-live="polite" className="shrink-0 px-1 text-[12px] whitespace-nowrap text-muted">
        {status}
      </span>
      <IconButton icon="back" title="Previous match" disabled={!query} onClick={() => onStep(true)} className="rotate-90" />
      <IconButton icon="forward" title="Next match" disabled={!query} onClick={() => onStep(false)} className="rotate-90" />
      <IconButton icon="close" title="Close find" onClick={onClose} />
    </div>
  );
}

/** Find in page. A row above the page: HTML cannot be drawn over the native view. */
export function FindBar() {
  const { query, result, focusToken, setQuery, step, close } = useBrowserFind();
  return (
    <FindRow
      label="Find in page"
      query={query}
      status={findStatus(query, result)}
      focusToken={focusToken}
      onQuery={setQuery}
      onStep={(backwards) => void step(backwards)}
      onClose={() => close({ restoreFocus: true })}
    />
  );
}
