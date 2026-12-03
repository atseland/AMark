import { useEffect, useState } from "react";
import { IconButton } from "../../components/IconButton";
import { fitOf, useLayout } from "../../stores/layout";
import { PANEL_INFO } from "./panels";

export const NOTICE_MS = 7000;

function list(names: string[]): string {
  return names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * Says which panels the window is too narrow for, for a few seconds after that changes (their
 * toggle buttons keep the mark). Drawn inside the editor column (see PanelRow), never over the browser's page.
 */
export function HiddenNotice() {
  const hidden = useLayout((s) => fitOf(s).hidden.join());
  const refused = useLayout((s) => s.refused);
  const [shown, setShown] = useState(false);

  useEffect(() => {
    setShown(hidden !== "");
    if (!hidden) return;
    const t = setTimeout(() => setShown(false), NOTICE_MS);
    return () => clearTimeout(t);
  }, [hidden, refused]);

  const names = hidden ? hidden.split(",").map((id) => PANEL_INFO[id as keyof typeof PANEL_INFO].short) : [];
  const text = names.length ? `The window is too narrow: ${list(names)} ${names.length === 1 ? "is" : "are"} hidden until there is room.` : "";

  return (
    <div role="status" className="flex w-full justify-center empty:hidden">
      {shown && text && (
        <div data-testid="hidden-notice" className="pointer-events-auto flex max-w-full items-center gap-2 rounded-md border border-line bg-card py-1 pr-1 pl-3 text-[12px] text-muted shadow-lg">
          <span className="min-w-0">{text}</span>
          <IconButton icon="close" size={12} title="Dismiss" onClick={() => setShown(false)} />
        </div>
      )}
    </div>
  );
}
