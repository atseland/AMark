import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useOverlayGuard } from "../features/browser/overlay";
import { clampToViewport } from "../lib/clamp";
import { Icon, type IconName } from "./Icon";
import { IconButton } from "./IconButton";

export interface PopupItem {
  key: string;
  label: ReactNode;
  /** Shown at the right end, for example a shortcut. */
  hint?: ReactNode;
  title?: string;
  /** Present: one of a set, with a check mark on the current one. */
  checked?: boolean;
  disabled?: boolean;
  /** Takes something away: drawn in the danger colour. */
  danger?: boolean;
  onSelect: () => void;
}

/**
 * A menu under `anchor` (or at `point`, for a context menu), kept inside the viewport (it scrolls
 * when taller). Arrow keys, Home / End, Escape; a click elsewhere closes it, and the focus goes back
 * to `anchor`. The native browser view gives way while it is open.
 */
export function PopupMenu({
  anchor,
  point,
  label,
  items,
  onClose,
  testId,
}: {
  anchor: HTMLElement;
  point?: { x: number; y: number };
  label: string;
  items: PopupItem[];
  onClose: () => void;
  testId?: string;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  useOverlayGuard(true);

  useLayoutEffect(() => {
    const el = menu.current;
    if (!el) return;
    const a = anchor.getBoundingClientRect();
    const m = el.getBoundingClientRect();
    const [x, y] = point ? [point.x, point.y] : [a.right - m.width, a.bottom + 4];
    setAt(clampToViewport(x, y, m.width, m.height, window.innerWidth, window.innerHeight));
  }, [anchor, point, items.length]);

  const placed = at !== null;
  useEffect(() => {
    if (!placed) return;
    const el = menu.current;
    (el?.querySelector<HTMLElement>('[aria-checked="true"]') ?? el?.querySelector<HTMLElement>("button:not(:disabled)"))?.focus();
  }, [placed]);

  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const away = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!menu.current?.contains(t) && !anchor.contains(t)) closeRef.current();
    };
    const gone = () => closeRef.current();
    window.addEventListener("mousedown", away, true);
    window.addEventListener("blur", gone);
    window.addEventListener("resize", gone);
    return () => {
      window.removeEventListener("mousedown", away, true);
      window.removeEventListener("blur", gone);
      window.removeEventListener("resize", gone);
    };
  }, [anchor]);

  const done = () => {
    onClose();
    anchor.focus();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      e.stopPropagation();
      done();
      return;
    }
    const buttons = Array.from(menu.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? []);
    const i = buttons.indexOf(document.activeElement as HTMLElement);
    const to =
      e.key === "ArrowDown" ? (i + 1) % buttons.length : e.key === "ArrowUp" ? (i <= 0 ? buttons.length - 1 : i - 1) : e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 : null;
    if (to === null) return;
    e.preventDefault();
    buttons[to]?.focus();
  };

  return createPortal(
    <div
      ref={menu}
      role="menu"
      aria-label={label}
      data-testid={testId}
      onKeyDown={onKey}
      onContextMenu={(e) => e.preventDefault()}
      style={{ left: at?.x ?? 0, top: at?.y ?? 0, visibility: at ? undefined : "hidden" }}
      className="no-drag fixed z-50 max-h-[calc(100vh-12px)] w-max max-w-[min(340px,calc(100vw-12px))] min-w-[180px] overflow-y-auto rounded-lg border border-line bg-panel p-1 text-[12.5px] text-fg shadow-lg"
    >
      {items.map((it) => (
        <button
          key={it.key}
          type="button"
          role={it.checked === undefined ? "menuitem" : "menuitemradio"}
          aria-checked={it.checked}
          disabled={it.disabled}
          title={it.title}
          tabIndex={-1}
          onClick={() => {
            done();
            it.onSelect();
          }}
          className={`flex w-full items-center gap-2 rounded px-2 py-1 text-left hover:bg-hover focus:bg-hover disabled:opacity-50 ${it.danger ? "text-danger" : ""}`}
        >
          {it.checked !== undefined && <span className="flex w-3 shrink-0 justify-center text-accent">{it.checked && <Icon name="check" size={12} />}</span>}
          <span className="min-w-0 flex-1 truncate">{it.label}</span>
          {it.hint && <span className="shrink-0 pl-2 text-[11.5px] text-faint">{it.hint}</span>}
        </button>
      ))}
    </div>,
    document.body,
  );
}

/** An icon button that opens a `PopupMenu`. `items` is read while the menu is open. */
export function MenuButton({ icon, title, items, className, testId }: { icon: IconName; title: string; items: () => PopupItem[]; className?: string; testId?: string }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <>
      <IconButton
        icon={icon}
        title={title}
        className={className}
        data-testid={testId}
        aria-haspopup="menu"
        aria-expanded={anchor !== null}
        onClick={(e) => {
          const el = e.currentTarget;
          setAnchor((a) => (a ? null : el));
        }}
      />
      {anchor && <PopupMenu anchor={anchor} label={title} items={items()} onClose={() => setAnchor(null)} />}
    </>
  );
}
