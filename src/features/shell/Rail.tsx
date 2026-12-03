/** The icon rail: which view the side panel shows. */
import type { KeyboardEvent } from "react";
import { formatKey, mainKey } from "../../app/keymap";
import { Icon, type IconName } from "../../components/Icon";
import { fitOf, useLayout, type SideView } from "../../stores/layout";
import { useSearch } from "../search/store";

export const SIDE_NAMES: Record<SideView, string> = { files: "Files", search: "Search", outline: "Outline", versions: "Versions" };
const ICONS: Record<SideView, IconName> = { files: "file", search: "search", outline: "list", versions: "history" };

export function chooseView(view: SideView): void {
  const layout = useLayout.getState();
  if (fitOf(layout).sidebar > 0 && layout.sidebarTab === view) return layout.setVisible("sidebar", false);
  layout.showSide(view);
  if (view === "search") useSearch.getState().focus();
}

export function Rail() {
  const view = useLayout((s) => s.sidebarTab);
  const open = useLayout((s) => fitOf(s).sidebar > 0);
  const onKey = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const buttons = [...e.currentTarget.querySelectorAll<HTMLElement>("button")];
    const at = buttons.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    e.preventDefault();
    buttons[(at + (e.key === "ArrowDown" ? 1 : buttons.length - 1)) % buttons.length]!.focus();
  };
  return (
    <nav data-panel="rail" aria-label="Sidebar views" onKeyDown={onKey} className="flex w-12 shrink-0 flex-col gap-0.5 border-r border-line bg-surface px-1 py-2">
      {(Object.keys(SIDE_NAMES) as SideView[]).map((v) => {
        const on = open && view === v;
        const title = v === "search" ? `Search in folder (${formatKey(mainKey("search_folder"))})` : SIDE_NAMES[v];
        return (
          <button
            key={v}
            type="button"
            data-rail={v}
            aria-label={SIDE_NAMES[v]}
            aria-pressed={on}
            title={title}
            onClick={() => chooseView(v)}
            className={`flex h-8 items-center justify-center rounded-md ${on ? "bg-bg shadow-[inset_3px_0_0_var(--accent)]" : "hover:bg-hover"}`}
          >
            <Icon name={ICONS[v]} size={16} />
          </button>
        );
      })}
    </nav>
  );
}
