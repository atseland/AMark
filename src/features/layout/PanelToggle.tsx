import { Icon } from "../../components/Icon";
import { fitOf, useLayout } from "../../stores/layout";
import { badgeText, usePanelBadges } from "../../stores/panelBadges";
import type { PanelId } from "../../stores/panelFit";
import { PANEL_INFO, panelShortcut } from "./panels";

/**
 * Shows or hides one panel. Pressed: the panel is on screen. Dashed: the panel is open but hidden
 * because the window is too narrow (clicking shows it in place of another). Badges come from
 * `usePanelBadges`.
 */
export function PanelToggle({ panel }: { panel: PanelId }) {
  const open = useLayout((s) => s[panel].visible);
  const forRoom = useLayout((s) => fitOf(s).hidden.includes(panel));
  const badge = usePanelBadges((s) => s.badges[panel]);
  const toggle = useLayout((s) => s.toggle);
  const { name, icon } = PANEL_INFO[panel];
  const pressed = open && !forRoom;
  const words = badgeText(badge);
  const action = forRoom ? `${name} is hidden: the window is too narrow. Click to show it` : `${pressed ? "Hide" : "Show"} ${name.toLowerCase()}`;
  const label = [name, forRoom ? "hidden to fit the window" : "", words].filter(Boolean).join(", ");

  return (
    <button
      type="button"
      data-panel-toggle={panel}
      data-hidden-for-room={forRoom || undefined}
      aria-pressed={pressed}
      aria-label={label}
      title={`${action} (${panelShortcut(panel)})${words ? `\n${words}` : ""}`}
      onClick={() => toggle(panel)}
      className={`no-drag relative inline-flex h-7 w-7 shrink-0 items-center justify-center rounded border transition-colors hover:bg-hover hover:text-fg ${
        pressed ? "bg-selected text-accent" : "text-muted"
      } ${forRoom ? "border-dashed border-line-strong" : "border-transparent"}`}
    >
      <Icon name={icon} size={16} />
      {badge?.count ? (
        <span
          data-badge={badge.waiting ? "waiting" : "count"}
          className={`absolute -top-1 -right-1 min-w-[15px] rounded-full px-1 text-center text-[9.5px] leading-[15px] font-semibold tabular-nums ${
            badge.waiting ? "bg-[var(--warning,var(--danger))] text-bg" : "bg-primary text-primary-fg"
          }`}
        >
          {badge.count > 99 ? "99+" : badge.count}
        </span>
      ) : badge?.waiting ? (
        <span data-badge="waiting" className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-[var(--warning,var(--danger))]" />
      ) : null}
    </button>
  );
}
