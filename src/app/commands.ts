/** One command bus for menu items, toolbar buttons and shortcuts. */
import { browserIpc, errorMessage, ipc } from "../lib/ipc";
import { activeDoc, useDocuments } from "../stores/documents";
import { useFolder } from "../stores/folder";
import { isPanelShown, useLayout } from "../stores/layout";
import { useComposer } from "../features/chat/composerStore";
import { clampZoom, useSettings, ZOOM_STEP } from "../stores/settings";
import { useUi } from "../stores/ui";
import { getEditor, type FormatCommand } from "../features/editor/formatCommands";
import { dialogOpen } from "../components/Dialog";
import { beginComment } from "../features/comments/actions";
import { cyclePanel } from "../features/layout/focusCycle";
import { useLinkDialog } from "../features/links/linkDialogStore";
import { formatOf } from "../features/workspace/formatTools";
import { pushMenuChecks } from "../features/writing/menuSync";
import { closeBrowserTabByKey, handleModL, newBrowserTab, routeBrowserFind } from "../features/browser/store";
import { saveVersionActive } from "../features/versions/store";
import { useFind } from "../features/find/store";
import { focusFolderSearch } from "../features/search/store";
import { requestQuit } from "./quit";
import { useExport } from "../features/export/store";
import { useImageDialog } from "../features/images/store";
import { toggleFocus, toggleTypewriter } from "../features/writing/modes";
import { CLOSE_TAB_EVENT } from "../components/useTabStrip";

/** Where a command came from: a button of the document's own toolbar says which document is meant. */
export type CommandSource = "toolbar" | "menu-or-key";

/**
 * Runs a command that writes into the active document. From a menu or a key it holds back when the
 * keyboard is somewhere that is not the document: a field (chat, search, a name), a code block's own
 * editor, or the page in the browser panel (menu accelerators reach the app from there too).
 */
function onDocument(source: CommandSource, run: () => void): void {
  if (!useDocuments.getState().activeId || dialogOpen()) return;
  if (source === "toolbar") return run();
  const at = document.activeElement;
  if (at?.closest("input, textarea, select, .ProseMirror .cm-editor")) return;
  if (at?.closest('[contenteditable="true"]') && !at.closest("[data-doc]")) return;
  if (!isPanelShown("browser")) return run();
  void browserIpc
    .hasFocus()
    .catch(() => false)
    .then((inPage) => {
      if (!inPage) run();
    });
}

function format(source: CommandSource, cmd: FormatCommand): void {
  onDocument(source, () => {
    const d = activeDoc();
    const editor = d ? getEditor(d.id, d.view) : undefined;
    editor?.exec(cmd);
    // From a menu (the native one, or the toolbar's) back to the text.
    editor?.focus();
  });
}

async function clearRecents(): Promise<void> {
  await Promise.all([ipc.recentsClear("folder"), ipc.recentsClear("file")]);
  await useFolder.getState().loadRecents();
}

/** The File > Open Recent items carry their path in the id (`window.rs`). */
export const OPEN_RECENT = "open_recent:";

function togglePanel(id: "sidebar" | "drawer" | "browser" | "chat"): void {
  useLayout.getState().toggle(id);
  // A native check item flips itself when clicked, also when the window had no room for the panel.
  setTimeout(pushMenuChecks, 0);
}

export async function openPaths(paths: string[]): Promise<void> {
  for (const p of paths) {
    const kind = await ipc.pathKind(p);
    if (kind === "dir") await useFolder.getState().openFolder(p);
    else if (kind === "file") await useDocuments.getState().openFile(p);
  }
}

/**
 * ⌘W: the tab with the keyboard focus (a document's or the browser's); with the keyboard elsewhere
 * in the browser, or in its page, the active browser tab; else the active document.
 */
async function closeTab(): Promise<void> {
  const el = document.activeElement;
  // The app's page can still hold a focused tab while the browser's page has the keyboard.
  if (el?.closest("[data-strip-key][data-closable]") && !(await browserIpc.hasFocus().catch(() => false))) {
    el.dispatchEvent(new CustomEvent(CLOSE_TAB_EVENT, { bubbles: true }));
    return;
  }
  if (await closeBrowserTabByKey()) return;
  const { activeId, close } = useDocuments.getState();
  if (activeId) await close(activeId);
}

export function runCommand(id: string, source: CommandSource = "menu-or-key"): void {
  const docs = useDocuments.getState();
  const settings = useSettings.getState();
  if (id.startsWith(OPEN_RECENT)) {
    void openPaths([id.slice(OPEN_RECENT.length)]).catch((e: unknown) => useUi.getState().notify(errorMessage(e), "error"));
    return;
  }
  const formatting = formatOf(id);
  if (formatting) return format(source, formatting);
  switch (id) {
    case "find":
      // The page's find when the browser has the keyboard, else the document's.
      void routeBrowserFind("show").then((handled) => {
        if (!handled && docs.activeId) useFind.getState().show();
      });
      break;
    case "find_replace":
      if (docs.activeId) useFind.getState().show({ replace: true });
      break;
    case "find_next":
      void routeBrowserFind("next").then((handled) => {
        if (!handled && docs.activeId) useFind.getState().step(1);
      });
      break;
    case "find_prev":
      void routeBrowserFind("prev").then((handled) => {
        if (!handled && docs.activeId) useFind.getState().step(-1);
      });
      break;
    case "search_folder":
      focusFolderSearch();
      break;
    case "insert_image":
      onDocument(source, () => useImageDialog.getState().show(useDocuments.getState().activeId!));
      break;
    case "insert_link":
      onDocument(source, () => useLinkDialog.getState().show(useDocuments.getState().activeId!));
      break;
    case "comment_new":
      onDocument(source, () => beginComment());
      break;
    // The formatting commands, handled above by `formatOf` (listed for the registry check).
    case "bold":
    case "italic":
    case "strikethrough":
    case "inline_code":
    case "paragraph":
    case "heading_1":
    case "heading_2":
    case "heading_3":
    case "heading_4":
    case "heading_5":
    case "heading_6":
    case "bullet_list":
    case "ordered_list":
    case "quote":
    case "code_block":
      break;
    case "next_panel":
      if (!dialogOpen()) void cyclePanel(1);
      break;
    case "prev_panel":
      if (!dialogOpen()) void cyclePanel(-1);
      break;
    case "clear_recents":
      void clearRecents().catch((e: unknown) => useUi.getState().notify(errorMessage(e), "error"));
      break;
    case "toggle_focus":
      toggleFocus();
      break;
    case "toggle_typewriter":
      toggleTypewriter();
      break;
    case "quit":
      void requestQuit();
      break;
    case "export":
      useExport.getState().show();
      break;
    case "shortcuts":
      useUi.getState().toggleShortcuts();
      break;
    case "copy_diagnostics":
      void ipc
        .diagnosticsCopy()
        .then(() => useUi.getState().notify("Diagnostics copied to the clipboard (versions, counts and the recent log; no document text)."))
        .catch((e: unknown) => useUi.getState().notify(`Could not copy diagnostics: ${errorMessage(e)}`, "error"));
      break;
    case "tab_move_left":
      docs.moveActive(-1);
      break;
    case "tab_move_right":
      docs.moveActive(1);
      break;
    case "settings":
      useUi.getState().openSettings();
      break;
    case "new_draft":
      void docs.newDraft();
      break;
    case "open_folder":
      void useFolder.getState().pickAndOpenFolder();
      break;
    case "open_file":
      void ipc.pickMarkdownFiles().then(openPaths);
      break;
    case "save":
      void docs.saveActive();
      void saveVersionActive();
      break;
    case "close_tab":
      void closeTab();
      break;
    // Sent when the keys are pressed while a web page has the keyboard.
    case "browser_new_tab":
      void newBrowserTab();
      break;
    case "browser_close_tab":
      void closeBrowserTabByKey();
      break;
    case "toggle_view":
      docs.toggleView();
      break;
    case "toggle_sidebar":
      togglePanel("sidebar");
      break;
    case "toggle_drawer":
      togglePanel("drawer");
      break;
    case "toggle_browser":
      togglePanel("browser");
      break;
    case "focus_address":
      void handleModL();
      break;
    case "toggle_chat":
      togglePanel("chat");
      // Shown from the keyboard: ready to type.
      if (isPanelShown("chat")) useComposer.getState().focus();
      break;
    case "zoom_in":
      void settings.update({ zoom: clampZoom(settings.prefs.zoom + ZOOM_STEP) });
      break;
    case "zoom_out":
      void settings.update({ zoom: clampZoom(settings.prefs.zoom - ZOOM_STEP) });
      break;
    case "zoom_reset":
      void settings.update({ zoom: 1 });
      break;
    case "undo":
    case "redo": {
      const d = activeDoc();
      const handle = d ? getEditor(d.id, d.view) : undefined;
      const inEditor = document.activeElement?.closest(".ProseMirror, .cm-editor");
      if (handle && inEditor) {
        if (id === "undo") handle.undo();
        else handle.redo();
      } else {
        document.execCommand(id);
      }
      break;
    }
    default:
      break;
  }
}
