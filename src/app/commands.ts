/** One command bus for menu items, toolbar buttons and shortcuts. */
import { browserIpc, errorMessage, ipc } from "../lib/ipc";
import { activeDoc, useDocuments } from "../stores/documents";
import { useFolder } from "../stores/folder";
import { isPanelShown, useLayout, type PanelId } from "../stores/layout";
import { useComposer } from "../features/chat/composerStore";
import { clampZoom, useSettings, ZOOM_STEP } from "../stores/settings";
import { useUi } from "../stores/ui";
import { getEditor, type FormatCommand } from "../features/editor/formatCommands";
import { dialogOpen } from "../components/Dialog";
import { beginComment } from "../features/comments/actions";
import { cyclePanel, leavePage } from "../features/layout/focusCycle";
import { askAboutSelection } from "../features/chat/askSelection";
import { beginCite } from "../features/sources/cite";
import { focusPageNow } from "../features/browser/pageFocus";
import { useLinkDialog } from "../features/links/linkDialogStore";
import { formatOf } from "../features/workspace/formatTools";
import { pushMenuChecks } from "../features/writing/menuSync";
import { closeBrowserTabByKey, handleModL, newBrowserTab, routeBrowserFind } from "../features/browser/store";
import { READING_VERSION, saveVersionActive, viewingVersion } from "../features/versions/store";
import { useFind } from "../features/find/store";
import { focusFolderSearch } from "../features/search/store";
import { requestQuit } from "./quit";
import { useExport } from "../features/export/store";
import { useImageDialog } from "../features/images/store";
import { leaveFocusMode, toggleFocus, toggleTypewriter } from "../features/writing/modes";
import { CLOSE_TAB_EVENT } from "../components/useTabStrip";
import { runReviewCommand } from "../features/review/shortcuts";
import { runUndo, topUndo } from "../features/review/undo";
import { openReviewOptions } from "../features/review/ReviewOptions";
import { setModeFromMenu } from "../features/policy/menuMode";
import { stepChangedFile } from "../features/git/store";
import { useChat } from "../features/chat/store";
import type { AgentMode } from "../features/policy/ipc";
import type { SideView } from "../stores/layout";
import { followLinkAtCursor } from "../features/links/keyFollow";
import { openSelectionMenu } from "../features/editor/selectionToolbar";

/** Where a command came from: a button of the document's own toolbar says which document is meant. */
export type CommandSource = "toolbar" | "menu-or-key";

/**
 * Runs a command that writes into the active document. From a menu or a key it holds back when the
 * keyboard is somewhere that is not the document: a field (chat, search, a name), a code block's own
 * editor, or the page in the browser panel (menu accelerators reach the app from there too).
 */
function onDocument(source: CommandSource, run: () => void): void {
  if (!useDocuments.getState().activeId || dialogOpen()) return;
  // An old version stands in the document's place: nothing writes into the live text behind it.
  if (viewingVersion(useDocuments.getState().activeId)) return useUi.getState().notify(READING_VERSION);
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

function togglePanel(id: PanelId): void {
  // Asked for from focus mode, a panel is to be seen: focus mode ends.
  if (useLayout.getState().focus) {
    leaveFocusMode();
    useLayout.getState().setFocus(false);
    useLayout.getState().setVisible(id, true);
  } else useLayout.getState().toggle(id);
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
    case "cite":
      onDocument(source, () => beginCite());
      break;
    case "ask_agent":
      onDocument(source, askAboutSelection);
      break;
    case "follow_link":
      onDocument(source, () => void followLinkAtCursor());
      break;
    case "selection_menu":
      onDocument(source, () => {
        if (!openSelectionMenu()) useUi.getState().notify("Select some text in the Formatted view first; the menu is for the selection.");
      });
      break;
    case "select_next_occurrence":
    case "select_all_occurrences":
      onDocument(source, () => {
        const d = activeDoc();
        if (d?.view !== "source") return useUi.getState().notify("Selecting occurrences works in the Source view (⌘R switches).");
        getEditor(d.id, "source")?.occurrences?.(id === "select_all_occurrences" ? "all" : "next");
      });
      break;
    case "review_undo": {
      const id = docs.activeId;
      if (id && topUndo(id)) runUndo(id);
      else useUi.getState().notify("No review action to undo.");
      break;
    }
    case "review_options":
      if (docs.activeId && !dialogOpen()) openReviewOptions(docs.activeId);
      break;
    case "agent_mode_direct":
    case "agent_mode_audit":
    case "agent_mode_propose":
    case "agent_mode_comment":
      void setModeFromMenu(id.slice("agent_mode_".length) as AgentMode);
      break;
    case "git_next_file":
    case "git_prev_file":
      void stepChangedFile(id === "git_next_file" ? 1 : -1);
      break;
    case "show_files":
    case "show_outline":
    case "show_versions": {
      if (useLayout.getState().focus) {
        leaveFocusMode();
        useLayout.getState().setFocus(false);
      }
      const view = id.slice("show_".length) as SideView;
      useLayout.getState().showSide(view);
      setTimeout(() => document.querySelector<HTMLElement>('[data-panel="sidebar"]')?.focus(), 0);
      break;
    }
    case "chat_new":
      void useChat
        .getState()
        .newChat()
        .then(() => {
          useLayout.getState().setVisible("chat", true);
          useComposer.getState().focus();
        });
      break;
    // The review and comment commands (their keys are caught in `review/shortcuts.ts` first).
    case "change_next":
    case "change_prev":
    case "change_accept":
    case "change_reject":
    case "comment_next":
    case "comment_prev":
    case "comment_cards":
    case "comment_markers":
    case "review_list":
    case "file_next":
    case "file_prev":
      if (!dialogOpen()) runReviewCommand(id);
      break;
    // Bound where the keyboard is: in the browser's controls, and (natively) in the page.
    case "focus_page":
      void focusPageNow();
      break;
    case "leave_page":
      leavePage(1);
      break;
    case "leave_page_back":
      leavePage(-1);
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
    case "toggle_margin":
      togglePanel("margin");
      break;
    case "toggle_sources":
      togglePanel("sources");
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
