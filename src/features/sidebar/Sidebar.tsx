import { useTabStrip } from "../../components/useTabStrip";
import { PanelToggle } from "../layout/PanelToggle";
import { useLayout, type SidebarTab } from "../../stores/layout";
import { FilesTab } from "./FilesTab";
import { OutlineTab } from "./OutlineTab";
import { SearchTab } from "./SearchTab";

const TABS: Array<{ id: SidebarTab; label: string }> = [
  { id: "files", label: "Files" },
  { id: "search", label: "Search" },
  { id: "outline", label: "Outline" },
];

export function Sidebar() {
  const tab = useLayout((s) => s.sidebarTab);
  const setTab = useLayout((s) => s.setSidebarTab);
  const strip = useTabStrip({ keys: TABS.map((t) => t.id), active: tab, activate: (id) => setTab(id as SidebarTab) });
  return (
    <aside className="flex h-full flex-col bg-sidebar" aria-label="Sidebar">
      <div data-tauri-drag-region className="bar justify-end pr-2">
        <PanelToggle panel="sidebar" />
      </div>
      <div {...strip.listProps} aria-label="Sidebar sections" className="flex shrink-0 gap-0.5 border-b border-line px-2 py-2">
        {TABS.map((t) => (
          <div key={t.id} role="presentation" data-strip-key={t.id} className="flex min-w-0 flex-1">
            <button
              {...strip.tabProps(t.id)}
              type="button"
              id={`sidebar-tab-${t.id}`}
              aria-controls="sidebar-tabpanel"
              onClick={() => setTab(t.id)}
              className={`h-7 min-w-0 flex-1 truncate rounded px-1 text-[13px] ${tab === t.id ? "bg-selected font-medium text-fg" : "text-muted hover:bg-hover hover:text-fg"}`}
            >
              {t.label}
            </button>
          </div>
        ))}
      </div>
      <div id="sidebar-tabpanel" role="tabpanel" aria-labelledby={`sidebar-tab-${tab}`} className="min-h-0 flex-1 overflow-y-auto">
        {tab === "files" && <FilesTab />}
        {tab === "search" && <SearchTab />}
        {tab === "outline" && <OutlineTab />}
      </div>
    </aside>
  );
}
