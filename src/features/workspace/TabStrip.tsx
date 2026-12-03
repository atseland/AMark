import { Icon } from "../../components/Icon";
import { IconButton } from "../../components/IconButton";
import { MenuButton } from "../../components/PopupMenu";
import { splitName } from "../../components/strip";
import { below, useElementWidth } from "../../components/useElementWidth";
import { useTabStrip } from "../../components/useTabStrip";
import { docTitle, isDirty, useDocuments, type Doc } from "../../stores/documents";
import { fitOf, useLayout } from "../../stores/layout";
import { runCommand } from "../../app/commands";
import { formatKey, mainKey } from "../../app/keymap";
import { PanelToggle } from "../layout/PanelToggle";
import { useTabDrag } from "./useTabDrag";

/** The id of the area the document tabs control (the editors). */
export const DOC_PANEL_ID = "doc-tabpanel";
export const docTabId = (id: string) => `doc-tab-${id}`;

const place = (d: Doc) => d.path ?? "Draft, not saved as a file";

function Name({ doc }: { doc: Doc }) {
  const [head, tail] = splitName(docTitle(doc));
  return (
    <span className={`flex min-w-0 overflow-hidden ${doc.kind === "draft" ? "italic" : ""}`} data-testid="tab-name">
      <span className={`truncate whitespace-pre ${tail ? "min-w-[1.6em]" : ""}`}>{head}</span>
      {tail && <span className="shrink-0 whitespace-pre">{tail}</span>}
    </span>
  );
}

export function TabStrip() {
  const docs = useDocuments((s) => s.docs);
  const activeId = useDocuments((s) => s.activeId);
  const activate = useDocuments((s) => s.activate);
  const close = useDocuments((s) => s.close);
  const sidebarShown = useLayout((s) => fitOf(s).shown.includes("sidebar"));
  const strip = useTabStrip({ keys: docs.map((d) => d.id), active: activeId, activate, close });
  const { dragging, start } = useTabDrag(strip.list);
  const [bar, width] = useElementWidth<HTMLDivElement>();
  // In a very narrow strip with more tabs than fit, the menu (same width) carries "New draft".
  const noPlus = strip.edges.overflow && below(width, sidebarShown ? 370 : 450);
  // What the tabs can have beside the buttons: a tab is never wider than that, so one is always whole.
  // From the bar's width, not as a percentage of the row: the row is as wide as its tabs, and a
  // percentage there counted as nothing, which cut off two short-named tabs in a wide window.
  const room = width === null ? undefined : Math.max(64, width - (sidebarShown ? 180 : 270));

  return (
    <div ref={bar} data-tauri-drag-region className={`bar min-w-0 gap-1 pr-1.5 ${sidebarShown ? "pl-2" : "pl-[84px]"}`}>
      {/* Beside the traffic lights, where the sidebar's own button was. */}
      {!sidebarShown && <PanelToggle panel="sidebar" />}
      <div {...strip.listProps} aria-label="Open documents" style={{ ...strip.listProps.style, ...(room ? { ["--tab-room" as string]: `${room}px` } : {}) }} className="no-drag relative flex min-w-0 items-center gap-0.5 overflow-x-auto [scrollbar-width:none]">
        {docs.map((d) => {
          const active = d.id === activeId;
          const dirty = isDirty(d);
          return (
            <div
              key={d.id}
              role="presentation"
              data-strip-key={d.id}
              data-closable
              data-tab={d.id}
              data-dragging={dragging === d.id || undefined}
              onPointerDown={(e) => start(d.id, e)}
              onMouseDown={(e) => {
                // Pressing a tab does not move the keyboard focus to it: ⌘W keeps meaning the open document.
                e.preventDefault();
                if (e.button === 0) activate(d.id);
                if (e.button === 1) void close(d.id);
              }}
              className={`group relative flex h-7 max-w-[220px] min-w-[min(136px,var(--tab-room,136px))] items-center rounded pr-1.5 text-[13px] select-none ${
                active ? "bg-bg font-medium text-fg shadow-[0_0_0_1px_var(--line)]" : "text-muted hover:bg-hover hover:text-fg"
              } ${dragging === d.id ? "cursor-grabbing opacity-70" : ""}`}
            >
              <div
                {...strip.tabProps(d.id)}
                id={docTabId(d.id)}
                aria-controls={DOC_PANEL_ID}
                aria-label={`${docTitle(d)}${dirty ? ", unsaved changes" : ""}`}
                title={place(d)}
                className="flex h-full min-w-0 flex-1 items-center rounded pr-1 pl-3"
              >
                <Name doc={d} />
              </div>
              {dirty && <span className="mx-[5px] h-1.5 w-1.5 shrink-0 rounded-full bg-muted group-focus-within:hidden group-hover:hidden" title="Unsaved changes" data-testid="dirty-dot" />}
              {/* Takes room only on the active, hovered or focused tab, but is always there for the keyboard. */}
              <button
                type="button"
                aria-label={`Close ${docTitle(d)}`}
                title="Close tab"
                tabIndex={strip.stop === d.id ? 0 : -1}
                onMouseDown={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                }}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => void strip.closeTab(d.id)}
                className={`flex h-5 shrink-0 items-center justify-center overflow-hidden rounded text-muted hover:bg-hover hover:text-fg ${
                  active && !dirty ? "w-5" : "w-0 opacity-0 group-focus-within:w-5 group-focus-within:opacity-100 group-hover:w-5 group-hover:opacity-100"
                }`}
              >
                <Icon name="close" size={11} />
              </button>
            </div>
          );
        })}
      </div>
      {strip.edges.overflow && (
        <MenuButton
          icon="chevronDown"
          title={`All open documents (${docs.length})`}
          testId="all-tabs"
          items={() => [
            ...docs.map((d) => ({
              key: d.id,
              label: docTitle(d),
              title: place(d),
              hint: isDirty(d) ? "unsaved" : undefined,
              checked: d.id === activeId,
              onSelect: () => activate(d.id),
            })),
            { key: "new", label: "New draft", hint: formatKey(mainKey("new_draft")), onSelect: () => runCommand("new_draft") },
          ]}
        />
      )}
      {!noPlus && <IconButton icon="plus" title={`New draft (${formatKey(mainKey("new_draft"))})`} onClick={() => runCommand("new_draft")} />}
      <div data-tauri-drag-region className="min-w-0 flex-1 self-stretch" />
      <div role="group" aria-label="Panels" className="flex shrink-0 items-center gap-0.5">
        <PanelToggle panel="drawer" />
        <PanelToggle panel="browser" />
        <PanelToggle panel="chat" />
      </div>
    </div>
  );
}
