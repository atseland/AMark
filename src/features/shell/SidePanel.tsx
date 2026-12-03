/** The side panel beside the rail: the chosen view. */
import type { ReactNode } from "react";
import { fitOf, useLayout } from "../../stores/layout";
import { FilesTab } from "../sidebar/FilesTab";
import { OutlineTab } from "../sidebar/OutlineTab";
import { SearchTab } from "../sidebar/SearchTab";
import { VersionsPanel } from "../versions/VersionsPanel";
import { SIDE_NAMES } from "./Rail";

function Titled({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <h2 className="flex h-9 shrink-0 items-center px-2.5 text-[12px] font-semibold">{title}</h2>
      <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
    </div>
  );
}

export function SidePanel() {
  const view = useLayout((s) => s.sidebarTab);
  const width = useLayout((s) => fitOf(s).sidebar);
  return (
    <aside data-panel="sidebar" data-view={view} aria-label={SIDE_NAMES[view]} tabIndex={-1} className="flex h-full min-h-0 flex-col overflow-hidden bg-sidebar" style={{ width }}>
      {view === "files" ? (
        <FilesTab />
      ) : view === "versions" ? (
        <VersionsPanel />
      ) : (
        <Titled title={SIDE_NAMES[view]}>{view === "search" ? <SearchTab /> : <OutlineTab />}</Titled>
      )}
    </aside>
  );
}
