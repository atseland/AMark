import { useCallback, useRef, useState } from "react";
import type { Doc } from "../../stores/documents";
import { useDocuments } from "../../stores/documents";
import { useSettings } from "../../stores/settings";
import type { ViewMode } from "../../lib/ipc";
import { FormattedEditor } from "./FormattedEditor";
import { SourceEditor } from "./SourceEditor";
import { CommentPopover, useCommentMode } from "../comments/CommentGutter";
import { ItemPopover } from "../margin/ItemPopover";
import { useComments } from "../comments/store";
import { VersionPane } from "../versions/VersionPane";
import { useVersions } from "../versions/store";
import { FrontMatterPanel } from "../frontmatter/FrontMatterPanel";
import { useDocHosts } from "./hosts";

/**
 * Hosts both views of one document. A view is mounted the first time it is shown and then kept
 * mounted (hidden) so it keeps its own undo history and scroll position across tab/view switches.
 */
export function DocEditor({ doc, active }: { doc: Doc; active: boolean }) {
  const [seen, setSeen] = useState<ReadonlySet<ViewMode>>(() => new Set([doc.view]));
  if (!seen.has(doc.view)) setSeen(new Set(seen).add(doc.view));
  const setText = useDocuments((s) => s.setText);
  const showLines = useSettings((s) => s.prefs.show_line_numbers_raw);
  const onChange = (text: string) => setText(doc.id, text);
  const host = useRef<HTMLDivElement>(null);
  // The margin aligns its cards with the text in here.
  const register = useCallback(
    (el: HTMLDivElement | null) => {
      host.current = el;
      useDocHosts.getState().set(doc.id, el);
    },
    [doc.id],
  );
  const mode = useCommentMode(doc);
  const showCards = useComments((s) => s.showCards);
  // Reading an old version: the live editors behind it are out of reach (Tab, clicks, screen readers).
  const viewing = useVersions((s) => !!s.viewing[doc.id]);

  return (
    <div className={active ? "doc-root flex min-h-0 flex-1 flex-col" : "hidden"} data-doc={doc.id}>
      <div ref={register} className={`comment-host relative min-h-0 flex-1 ${showCards ? "" : "am-cards-off"}`}>
        <div className="contents" inert={viewing} data-testid="live-editors">
        {seen.has("formatted") && (
          <div className={doc.view === "formatted" ? "h-full overflow-y-auto" : "hidden"}>
            <FrontMatterPanel doc={doc} />
            <FormattedEditor docId={doc.id} value={doc.text} visible={active && doc.view === "formatted"} onChange={onChange} />
          </div>
        )}
        {seen.has("source") && (
          <div className={doc.view === "source" ? "h-full overflow-hidden" : "hidden"}>
            <SourceEditor
              docId={doc.id}
              value={doc.text}
              visible={active && doc.view === "source"}
              lineNumbers={showLines}
              onChange={onChange}
            />
          </div>
        )}
        <CommentPopover doc={doc} host={host} mode={mode} />
        {active && <ItemPopover doc={doc} host={host} />}
        </div>
        <VersionPane doc={doc} active={active} />
      </div>
    </div>
  );
}
