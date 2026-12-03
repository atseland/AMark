import { Fragment } from "react";
import { Icon } from "../../components/Icon";
import { IconButton } from "../../components/IconButton";
import { MenuButton, type PopupItem } from "../../components/PopupMenu";
import { below, useElementWidth } from "../../components/useElementWidth";
import { useDocuments, docTitle, tooLargeForFormatted, FORMATTED_MAX_CHARS, type Doc } from "../../stores/documents";
import { runCommand } from "../../app/commands";
import { formatKey, mainKey } from "../../app/keymap";
import { AgentModeButton } from "../policy/AgentModeMenu";
import { formatFit } from "./formatFit";
import { BLOCK_STYLES, hint, SEPARATORS, TOOLS, withKey, type Tool } from "./formatTools";

const run = (id: string) => runCommand(id, "toolbar");

const styleItems = (): PopupItem[] => BLOCK_STYLES.map((s) => ({ key: s.id, label: s.name, hint: hint(s.id), onSelect: () => run(s.id) }));

function ToolButton({ tool }: { tool: Tool }) {
  if (tool.id === "heading") return <MenuButton icon={tool.icon} title="Heading and paragraph style" testId="tool-heading" items={styleItems} />;
  return <IconButton icon={tool.icon} title={withKey(tool.name, tool.id)} data-testid={`tool-${tool.id}`} onClick={() => run(tool.id)} />;
}

const menuItems = (tools: readonly Tool[]): PopupItem[] =>
  tools.flatMap((t) => (t.id === "heading" ? styleItems() : [{ key: t.id, label: t.name, hint: hint(t.id), onSelect: () => run(t.id) }]));

/** The writing buttons that fit, and a "⋯" menu with the others. */
function FormatButtons() {
  const [box, width] = useElementWidth<HTMLDivElement>();
  const fits = width === null ? TOOLS.length : formatFit(width, TOOLS.length, SEPARATORS);
  const rest = TOOLS.slice(fits);
  return (
    <div ref={box} role="group" aria-label="Formatting" className="flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden" data-testid="format-buttons">
      {TOOLS.slice(0, fits).map((t, i) => (
        <Fragment key={t.id}>
          {SEPARATORS.includes(i) && <div className="btn-sep" />}
          <ToolButton tool={t} />
        </Fragment>
      ))}
      {rest.length > 0 && <MenuButton icon="more" title="More formatting" testId="format-more" items={() => menuItems(rest)} />}
    </div>
  );
}

const SAVE = {
  saved: { word: "Saved", icon: "check" },
  saving: { word: "Saving…", icon: null },
  draft: { word: "Draft", icon: "pencil" },
  failed: { word: "Save failed", icon: "alert" },
} as const;

/** Always visible: an icon at any width, with words where there is room. A failure is always in words. */
function SaveStatus({ doc, words }: { doc: Doc; words: boolean }) {
  const state = doc.saveError ? "failed" : doc.text !== doc.savedText ? "saving" : doc.kind === "draft" ? "draft" : "saved";
  const { word, icon } = SAVE[state];
  const failed = state === "failed";
  return (
    <span
      data-testid="save-status"
      data-state={state}
      role={failed ? "alert" : undefined}
      title={failed ? `Save failed: ${doc.saveError}` : word}
      className={`flex shrink-0 items-center gap-1 text-[12px] ${failed ? "font-medium text-danger" : "text-faint"}`}
    >
      {icon ? <Icon name={icon} size={14} /> : <span aria-hidden className="mx-px h-3 w-3 animate-spin rounded-full border border-current border-t-transparent" />}
      <span className={failed || words ? "" : "sr-only"}>{word}</span>
    </span>
  );
}

const TOO_LARGE = `Formatted view is off: this document is larger than ${FORMATTED_MAX_CHARS / 1024} KB. It stays in the Source view.`;

function ViewSwitch({ doc, tight }: { doc: Doc; tight: boolean }) {
  const setView = useDocuments((s) => s.setView);
  const tooLarge = tooLargeForFormatted(doc.text);
  return (
    <div className="amark-segments flex shrink-0 rounded bg-hover p-0.5 text-[12px] font-semibold" role="group" aria-label="View">
      {(["formatted", "source"] as const).map((v) => {
        const off = v === "formatted" && tooLarge && doc.view !== "formatted";
        return (
          <button
            key={v}
            type="button"
            onClick={() => !off && setView(doc.id, v)}
            aria-pressed={doc.view === v}
            aria-disabled={off || undefined}
            title={off ? TOO_LARGE : `${v === "formatted" ? "Formatted" : "Source"} view (${formatKey(mainKey("toggle_view"))} switches)`}
            className={`h-6 rounded-[3px] ${tight ? "px-1.5" : "px-2.5"} ${
              doc.view === v ? "" : off ? "cursor-default text-disabled" : "text-muted hover:text-fg"
            }`}
          >
            {v === "formatted" ? "Formatted" : "Source"}
          </button>
        );
      })}
    </div>
  );
}

/** The bar of the open document: view, writing buttons, agent mode and save state. Nothing without a document. */
export function Toolbar() {
  const doc = useDocuments((s) => s.docs.find((d) => d.id === s.activeId));
  if (!doc) return null;
  return <DocumentBar doc={doc} />;
}

function DocumentBar({ doc }: { doc: Doc }) {
  const [bar, width] = useElementWidth<HTMLDivElement>();
  const tight = below(width, 420);

  return (
    <div ref={bar} className="shrink-0 border-b border-line bg-bg">
      <div className="flex h-10 items-center gap-0.5 px-3">
        <ViewSwitch doc={doc} tight={tight} />
        {!tight && <div className="btn-sep" />}
        <FormatButtons />
        <div className={`flex shrink-0 items-center ${tight ? "gap-1" : "gap-2"}`}>
          <AgentModeButton doc={doc} narrow={below(width, 760)} />
          <SaveStatus doc={doc} words={!below(width, 600)} />
          {doc.kind === "draft" && (
            <button
              type="button"
              className={`h-7 rounded text-[12px] font-semibold text-accent hover:bg-hover ${tight ? "px-1" : "px-2"}`}
              onClick={() => runCommand("save")}
              title={`Save ${docTitle(doc)} as a file (${formatKey(mainKey("save"))})`}
            >
              Save…
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
