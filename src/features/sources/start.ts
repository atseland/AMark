/** Connects the source viewer and the capture state to the app (call once from App). */
import { useLayout } from "../../stores/layout";
import { EMPTY_NAV, setPanelCover, useBrowser } from "../browser/store";
import { useCapture } from "./captureStore";
import { onSourcesChanged } from "./ipc";
import { openSourceViewer, registerSourceViewer } from "./viewer";
import { useSourceViewer } from "./viewerStore";

export function startSourceViewer(): () => void {
  const viewer = () => useSourceViewer.getState();
  registerSourceViewer((req) => viewer().show(req));
  setPanelCover({
    active: () => viewer().request !== null,
    find: (action) => {
      if (action === "show" || !viewer().find.open) viewer().showFind();
      else viewer().step(action === "prev");
    },
    dismiss: () => viewer().close(),
  });
  const stopBrowser = useBrowser.subscribe((s, before) => {
    if (before.nav === EMPTY_NAV) return;
    useCapture.getState().follow(before.nav, s.nav);
    // Whoever switched tabs wants to see that tab.
    if (s.nav.activeTab !== before.nav.activeTab) viewer().close();
  });
  const stopLayout = useLayout.subscribe((s, before) => {
    if (before.browser.visible && !s.browser.visible) viewer().close();
  });
  let stopped = false;
  let unlisten: (() => void) | null = null;
  void onSourcesChanged((ids) => {
    const shown = viewer().request?.sourceId;
    if (shown && ids.includes(shown)) void viewer().refresh();
  })
    .then((un) => {
      if (stopped) un();
      else unlisten = un;
    })
    .catch(() => undefined);
  // Debugging/verification handle, like `__amark` (see docs/DEVLOG.md), shared with `store.ts`.
  const w = window as unknown as { __amarkSources?: object };
  w.__amarkSources = { ...w.__amarkSources, open: openSourceViewer, viewer: useSourceViewer, capture: useCapture };
  return () => {
    stopped = true;
    unlisten?.();
    stopBrowser();
    stopLayout();
    setPanelCover(null);
    registerSourceViewer(() => undefined);
    viewer().close();
  };
}
