/**
 * The window (docs/design/m9/SPEC.md): the title bar; below it the icon rail, the side panel, the
 * document column (the bars, the page, the toasts and the agent line), the review margin and the pane
 * on the right; the status bar at the foot. Which of them are on screen, and how wide, comes from the
 * fit rules (`stores/layoutFit.ts`). Focus mode leaves the document, a slim title line and the status
 * line (`Focus.tsx`); the editors stay where they are in the tree, so nothing in them is lost.
 */
import { useLayoutEffect, useRef, useState } from "react";
import { fitOf, PANEL_OF, useLayout } from "../../stores/layout";
import { maxWidth, PANE, SIDEBAR } from "../../stores/layoutFit";
import { AgentLine } from "../agentline/AgentLine";
import { MarginRequests, RequestMarker } from "../chat/RequestCards";
import { FindPanel } from "../find/FindPanel";
import { Divider } from "../layout/Divider";
import { focusPanel } from "../layout/focusCycle";
import { Margin } from "../margin/Margin";
import { useMarginContent } from "../margin/items";
import { Pane } from "../pane/Pane";
import { EditorWorkspace } from "../workspace/EditorWorkspace";
import { useSettings } from "../../stores/settings";
import { DocBars } from "./DocBars";
import { FocusStatus, FocusTitle } from "./Focus";
import { Rail } from "./Rail";
import { SidePanel } from "./SidePanel";
import { StatusBar } from "./StatusBar";
import { TitleBar } from "./TitleBar";
import { Toasts } from "./Toasts";

function SideDivider() {
  const fit = useLayout(fitOf);
  const reading = useLayout((s) => s.reading);
  const saved = useLayout((s) => s.sidebar.width);
  if (!fit.sidebar) return null;
  return <Divider name="sidebar" label="Width of the side panel" grows={1} width={fit.sidebar} saved={saved} min={SIDEBAR.min} max={maxWidth("sidebar", fit, reading)} onWidth={(w) => useLayout.getState().setWidth("sidebar", w)} />;
}

function PaneDivider() {
  const fit = useLayout(fitOf);
  const reading = useLayout((s) => s.reading);
  const saved = useLayout((s) => s.pane.width);
  if (!fit.tenant) return null;
  return <Divider name="pane" label="Width of the side pane" grows={-1} width={fit.pane} saved={saved} min={PANE.min} max={maxWidth("pane", fit, reading)} onWidth={(w) => useLayout.getState().setWidth(PANEL_OF[fit.tenant!], w)} />;
}

export function Shell() {
  const row = useRef<HTMLDivElement>(null);
  const [measured, setMeasured] = useState(false);
  const sidebar = useLayout((s) => fitOf(s).sidebar > 0);
  useMarginContent();
  const focus = useSettings((s) => s.prefs.focus_mode === true);

  useLayoutEffect(() => {
    useLayout.getState().setFocus(focus);
    // The keyboard was on something focus mode takes away (the agent line too, which stands inside
    // the document's column): it goes to the page.
    if (focus && document.activeElement?.closest("[data-panel]")?.getAttribute("data-panel") !== "editor") focusPanel("editor");
  }, [focus]);

  useLayoutEffect(() => {
    const el = row.current;
    if (!el) return;
    const measure = () => useLayout.getState().setViewport(el.clientWidth);
    measure();
    setMeasured(true);
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    ro?.observe(el);
    window.addEventListener("resize", measure);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);

  return (
    <div className="flex h-full min-w-0 flex-col bg-app" data-focus-mode={focus || undefined}>
      {focus ? <FocusTitle /> : <TitleBar />}
      <div ref={row} data-testid="shell-row" className="flex min-h-0 w-full min-w-0 flex-1 overflow-hidden">
        {!focus && <Rail />}
        {measured && sidebar && <SidePanel />}
        {measured && <SideDivider />}
        <main data-panel="editor" aria-label="Document" className="flex min-h-0 min-w-0 flex-[1_1_0px] flex-col overflow-hidden bg-bg">
          {focus ? <FindPanel /> : <DocBars />}
          <div className="relative flex min-h-0 flex-1 flex-col">
            <EditorWorkspace />
          </div>
          <Toasts />
          {!focus && <AgentLine />}
        </main>
        {measured && !focus && <Margin waiting={<MarginRequests />} waitingMarker={<RequestMarker />} />}
        {measured && <PaneDivider />}
        {measured && <Pane />}
      </div>
      {focus ? <FocusStatus /> : <StatusBar />}
    </div>
  );
}
