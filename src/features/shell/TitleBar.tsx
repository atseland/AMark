/**
 * The window's title bar (macOS overlay, 44 px): the traffic lights, the document tabs, the waiting
 * chip, the panel switches, the view switch and Export. Empty parts drag the window, and a double
 * click on them zooms it.
 */
import { runCommand } from "../../app/commands";
import { formatKey, mainKey } from "../../app/keymap";
import { Icon } from "../../components/Icon";
import { below, useElementWidth } from "../../components/useElementWidth";
import { FORMATTED_MAX_CHARS, tooLargeForFormatted, useDocuments, type Doc } from "../../stores/documents";
import { hiddenForRoom, shownIn, useLayout, type PanelId } from "../../stores/layout";
import { useSettings } from "../../stores/settings";
import { badgeText, usePanelBadges } from "../../stores/panelBadges";
import { WaitingChip } from "../chat/WaitingChip";
import { PANEL_INFO, panelShortcut } from "../layout/panels";
import { useOpenItems } from "../margin/items";
import { TabStrip } from "../workspace/TabStrip";

/** One switch of the group `[Sidebar] [Margin N] [Web] [Chat]`. Filled: on screen. */
function PanelSwitch({ panel, count, icon }: { panel: PanelId; count?: number; icon?: boolean }) {
  const pressed = useLayout((s) => shownIn(s, panel));
  const forRoom = useLayout((s) => hiddenForRoom(s, panel));
  const badge = usePanelBadges((s) => s.badges[panel]);
  const { name, short } = PANEL_INFO[panel];
  const words = badgeText(badge);
  const action = forRoom ? `${name} is hidden: the window is too narrow. Click to show it` : `${pressed ? "Hide" : "Show"} ${short}`;
  const label = [count === undefined ? name : `${name}, ${count} open`, forRoom ? "hidden to fit the window" : "", words].filter(Boolean).join(", ");
  return (
    <button
      type="button"
      data-panel-toggle={panel}
      data-hidden-for-room={forRoom || undefined}
      aria-pressed={pressed}
      aria-label={label}
      title={`${action}${panelShortcut(panel)}${words ? `\n${words}` : ""}`}
      onClick={() => useLayout.getState().toggle(panel)}
      className={forRoom ? "underline decoration-dashed underline-offset-4" : ""}
    >
      {icon ? <Icon name="sidebar" size={15} /> : name}
      {count !== undefined && <span className="tabular-nums">{count}</span>}
      {badge?.waiting && (
        <span data-badge="waiting" aria-hidden className="flex">
          <Icon name="alert" size={11} />
        </span>
      )}
    </button>
  );
}

function PanelSwitches({ doc }: { doc: Doc | undefined }) {
  const items = useOpenItems(doc);
  return (
    <div role="group" aria-label="Panels" className="am-seg no-drag">
      <PanelSwitch panel="sidebar" icon />
      <PanelSwitch panel="margin" count={items.total} />
      <PanelSwitch panel="browser" />
      <PanelSwitch panel="chat" />
    </div>
  );
}

const TOO_LARGE = `Formatted view is off: this document is larger than ${FORMATTED_MAX_CHARS / 1024} KB. It stays in the Source view.`;

export function ViewSwitch({ doc, short }: { doc: Doc; short: boolean }) {
  const setView = useDocuments((s) => s.setView);
  const tooLarge = tooLargeForFormatted(doc.text);
  return (
    <div className="am-seg no-drag" role="group" aria-label="View">
      {(["formatted", "source"] as const).map((v) => {
        const off = v === "formatted" && tooLarge && doc.view !== "formatted";
        const name = v === "formatted" ? "Formatted" : "Source";
        return (
          <button
            key={v}
            type="button"
            onClick={() => !off && setView(doc.id, v)}
            aria-pressed={doc.view === v}
            aria-disabled={off || undefined}
            aria-label={name}
            title={off ? TOO_LARGE : `${name} view (${formatKey(mainKey("toggle_view"))} switches)`}
            className={off ? "cursor-default text-disabled" : ""}
          >
            {short ? (v === "formatted" ? "Fmt" : "Src") : name}
          </button>
        );
      })}
    </div>
  );
}

/** Room for the traffic lights, in window points: they do not grow or shrink with the zoom. */
const LIGHTS = 84;

export function TitleBar() {
  const doc = useDocuments((s) => s.docs.find((d) => d.id === s.activeId));
  const zoom = useSettings((s) => s.prefs.zoom);
  const [bar, width] = useElementWidth<HTMLElement>();
  return (
    <header
      ref={bar}
      data-tauri-drag-region
      aria-label="Title bar"
      className="flex h-[var(--titlebar-h)] shrink-0 items-center gap-2.5 border-b border-line bg-titlebar pr-3"
      style={{ paddingLeft: LIGHTS / (zoom || 1) }}
    >
      <TabStrip />
      <WaitingChip compact={below(width, 1180)} />
      <PanelSwitches doc={doc} />
      {doc && <ViewSwitch doc={doc} short={below(width, 900)} />}
      {/* In a very narrow window Export stays in the File menu. */}
      {!below(width, 880) && (
        <button type="button" className="am-btn no-drag" data-testid="titlebar-export" disabled={!doc} onClick={() => runCommand("export")}>
          Export
        </button>
      )}
    </header>
  );
}
