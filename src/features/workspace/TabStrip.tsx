import { Icon } from "../../components/Icon";
import { IconButton } from "../../components/IconButton";
import { MenuButton } from "../../components/PopupMenu";
import { splitName } from "../../components/strip";
import { useElementWidth } from "../../components/useElementWidth";
import { useTabStrip } from "../../components/useTabStrip";
import { docTitle, useDocuments, type Doc } from "../../stores/documents";
import { runCommand } from "../../app/commands";
import { formatKey, mainKey } from "../../app/keymap";
import { useReview } from "../review/store";
import { SAVE_WORDS, saveState } from "./saveState";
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

/** "saved", "saving", "conflict" … beside the name. A failure is also announced. */
function State({ doc }: { doc: Doc }) {
  const review = useReview((s) => s.byDoc[doc.id]);
  const state = saveState(doc, review);
  const bad = state === "failed" || state === "conflict" || state === "missing";
  return (
    <span
      data-testid="save-status"
      data-state={state}
      role={state === "failed" ? "alert" : undefined}
      title={state === "failed" ? `Save failed: ${doc.saveError}` : undefined}
      className={`flex shrink-0 items-center gap-0.5 font-sans text-[12px] font-normal ${bad ? "font-semibold text-danger" : "text-faint"}`}
    >
      {bad && <Icon name="alert" size={11} />}
      {SAVE_WORDS[state]}
    </span>
  );
}

/** The open documents, in the title bar. */
export function TabStrip() {
  const docs = useDocuments((s) => s.docs);
  const activeId = useDocuments((s) => s.activeId);
  const activate = useDocuments((s) => s.activate);
  const close = useDocuments((s) => s.close);
  const reviews = useReview((s) => s.byDoc);
  const moveTab = useDocuments((s) => s.move);
  const strip = useTabStrip({
    keys: docs.map((d) => d.id),
    active: activeId,
    activate,
    close,
    move: (key, step) => {
      const from = useDocuments.getState().docs.findIndex((d) => d.id === key);
      const to = from + step;
      if (from >= 0 && to >= 0 && to < useDocuments.getState().docs.length) moveTab(from, to);
    },
  });
  const { dragging, start } = useTabDrag(strip.list);
  const [bar, width] = useElementWidth<HTMLDivElement>();
  // What a tab can have beside the strip's own buttons: a tab is never wider than that, so one is
  // always whole.
  const room = width === null ? undefined : Math.max(64, width - 68);

  return (
    <div ref={bar} data-tauri-drag-region className="flex min-w-0 flex-[1_1_0%] items-center gap-1 self-stretch">
      <div {...strip.listProps} aria-label="Open documents" style={{ ...strip.listProps.style, ...(room ? { ["--tab-room" as string]: `${room}px` } : {}) }} className="no-drag relative flex min-w-0 items-center gap-1 overflow-x-auto p-px [scrollbar-width:none]">
        {docs.map((d) => {
          const active = d.id === activeId;
          const words = SAVE_WORDS[saveState(d, reviews[d.id])];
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
              className={`group relative flex h-[30px] max-w-[280px] min-w-[min(110px,var(--tab-room,110px))] items-center rounded-md border pr-1 font-mono text-[12px] select-none ${
                active ? "border-control bg-bg font-semibold text-fg" : "border-transparent text-fg hover:bg-hover"
              } ${dragging === d.id ? "cursor-grabbing opacity-70" : ""}`}
            >
              <div
                {...strip.tabProps(d.id)}
                id={docTabId(d.id)}
                aria-controls={DOC_PANEL_ID}
                aria-label={`${docTitle(d)}, ${words}`}
                title={place(d)}
                className="flex h-full min-w-0 flex-1 items-center gap-2 rounded pr-0.5 pl-2.5"
              >
                <Name doc={d} />
                <State doc={d} />
              </div>
              {/* Takes room only on the hovered or focused tab, but is always there for the keyboard. */}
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
                className="flex h-5 w-0 shrink-0 items-center justify-center overflow-hidden rounded text-muted opacity-0 group-focus-within:w-5 group-focus-within:opacity-100 group-hover:w-5 group-hover:opacity-100 hover:bg-hover hover:text-fg"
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
              hint: SAVE_WORDS[saveState(d, reviews[d.id])],
              checked: d.id === activeId,
              onSelect: () => activate(d.id),
            })),
            { key: "new", label: "New draft", hint: formatKey(mainKey("new_draft")), onSelect: () => runCommand("new_draft") },
          ]}
        />
      )}
      <IconButton icon="plus" title={`New draft (${formatKey(mainKey("new_draft"))})`} onClick={() => runCommand("new_draft")} />
      <div data-tauri-drag-region className="min-w-0 flex-1 self-stretch" />
    </div>
  );
}
