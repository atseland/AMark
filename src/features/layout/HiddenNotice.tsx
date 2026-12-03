import { useEffect, useState } from "react";
import { IconButton } from "../../components/IconButton";
import { fitOf, PANEL_OF, useLayout, type Layout } from "../../stores/layout";
import { PANEL_INFO } from "./panels";

export const NOTICE_MS = 7000;

function list(names: string[]): string {
  return names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** What the window has no room for, in words. A margin shown as a strip is still there. */
export function hiddenNames(s: Layout): string[] {
  return fitOf(s).hidden.flatMap((slot) => (slot === "sidebar" ? [PANEL_INFO.sidebar.short] : slot === "pane" ? [PANEL_INFO[PANEL_OF[s.pane.tenant]].short] : []));
}

/**
 * Says what the window is too narrow for, for a few seconds after that changes (their switches keep
 * the mark); it stays while the pointer or the keyboard is on it. Drawn with the toasts in the
 * document column, never over the browser's page.
 */
export function HiddenNotice() {
  const names = useLayout((s) => hiddenNames(s).join("\n"));
  const refused = useLayout((s) => s.refused);
  const [shown, setShown] = useState(false);
  const [held, setHeld] = useState(false);

  useEffect(() => setShown(names !== ""), [names, refused]);
  useEffect(() => {
    if (!shown || held) return;
    const t = setTimeout(() => setShown(false), NOTICE_MS);
    return () => clearTimeout(t);
  }, [shown, held, names, refused]);

  const parts = names ? names.split("\n") : [];
  const sentence = parts.length ? `The window is too narrow: ${list(parts)} ${parts.length === 1 ? "is" : "are"} hidden until there is room.` : "";

  return (
    <div role="status" className="flex w-full justify-end empty:sr-only">
      {shown && sentence && (
        <div
          data-testid="hidden-notice"
          onMouseEnter={() => setHeld(true)}
          onMouseLeave={() => setHeld(false)}
          onFocus={() => setHeld(true)}
          onBlur={() => setHeld(false)}
          className="pointer-events-auto flex max-w-[24rem] items-center gap-2 rounded-md border border-line bg-card py-1 pr-1 pl-3 text-[12px] text-fg shadow-lg"
        >
          <span className="min-w-0">{sentence}</span>
          <IconButton icon="close" size={12} title="Dismiss" onClick={() => setShown(false)} />
        </div>
      )}
    </div>
  );
}
