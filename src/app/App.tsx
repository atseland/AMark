import { startImageScope } from "../features/images/proxy";
import { useEffect, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { events, ipc } from "../lib/ipc";
import { useFolder } from "../stores/folder";
import { Shell } from "../features/shell/Shell";
import { useSettings } from "../stores/settings";
import { SettingsDialog } from "../features/settings/SettingsDialog";
import { ShortcutOverlay } from "../features/shortcuts/ShortcutOverlay";
import { installAppKeys } from "./appKeys";
import { installTabOrder } from "../components/tabOrder";
import { ExportDialog } from "../features/export/ExportDialog";
import { ImageDialog } from "../features/images/ImageDialog";
import { PasteFrontMatterDialog } from "../features/frontmatter/PasteFrontMatterDialog";
import { importDroppedPaths } from "../features/images/insert";
import { isImagePath } from "../features/images/links";
import { dropClientPoint } from "../features/editor/dropPoint";
import { activeDoc } from "../stores/documents";
import { startBrowserBridge } from "../features/browser/store";
import { useOverlayGuard } from "../features/browser/overlay";
import { startSourceViewer } from "../features/sources/start";
import { applyTheme, applyZoom } from "./appearance";
import { applyReading, readingWidth } from "./reading";
import { openPaths, runCommand } from "./commands";
import { requestQuit } from "./quit";
import { restoreWorkspace, startPersisting } from "./persist";
import { startBridge } from "../bridge";
import { startChat } from "../features/chat/store";
import { takeChatDrop } from "../features/chat/composerStore";
import { startReview } from "../features/review/service";
import { startGit } from "../features/git/start";
import { startPolicy } from "../features/policy/start";
import { startProposals } from "../features/proposals/start";
import { startAudit } from "../features/review/auditService";
import { startSources } from "../features/sources/store";
import { startAgentModeMenu } from "../features/policy/menuMode";
import { startMenuSync } from "../features/writing/menuSync";
import { installPanelMemory } from "../features/layout/focusCycle";
import { LinkDialog } from "../features/links/LinkDialog";
import { CiteDialog } from "../features/sources/CiteDialog";
import { startMarginBadge } from "../features/margin/badge";
import { startMarginFollow } from "../features/margin/store";
import { useLayout } from "../stores/layout";

async function drainPendingOpen() {
  const paths = await ipc.takePendingOpen();
  if (paths.length) await openPaths(paths);
}

export function App() {
  const [ready, setReady] = useState(false);
  const [dropping, setDropping] = useState(false);
  const theme = useSettings((s) => s.prefs.theme);
  const zoom = useSettings((s) => s.prefs.zoom);
  const fontSize = useSettings((s) => s.prefs.body_font_size);
  const lineHeight = useSettings((s) => s.prefs.line_height);
  const columnWidth = useSettings((s) => s.prefs.column_width);
  // The drop hint covers the browser panel too, which the native page view would paint over.
  useOverlayGuard(dropping);

  useEffect(() => {
    let cancelled = false;
    const cleanups: Array<() => void> = [];
    (async () => {
      await useSettings.getState().load();
      await restoreWorkspace();
      await useFolder.getState().loadRecents();
      await drainPendingOpen();
      if (cancelled) return;
      cleanups.push(startPersisting());
      cleanups.push(startImageScope());
      setReady(true);

      const add = async (p: Promise<() => void>) => {
        const un = await p;
        if (cancelled) un();
        else cleanups.push(un);
      };
      await add(events.onCommand(runCommand));
      cleanups.push(installAppKeys(runCommand));
      cleanups.push(installTabOrder());
      cleanups.push(installPanelMemory());
      await add(startBridge());
      await add(startChat());
      await add(startBrowserBridge());
      cleanups.push(startSourceViewer());
      cleanups.push(startPolicy());
      await add(startProposals());
      await add(startReview());
      cleanups.push(startAudit());
      await add(startSources());
      cleanups.push(startMarginBadge());
      cleanups.push(startMarginFollow());
      await add(startGit());
      cleanups.push(startMenuSync());
      cleanups.push(startAgentModeMenu());
      await add(events.onPendingOpen(() => void drainPendingOpen()));
      await add(events.onQuitRequested(() => void requestQuit()));
      await add(
        // Closing the (only) window quits, through the same flow. Always prevented here: letting the
        // window API finish the close would need the `window.destroy` permission, which is not granted.
        getCurrentWindow().onCloseRequested((e) => {
          e.preventDefault();
          void requestQuit();
        }),
      );
      await add(
        getCurrentWebview().onDragDropEvent((e) => {
          const t = e.payload.type;
          if (t === "enter" || t === "over") setDropping(true);
          else if (t === "leave") setDropping(false);
          else if (t === "drop") {
            setDropping(false);
            // Images dropped on the chat are attached to the next message.
            const paths = takeChatDrop(e.payload.paths, e.payload.position);
            // Images dropped on an open document go beside it; everything else opens as before.
            const doc = activeDoc();
            if (doc && paths.some(isImagePath)) {
              const at = dropClientPoint(e.payload.position, useSettings.getState().prefs.zoom);
              void importDroppedPaths(doc.id, paths, at).then((rest) => openPaths(rest));
            } else if (paths.length > 0) void openPaths(paths);
          }
        }),
      );
    })();
    return () => {
      cancelled = true;
      cleanups.forEach((c) => c());
    };
  }, []);

  useEffect(() => {
    applyTheme(theme);
    if (theme !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const on = () => applyTheme("system");
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [theme]);

  useEffect(() => {
    applyZoom(zoom);
  }, [zoom]);

  useEffect(() => {
    const reading = { body_font_size: fontSize, line_height: lineHeight, column_width: columnWidth };
    applyReading(reading);
    // The fit rules keep the reading column: they need its width.
    useLayout.getState().setReading(readingWidth(reading));
  }, [fontSize, lineHeight, columnWidth]);

  if (!ready) return <div className="h-full bg-app" data-tauri-drag-region />;

  return (
    <div className="h-full">
      <Shell />
      {dropping && (
        <div className="pointer-events-none fixed inset-2 z-50 flex items-center justify-center rounded-xl border-2 border-dashed border-accent bg-accent/10 text-[14px] text-accent">
          Drop Markdown files or a folder to open
        </div>
      )}
      <SettingsDialog />
      <ShortcutOverlay />
      <ExportDialog />
      <ImageDialog />
      <LinkDialog />
      <PasteFrontMatterDialog />
      <CiteDialog />
    </div>
  );
}
