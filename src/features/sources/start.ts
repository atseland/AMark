/**
 * Is `url` a page of another site than `cited`? A site is an origin (scheme, host and port), as
 * everywhere else in AMark: another port or scheme of the same host is another server. The one
 * exception is the site's own other name, as for an approved navigation (`same_site_upgrade` in
 * `mcp/policy.rs`): `http` that became `https`, with or without `www.`. A blank tab is nowhere yet.
 */
export function elsewhere(url: string, cited: string): boolean {
  if (url === "about:blank") return false;
  try {
    const [at, from] = [new URL(url), new URL(cited)];
    const web = (u: URL) => u.protocol === "http:" || u.protocol === "https:";
    const host = (u: URL) => u.hostname.replace(/^www\./, "");
    const scheme = at.protocol === from.protocol || (from.protocol === "http:" && at.protocol === "https:");
    // An upgrade from `http` moves from one default port to the other; a named port must stay.
    const port = at.port === from.port;
    return !(web(at) && web(from) && scheme && port && host(at) === host(from));
  } catch {
    return true;
  }
}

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
  const copy = () => viewer().request !== null && viewer().mode === "copy";
  setPanelCover({
    active: copy,
    find: (action) => {
      if (action === "show" || !viewer().find.open) viewer().showFind();
      else viewer().step(action === "prev");
    },
    dismiss: () => viewer().close(),
  });
  const stopBrowser = useBrowser.subscribe((s, before) => {
    if (before.nav === EMPTY_NAV) return;
    useCapture.getState().follow(before.nav, s.nav);
    const v = viewer();
    if (!v.request) return;
    // Whoever switched tabs wants to see that tab; the viewer's own live tab is part of it.
    if (s.nav.activeTab !== before.nav.activeTab && !v.opening && !(v.mode === "live" && s.nav.activeTab === v.liveTab)) return v.close();
    // The rows above a live page speak of the cited site: once the tab is at another, they go.
    const at = s.nav.tabs.find((t) => t.id === v.liveTab)?.url;
    if (v.mode === "live" && at && !v.opening && v.source && elsewhere(at, v.source.final_url || v.source.url)) v.close();
  });
  // The captured copy goes with the pane it is in; another tenant of the pane only covers it.
  const stopLayout = useLayout.subscribe((s, before) => {
    if (before.pane.open && !s.pane.open) viewer().close();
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
