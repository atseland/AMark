/**
 * The pane on the right: one switcher, three tenants (chat, web, sources), one of them at a time.
 * Only the tenant on screen is mounted, which is also what takes the native web view off the screen.
 */
import { IconButton } from "../../components/IconButton";
import { useTabStrip } from "../../components/useTabStrip";
import { useHandOn } from "../layout/handOn";
import { useDocuments } from "../../stores/documents";
import { fitOf, PANEL_OF, TENANTS, useLayout, type PaneTenant } from "../../stores/layout";
import { BrowserPanel } from "../browser/BrowserPanel";
import { ChatPanel } from "../chat/ChatPanel";
import { SourcesTab } from "../sources/SourcesTab";
import { needsAttention, statusOf, useSources } from "../sources/status";
import { useCitations } from "../sources/store";

const NAMES: Record<PaneTenant, string> = { chat: "Chat", web: "Web", sources: "Sources" };

/** Citations of the active document that are missing, changed or gone. */
function useAttention(): number {
  const activeId = useDocuments((s) => s.activeId);
  const cited = useCitations((s) => (activeId ? s.byDoc[activeId] : undefined));
  return useSources((s) => cited?.filter((c) => needsAttention(statusOf(s, c).status)).length ?? 0);
}

export function Pane() {
  const tenant = useLayout((s) => fitOf(s).tenant);
  return tenant ? <Open tenant={tenant} /> : null;
}

function Open({ tenant }: { tenant: PaneTenant }) {
  const width = useLayout((s) => fitOf(s).pane);
  const attention = useAttention();
  const choose = (t: string) => useLayout.getState().setVisible(PANEL_OF[t as PaneTenant], true);
  const strip = useTabStrip({ keys: TENANTS, active: tenant, activate: choose });
  // Closed with the keyboard in it: back to the document.
  const region = useHandOn<HTMLElement>("editor");
  return (
    <aside ref={region} data-panel="pane" data-tenant={tenant} aria-label="Side pane" className="flex h-full min-h-0 flex-col overflow-hidden bg-bg" style={{ width }}>
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-line bg-app px-2.5">
        <div {...strip.listProps} aria-label="Side pane shows" className="am-seg">
          {TENANTS.map((t) => {
            const badge = t === "sources" ? attention : 0;
            const note = badge ? `${badge} ${badge === 1 ? "citation needs" : "citations need"} attention` : "";
            return (
              <span key={t} role="presentation" data-strip-key={t} className="contents">
                <button {...strip.tabProps(t)} type="button" id={`pane-tab-${t}`} aria-controls="pane-tabpanel" aria-label={note ? `${NAMES[t]}, ${note}` : NAMES[t]} title={note || NAMES[t]} onClick={() => choose(t)}>
                  {NAMES[t]}
                  {badge > 0 && (
                    <span data-badge={t} className="am-tag !text-danger">
                      ! {badge}
                    </span>
                  )}
                </button>
              </span>
            );
          })}
        </div>
        <span className="flex-1" />
        <IconButton icon="close" title="Close the side pane" onClick={() => useLayout.getState().setVisible(PANEL_OF[tenant], false)} />
      </div>
      <div id="pane-tabpanel" role="tabpanel" aria-labelledby={`pane-tab-${tenant}`} className="relative flex min-h-0 flex-1 flex-col [&>*]:min-h-0 [&>*]:flex-1">
        {tenant === "chat" ? <ChatPanel /> : tenant === "web" ? <BrowserPanel /> : <SourcesTab />}
      </div>
    </aside>
  );
}
