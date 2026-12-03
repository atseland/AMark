import { useEffect, useRef, useState } from "react";
import { ariaKey, formatKey, mainKey, matches } from "../../app/keymap";
import { IconButton } from "../../components/IconButton";
import { Icon } from "../../components/Icon";
import { MenuButton } from "../../components/PopupMenu";
import { below, useElementWidth } from "../../components/useElementWidth";
import { browserIpc } from "../../lib/ipc";
import { useSettings } from "../../stores/settings";
import { WebRequests } from "../chat/RequestCards";
import { CaptureButton, CaptureNotice } from "../sources/CaptureControls";
import { useCapture } from "../sources/captureStore";
import { ViewerBar, ViewerBody, ViewerFindBar } from "../sources/SourceViewer";
import { useSourceViewer } from "../sources/viewerStore";
import { AddressBar } from "./AddressBar";
import { AuthPrompt, Downloads } from "./Bars";
import { FindBar } from "./FindBar";
import { LoadFailurePage } from "./LoadFailurePage";
import { NoticeAnnouncer, NoticeButton, NoticeList } from "./Notices";
import { useOverlayActive } from "./overlay";
import { focusPageNow, usePageFocus } from "./pageFocus";
import { activeTabOf, isBlankUrl, newBrowserTab, useBrowser, useBrowserFind } from "./store";
import { BROWSER_PANEL_ID, BrowserTabStrip } from "./TabStrip";
import { useSlotBounds } from "./useSlotBounds";

const SUGGESTIONS = [
  { label: "Wikipedia", url: "https://en.wikipedia.org" },
  { label: "DuckDuckGo", url: "https://duckduckgo.com" },
  { label: "MDN Web Docs", url: "https://developer.mozilla.org" },
];

/**
 * The buttons right of the address bar. In a narrow panel they fold into a menu, so that the
 * address keeps its width; a wide one has room for the word beside the Capture icon.
 * `external`: the address "Open in default browser" opens, when there is one.
 */
function PageActions({ tab, url, disabled, external, folded, word }: { tab: number; url: string; disabled: boolean; external: string; folded: boolean; word: "none" | "short" | "full" }) {
  const captured = useCapture((s) => s.captured[tab]?.url === url);
  const busy = useCapture((s) => !!s.busy[tab]);
  const openExternal = () => void browserIpc.openExternal(external).catch(() => undefined);
  if (!folded) {
    return (
      <>
        <CaptureButton tab={tab} url={url} disabled={disabled} word={word} />
        <IconButton icon="external" title="Open in default browser" disabled={!external} onClick={openExternal} />
      </>
    );
  }
  return (
    <MenuButton
      icon="more"
      title="Page actions"
      testId="page-actions"
      items={() => [
        {
          key: "capture",
          label: busy ? "Capturing the page…" : captured ? "Captured. Capture again" : "Capture this page as a source",
          disabled: disabled || busy,
          onSelect: () => void useCapture.getState().capture(tab),
        },
        { key: "external", label: "Open in default browser", disabled: !external, onSelect: openExternal },
      ]}
    />
  );
}

function EmptyState() {
  const remembered = useBrowser((s) => s.nav.url);
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
      <div className="flex h-12 w-12 items-center justify-center rounded-full bg-hover text-muted">
        <Icon name="globe" size={24} />
      </div>
      <div className="text-[13.5px] font-medium text-fg">Browse next to your document</div>
      <div className="max-w-[260px] text-[12.5px] leading-relaxed text-faint">
        Type an address or a search in the bar above. Pages open here, so you can read and write side by side.
        {!isBlankUrl(remembered) && <> Reopening {remembered}…</>}
      </div>
      <div className="mt-1 flex flex-wrap justify-center gap-1.5">
        {SUGGESTIONS.map((s) => (
          <button
            key={s.url}
            type="button"
            onClick={() => void browserIpc.navigate(s.url).catch(() => undefined)}
            className="no-drag rounded-full border border-control px-2.5 py-1 text-[12px] text-muted transition-colors hover:bg-hover hover:text-fg"
          >
            {s.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * Takes a screenshot before hiding the native view while an HTML overlay covers the panel.
 * `replaced`: the source viewer stands in the page's place, so the view is hidden at once.
 */
function useNativeVisibility(overlay: boolean, replaced: boolean): string | null {
  const [frozen, setFrozen] = useState<string | null>(null);
  const token = useRef(0);
  const wasReplaced = useRef(replaced);
  useEffect(() => {
    const mine = ++token.current;
    const returning = wasReplaced.current && !replaced;
    wasReplaced.current = replaced;
    if (replaced) {
      void browserIpc.setVisible(false).catch(() => undefined);
    } else if (overlay) {
      void (async () => {
        const { nav } = useBrowser.getState();
        // Coming back from the viewer under an overlay, the view is hidden and still needs its still image.
        const wanted = nav.visible || (returning && nav.created && !isBlankUrl(nav.url));
        const img = wanted ? await browserIpc.snapshotImage().catch(() => null) : null;
        if (mine !== token.current) return;
        if (img) setFrozen(img);
        await browserIpc.setVisible(false).catch(() => undefined);
      })();
    } else {
      void (async () => {
        await browserIpc.setVisible(true).catch(() => undefined);
        // Let the native view paint before the placeholder goes away.
        await new Promise((r) => setTimeout(r, 80));
        if (mine === token.current) setFrozen(null);
      })();
    }
  }, [overlay, replaced]);
  useEffect(
    () => () => {
      token.current++;
      void browserIpc.setVisible(false).catch(() => undefined);
    },
    [],
  );
  return replaced ? null : frozen;
}

export function BrowserPanel() {
  const nav = useBrowser((s) => s.nav);
  const zoom = useSettings((s) => s.prefs.zoom);
  const overlay = useOverlayActive();
  const findOpen = useBrowserFind((s) => s.open);
  // The captured copy stands in the page's place; with "Live page" chosen the page is on screen.
  const viewing = useSourceViewer((s) => s.request !== null && s.mode === "copy");
  const cited = useSourceViewer((s) => s.request !== null);
  const said = usePageFocus((s) => s.said);
  const slot = useRef<HTMLDivElement>(null);
  useSlotBounds(slot, zoom);
  const [toolbar, toolbarWidth] = useElementWidth<HTMLDivElement>();
  const frozen = useNativeVisibility(overlay, viewing);

  // A load that failed: the panel says so in the page's place, and the address stays.
  const failure = activeTabOf(nav)?.failure ?? null;
  const hasPage = !failure && nav.created && !isBlankUrl(nav.url);
  const address = failure?.url ?? nav.url;
  const notices = nav.notices.filter((n) => n.tab === nav.activeTab);
  const [noticesOf, setNoticesOf] = useState<number | null>(null);
  const listing = noticesOf === nav.activeTab && notices.length > 0 && !viewing;
  // Once the list is gone it stays gone: a later notice does not open it again.
  useEffect(() => {
    if (noticesOf !== null && !listing && !viewing) setNoticesOf(null);
  }, [noticesOf, listing, viewing]);
  const narrow = below(toolbarWidth, 340);
  const noticeButton = useRef<HTMLButtonElement>(null);
  const retry = () => {
    useCapture.getState().navigated(nav.activeTab);
    void browserIpc.reload();
  };
  const pct = nav.loading ? Math.max(0.08, nav.progress) * 100 : 0;

  return (
    <section
      className="flex h-full flex-col overflow-hidden bg-panel"
      aria-label="Browser"
      onKeyDown={(e) => {
        if (matches(e.nativeEvent, "focus_page") && hasPage && !viewing) {
          e.preventDefault();
          void focusPageNow();
          return;
        }
        // The page's own ⌘T comes from the app (`browser/events.rs`); these are the panel's controls.
        if (!matches(e.nativeEvent, "browser_new_tab")) return;
        e.preventDefault();
        if (!e.repeat) void newBrowserTab();
      }}
    >
      {!viewing && <BrowserTabStrip tabs={nav.tabs} activeTab={nav.activeTab} flagged={new Set(nav.notices.map((n) => n.tab))} />}
      {cited && <ViewerBar />}
      {!viewing && (
        <div ref={toolbar} className="relative flex h-10 shrink-0 items-center gap-1.5 border-b border-line bg-app px-2.5">
          <IconButton icon="back" title="Back" disabled={!nav.canGoBack} onClick={() => void browserIpc.back()} />
          {/* Where there is no room, a button that would do nothing gives its place to the address. */}
          {!(narrow && !nav.canGoForward) && <IconButton icon="forward" title="Forward" disabled={!nav.canGoForward} onClick={() => void browserIpc.forward()} />}
          {nav.loading ? (
            <IconButton icon="close" title="Stop" onClick={() => void browserIpc.stop()} />
          ) : (
            <IconButton icon="refresh" title="Reload" disabled={!hasPage && !failure} onClick={retry} />
          )}
          {/* A draft address belongs to the tab it was typed in. */}
          <AddressBar key={nav.activeTab} url={address} failed={!!failure} compact={below(toolbarWidth, 460)} />
          {/* For the keyboard: out of sight until it has it. */}
          {hasPage && (
            <button type="button" data-testid="focus-page" aria-keyshortcuts={ariaKey(mainKey("focus_page"))} className="am-btn no-drag sr-only focus:not-sr-only" onClick={() => void focusPageNow()}>
              Focus page <kbd className="am-kbd">{formatKey(mainKey("focus_page"))}</kbd>
            </button>
          )}
          <PageActions tab={nav.activeTab} url={nav.url} disabled={!hasPage} external={failure || hasPage ? address : ""} folded={narrow} word={below(toolbarWidth, 440) ? "none" : below(toolbarWidth, 560) ? "short" : "full"} />
          <NoticeButton ref={noticeButton} count={notices.length} open={listing} labelled={toolbarWidth !== null && toolbarWidth >= 480} onToggle={() => setNoticesOf(listing ? null : nav.activeTab)} />
          <div
            aria-hidden
            className="pointer-events-none absolute -bottom-px left-0 h-[2px] bg-accent transition-[width,opacity] duration-200"
            style={{ width: `${pct}%`, opacity: nav.loading ? 1 : 0 }}
          />
        </div>
      )}
      {/* The rows between the address bar and the page, since nothing can be drawn over the page.
          In this order; where the pane is too low for them all, they scroll among themselves. */}
      <div className="flex min-h-0 flex-col overflow-y-auto empty:hidden" data-testid="browser-rows">
        {listing && (
          <NoticeList
            notices={notices}
            onClose={() => {
              setNoticesOf(null);
              noticeButton.current?.focus();
            }}
          />
        )}
        {!viewing && <CaptureNotice activeTab={nav.activeTab} />}
        {nav.auth && <AuthPrompt key={nav.auth.id} auth={nav.auth} />}
        <Downloads downloads={nav.downloads} />
        {viewing ? <ViewerFindBar /> : findOpen && <FindBar />}
      </div>
      <NoticeAnnouncer notices={nav.notices} />
      <div role="status" className="sr-only" data-testid="page-focus-said">
        {said}
      </div>
      {/* Focusable, so that a click on what is drawn here gives the browser the keyboard (⌘W).
          Never lower than this: a slot without height would leave the native view where it was. */}
      <div
        id={BROWSER_PANEL_ID}
        role="tabpanel"
        tabIndex={-1}
        aria-label={viewing ? "Captured copy" : undefined}
        aria-labelledby={viewing ? undefined : `browser-tab-${nav.activeTab}`}
        ref={slot}
        className="relative min-h-24 flex-1 overflow-hidden outline-none!"
      >
        {failure && !viewing ? (
          <LoadFailurePage failure={failure} canGoBack={nav.canGoBack} onRetry={retry} />
        ) : frozen ? (
          <img src={frozen} alt="" className="h-full w-full object-cover object-left-top" draggable={false} />
        ) : (
          !hasPage && !viewing && <EmptyState />
        )}
        {viewing && <ViewerBody />}
      </div>
      <WebRequests />
    </section>
  );
}
