import { useEffect, useRef } from "react";
import { Icon } from "../../components/Icon";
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
    <div role="search" className="flex shrink-0 items-center gap-1.5 border-b border-line bg-app px-2.5 py-1.5">
      <Icon name="search" size={14} className="shrink-0" />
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
        className="h-7 min-w-0 flex-1 rounded-md border border-control bg-bg px-2 font-mono text-[12px] outline-none focus:border-accent"
      />
      <span aria-live="polite" className="shrink-0 px-1 text-[12px] whitespace-nowrap text-muted">
        {status}
      </span>
      <IconButton icon="chevronUp" title="Previous match" disabled={!query} onClick={() => onStep(true)} />
      <IconButton icon="chevronDown" title="Next match" disabled={!query} onClick={() => onStep(false)} />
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
