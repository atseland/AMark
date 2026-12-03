/**
 * The formatting bar above the document (board A14), shown while no review is on screen: block
 * style, the writing buttons, Cite and More, and the agent mode of the file on the right.
 */
import { Fragment, useState } from "react";
import { runCommand } from "../../app/commands";
import { formatKey, mainKey } from "../../app/keymap";
import { Icon } from "../../components/Icon";
import { PopupMenu, type PopupItem } from "../../components/PopupMenu";
import { below, useElementWidth } from "../../components/useElementWidth";
import { docTitle, type Doc } from "../../stores/documents";
import { beginCite } from "../sources/cite";
import { AgentModeButton } from "../policy/AgentModeMenu";
import { formatFit } from "./formatFit";
import { BLOCK_STYLES, hint, MORE, TOOLS, withKey } from "./formatTools";

const run = (id: string) => runCommand(id, "toolbar");
const item = (id: string, name: string): PopupItem => ({ key: id, label: name, hint: hint(id), onSelect: () => run(id) });

function Menu({ label, testId, items, children }: { label: string; testId: string; items: PopupItem[]; children: React.ReactNode }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <>
      <button
        type="button"
        className="am-btn"
        data-testid={testId}
        title={label}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={anchor !== null}
        // The selection in the document stays what the command acts on.
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          const el = e.currentTarget;
          setAnchor((a) => (a ? null : el));
        }}
      >
        {children}
      </button>
      {anchor && <PopupMenu anchor={anchor} label={label} items={items} onClose={() => setAnchor(null)} />}
    </>
  );
}

export function FormattingBar({ doc }: { doc: Doc }) {
  const [bar, width] = useElementWidth<HTMLDivElement>();
  const [box, room] = useElementWidth<HTMLDivElement>();
  // Heading, More and Cite stay; the others go into More when they do not fit.
  const fits = room === null ? TOOLS.length : formatFit(room - 190, TOOLS.map((t) => t.id));
  const shown = TOOLS.slice(0, fits);
  const rest = TOOLS.slice(fits);
  return (
    <div ref={bar} className="flex min-h-10 shrink-0 items-center gap-2 border-b border-line bg-app px-3 py-1.5" data-testid="formatting-bar">
      <div ref={box} role="toolbar" aria-label="Formatting" className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden" data-testid="format-buttons">
        <Menu label="Heading and paragraph style" testId="tool-heading" items={BLOCK_STYLES.map((s) => item(s.id, s.name))}>
          Heading
          <Icon name="chevronDown" size={12} />
        </Menu>
        {shown.map((t) => (
          <Fragment key={t.id}>
            {t.id === "insert_link" && <span aria-hidden className="h-[18px] w-px shrink-0 bg-line" />}
            <button
              type="button"
              className={`am-btn ${t.mark ? `am-btn-icon ${t.mark}` : ""}`}
              data-testid={`tool-${t.id}`}
              aria-label={t.name}
              title={withKey(t.name, t.id)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => run(t.id)}
            >
              {t.label}
            </button>
          </Fragment>
        ))}
        <button type="button" className="am-btn" data-testid="tool-cite" title="Cite a captured page behind the cursor" onMouseDown={(e) => e.preventDefault()} onClick={() => beginCite(doc.id)}>
          Cite
        </button>
        <Menu label="More formatting" testId="format-more" items={[...rest.map((t) => item(t.id, t.name)), ...MORE.map((m) => item(m.id, m.name))]}>
          More
        </Menu>
      </div>
      {doc.kind === "draft" && (
        <button type="button" className="am-btn" onClick={() => runCommand("save")} title={`Save ${docTitle(doc)} as a file (${formatKey(mainKey("save"))})`}>
          Save…
        </button>
      )}
      <AgentModeButton doc={doc} narrow={below(width, 620)} />
    </div>
  );
}
