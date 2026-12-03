import { useEffect, useRef, useState } from "react";
import type { Doc } from "../../stores/documents";
import { useDocuments } from "../../stores/documents";
import { useSettings } from "../../stores/settings";
import type { ViewMode } from "../../lib/ipc";
import { FormattedEditor } from "./FormattedEditor";
import { SourceEditor } from "./SourceEditor";
import { CommentGutter, GUTTER_WIDTH, useCommentMode } from "../comments/CommentGutter";
import { useComments } from "../comments/store";
import { DocBanners } from "../review/Banners";
import { PolicyBanner } from "../policy/PolicyBanner";
import { OutsideBanner } from "../proposals/OutsideBanner";
import { VersionPane } from "../versions/VersionPane";
import { FrontMatterPanel } from "../frontmatter/FrontMatterPanel";
import { RemoteImagesBanner } from "../images/RemoteImagesBanner";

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
  const [width, setWidth] = useState(1200);
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.getBoundingClientRect().width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const mode = useCommentMode(doc, width);
  const showCards = useComments((s) => s.showCards);

  return (
    <div className={active ? "doc-root flex min-h-0 flex-1 flex-col" : "hidden"} data-doc={doc.id}>
      <DocBanners doc={doc} />
      <OutsideBanner doc={doc} />
      <PolicyBanner doc={doc} />
      <RemoteImagesBanner doc={doc} />
      <div ref={host} className={`comment-host relative min-h-0 flex-1 ${showCards ? "" : "am-cards-off"}`} style={{ paddingRight: mode === "rail" ? GUTTER_WIDTH : 0 }}>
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
        <CommentGutter doc={doc} host={host} mode={mode} />
        <VersionPane doc={doc} />
      </div>
    </div>
  );
}
