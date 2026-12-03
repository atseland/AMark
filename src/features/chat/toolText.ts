/** How a tool call reads as a row of the transcript: "Edited notes.md", "Read page: Fjordmail". */
import { clip, fileName, hostOf, roleWords, toolName, visible } from "./approvalText";
import { toolLabel } from "./itemState";
import type { ChatItem } from "./types";

type Input = Record<string, unknown>;
const str = (o: Input, k: string): string => (typeof o[k] === "string" ? (o[k] as string) : "");

export interface RowWords {
  /** "Edited" once it has run, "Edit" while it runs or when it did not. */
  done: string;
  base: string;
  /** What it was aimed at (a file name, a site, quoted text). */
  target: string;
  /** Hover text: the whole path or address. */
  title?: string;
  /** The target is a command, set in the code font. */
  code?: boolean;
}

const words = (done: string, base: string, target = "", title?: string): RowWords => ({ done, base, target: visible(target), ...(title ? { title } : {}) });

function file(done: string, base: string, path: string, otherwise: string): RowWords {
  if (!path) return words(done, base, otherwise);
  return words(done, base, path.includes("/") || path.includes(".") ? fileName(path) : "a document", path);
}

const quoted = (s: string) => (s ? `“${clip(s, 48)}”` : "");

function pageTitle(result: string | undefined): string {
  const m = /^Title: (.+)$/m.exec(result ?? "");
  return m ? clip(m[1]!, 60) : "";
}

/** `card`: the approval folded into this row, which names the element of a click or typing. */
export function rowWords(item: ChatItem, card?: ChatItem): RowWords {
  const input = (item.input && typeof item.input === "object" ? item.input : {}) as Input;
  const { server } = toolLabel(item.name);
  const tool = toolName(item.name);
  if (typeof input.command === "string") return { ...words("Ran", "Run", clip(input.command, 60), visible(input.command)), code: true };
  const path = str(input, "file_path") || str(input, "path") || str(input, "notebook_path");
  const element = card?.card?.element?.state === "found" ? card.card.element : null;
  const on = element?.name ? `${roleWords(element)} “${clip(element.name, 48)}”` : "";
  const url = str(input, "url");
  if (server && server !== "amark") return words("Used", "Use", `${toolLabel(item.name).tool} (${server})`);
  switch (tool) {
    case "Read":
    case "read_document":
      return file("Read", "Read", path, "the open document");
    case "Write":
      return file("Wrote", "Write", path, "a file");
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
    case "edit_document":
      return file("Edited", "Edit", path, "the open document");
    case "insert_text":
      return file("Added text to", "Add text to", path, "the open document");
    // An ACP agent's own tools without a Claude counterpart.
    case "Delete":
      return file("Deleted", "Delete", path, "a file");
    case "Move":
      return file("Moved", "Move", path, "a file");
    case "insert_image":
      return file("Inserted an image into", "Insert an image into", path, "the open document");
    case "propose_edit":
      return file("Proposed a change to", "Propose a change to", path, "the open document");
    case "add_citation":
      return file("Added a citation to", "Add a citation to", path, "the open document");
    case "open_document":
      return file("Opened", "Open", path, "a document");
    case "close_tab":
      return file("Closed", "Close", path, "the open document");
    case "get_outline":
      return file("Read the outline of", "Read the outline of", path, "the open document");
    case "export_document":
      return file("Exported", "Export", path, "the open document");
    case "git_commit":
      return file("Committed", "Commit", path, "the open document");
    case "save_version":
      return file("Saved a version of", "Save a version of", path, "the open document");
    case "restore_version":
      return file("Restored a version of", "Restore a version of", path, "the open document");
    case "list_versions":
    case "show_version":
      return file("Looked at versions of", "Look at versions of", path, "the open document");
    case "list_changes":
      return file("Listed changes in", "List changes in", path, "the open document");
    case "accept_change":
    case "accept_all":
      return file("Accepted changes in", "Accept changes in", path, "the open document");
    case "reject_change":
    case "reject_all":
      return file("Rejected changes in", "Reject changes in", path, "the open document");
    case "set_baseline":
    case "set_baseline_to_git_ref":
      return file("Moved the review baseline of", "Move the review baseline of", path, "the open document");
    case "list_comments":
      return file("Read comments in", "Read comments in", path, "the open document");
    case "add_comment":
      return file("Commented on", "Comment on", path, "the open document");
    case "reply_comment":
      return file("Replied to a comment in", "Reply to a comment in", path, "the open document");
    case "resolve_comment":
      return file("Resolved a comment in", "Resolve a comment in", path, "the open document");
    case "check_sources":
      return file("Checked the sources of", "Check the sources of", path, "the open document");
    case "list_sources":
      return path ? file("Listed the sources of", "List the sources of", path, "") : words("Listed captured pages", "List captured pages");
    case "capture_source":
      return words("Captured the page", "Capture the page", pageTitle(item.result));
    case "get_source":
      return words("Read a captured page", "Read a captured page");
    case "find_in_document":
      return words("Searched the document for", "Search the document for", quoted(str(input, "query")));
    case "Grep":
      return words("Searched files for", "Search files for", quoted(str(input, "pattern")));
    case "search_files":
      return words("Searched files for", "Search files for", quoted(str(input, "query")));
    case "Glob":
      return words("Looked for files", "Look for files", str(input, "pattern"));
    case "list_files":
      return words("Listed files", "List files", path ? fileName(path) : "", path || undefined);
    case "browser_open":
    case "browser_navigate": {
      const action = str(input, "action");
      if (action) return words(`Went ${action === "reload" ? "to the same page again" : action}`, action === "reload" ? "Reload the page" : `Go ${action}`);
      return url ? words("Opened", "Open", hostOf(/^[a-z]+:/i.test(url) ? url : `https://${url}`), url) : words("Showed the browser", "Show the browser");
    }
    case "browser_snapshot":
      return pageTitle(item.result) ? words("Read page:", "Read page:", pageTitle(item.result)) : words("Read the page", "Read the page");
    case "browser_screenshot":
      return words("Took a screenshot", "Take a screenshot");
    case "browser_click":
      return on ? words("Clicked", "Click", on) : words("Clicked in the page", "Click in the page");
    case "browser_type":
      return words("Typed", "Type", `${quoted(str(input, "text"))}${on ? ` into ${on}` : ""}`);
    case "browser_select":
      return words("Chose", "Choose", `${quoted(str(input, "value"))}${on ? ` in ${on}` : ""}`);
    case "browser_press":
      return words("Pressed", "Press", str(input, "key"));
    case "browser_hover":
      return words("Pointed at an element", "Point at an element");
    case "browser_scroll":
      return words("Scrolled the page", "Scroll the page");
    case "browser_wait_for":
      return words("Waited for the page", "Wait for the page", quoted(str(input, "text") || str(input, "selector")));
    case "browser_evaluate":
      return words("Ran JavaScript in the page", "Run JavaScript in the page");
    case "browser_get_state":
      return words("Listed the browser tabs", "List the browser tabs");
    case "get_ui_state":
      return words("Looked at the window", "Look at the window");
    case "get_selection":
      return words("Read the selection", "Read the selection");
    case "set_panels":
    case "focus":
      return words("Arranged the window", "Arrange the window");
    case "set_view_mode":
      return words("Switched the view", "Switch the view", str(input, "mode"));
    case "git_status":
      return words("Checked git status", "Check git status");
    case "git_log":
    case "git_show":
    case "git_blame":
      return file("Read the git history of", "Read the git history of", path, "the open document");
    case "list_decisions":
      return words("Read your decisions on proposals", "Read your decisions on proposals");
    case "WebFetch":
      return words("Fetched", "Fetch", url ? hostOf(url) : "", url || undefined);
    case "WebSearch":
      return words("Searched the web for", "Search the web for", quoted(str(input, "query")));
    default:
      return words("Used", "Use", tool);
  }
}

export type RowState = "running" | "waiting" | "done" | "failed" | "stopped" | "denied" | "skipped";

export const STATE_WORD: Record<RowState, string> = { running: "Running", waiting: "Waiting for you", done: "Done", failed: "Failed", stopped: "Stopped", denied: "Denied by you", skipped: "Not run" };

/** `cards`: the approvals that belong to this row. */
export function rowState(item: ChatItem, cards: ChatItem[]): RowState {
  if (cards.some((c) => c.status === "pending")) return "waiting";
  if (item.status === "running") return "running";
  const failed = item.status === "error" || item.isError;
  const last = cards[cards.length - 1]?.status;
  if (failed && last === "denied") return "denied";
  if (failed && (last === "cancelled" || last === "expired")) return "skipped";
  if (item.status === "interrupted") return "stopped";
  return failed ? "failed" : "done";
}

export interface EditSummary {
  path: string;
  /** The text the edit put into the document, to find it again. */
  after: string;
  /** "“Open questions” → “Open questions (updated)”" */
  line: string;
}

/** For rows that changed an open document: what changed, in one line. */
export function editSummary(item: ChatItem): EditSummary | null {
  const tool = toolName(item.name);
  if ((tool !== "edit_document" && tool !== "insert_text") || item.status !== "done" || item.isError || /propos/i.test(item.result ?? "")) return null;
  const input = (item.input ?? {}) as Input;
  const path = str(input, "path");
  const q = (s: string) => `“${visible(clip(s, 40))}”`;
  if (tool === "insert_text") return { path, after: str(input, "text"), line: `Added ${q(str(input, "text"))}` };
  if (typeof input.old_string === "string") {
    const after = str(input, "new_string");
    return { path, after, line: after ? `${q(input.old_string)} → ${q(after)}` : `Removed ${q(input.old_string)}` };
  }
  const after = str(input, "new_text");
  return { path, after, line: `Lines ${String(input.start_line)}–${String(input.end_line)} → ${q(after)}` };
}
