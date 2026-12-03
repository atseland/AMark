// Typed wrappers around every Tauri command. The UI must not call `invoke` directly.
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { AgentId, AgentInfo, ApprovalChoice, Attachment, ChatItem, CliStatus, ImageInput, Permission, SessionRow, SessionStatus } from "../features/chat/types";

export interface IpcError {
  kind: string;
  message: string;
}

export function errorMessage(e: unknown): string {
  if (e && typeof e === "object" && "message" in e) return String((e as { message: unknown }).message);
  return String(e);
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    if (e && typeof e === "object" && "kind" in e) throw e as IpcError;
    throw { kind: "other", message: String(e) } satisfies IpcError;
  }
}

export interface TreeNode {
  name: string;
  path: string;
  is_dir: boolean;
  children?: TreeNode[];
}
export interface TreeResult {
  root: TreeNode;
  truncated: boolean;
  node_count: number;
}
export interface FileContent {
  content: string;
  mtime_ms: number;
  /** Hash of the bytes on disk; pass it back to `writeFileIfUnchanged`. */
  hash: string;
}
/** Result of a guarded write. `written: false`: the file changed on disk since the expected hash and was left alone. */
export interface GuardedWrite {
  written: boolean;
  hash: string;
  mtimeMs: number;
}
export interface Recent {
  path: string;
  kind: "file" | "folder";
  opened_at: string;
}
export interface Draft {
  id: string;
  raw: string;
  updated_at: string;
}

export type ThemePref = "system" | "light" | "dark";
export type ViewMode = "formatted" | "source";

export interface TextSearchFlags {
  caseSensitive: boolean;
  wholeWord: boolean;
  regex: boolean;
}
export type ExportFormat = "docx" | "pdf" | "html";

/** Preferences stored as one JSON object in `app_settings.preferences`. Keys follow the original's names where one exists. */
export interface Prefs {
  /** Find / search flags (Mod-F panel and folder search). */
  text_search_flags?: Partial<TextSearchFlags>;
  /** Deepest heading level shown in the outline (1-6). */
  outline_depth?: number;
  export_format?: ExportFormat;
  export_with_comments?: boolean;
  export_with_trackchanges?: boolean;
  theme?: ThemePref;
  zoom?: number;
  /** Reading settings (Settings > Editor; ranges and defaults in app/reading.ts). Body text size in px (default 17). */
  body_font_size?: number;
  /** Line height of the text (default 1.6). */
  line_height?: number;
  /** Text column of the Formatted view in ch (default 70). */
  column_width?: number;
  show_line_numbers_raw?: boolean;
  default_view?: ViewMode;
  folder_show_ignored?: boolean;
  folder_scan_max_nodes?: number;
  /** Agent browser navigation: `ask_new_sites` (default) asks before the agent opens a site you have not visited this session; `trusted` never asks. */
  agent_browser_autonomy?: "ask_new_sites" | "trusted";
  /** Author of new comments (default: the OS account's full name). */
  reviewer_name?: string;
  /** Author of comments and replies the agent writes (default: "Claude"). */
  agent_comment_name?: string;
  /** Review change grouping: word | sentence | block (default sentence). */
  diff_granularity?: "word" | "sentence" | "block";
  /** Explicit paths of external tools (claude, gemini, pandoc, typst, git); empty = detect. Settings > Tools. */
  tool_paths?: Record<string, string>;
  /** Folder (relative to the document) pasted images go to; `<docname>` and `<date>` are replaced. Default `<docname>.assets/`. */
  image_folder_template?: string;
  /** `copy` (default): images chosen by path are copied into the folder; `link`: files inside the document's folder are linked in place. */
  image_insert_mode?: "copy" | "link";
  /** Parse `$...$` as inline maths (default on). */
  inline_math?: boolean;
  /** What to do when pasted text starts with front matter. */
  paste_front_matter_mode?: "ask" | "keep" | "strip";
  /** F8: dim everything but the current block. */
  focus_mode?: boolean;
  /** F9: keep the caret line vertically centred. */
  typewriter_mode?: boolean;
  /** Front matter panel open in the Formatted view (default closed). */
  front_matter_open?: boolean;
}

/** Command whose request body is raw bytes (images); `headers` carry the small arguments (ASCII, percent-encoded). */
async function callRaw<T>(cmd: string, body: Uint8Array, headers: Record<string, string>): Promise<T> {
  try {
    return await invoke<T>(cmd, body, { headers });
  } catch (e) {
    if (e && typeof e === "object" && "kind" in e) throw e as IpcError;
    throw { kind: "other", message: String(e) } satisfies IpcError;
  }
}

export interface SavedImage {
  /** Relative link for the document (percent-encoded). */
  link: string;
  path: string;
  copied: boolean;
}
export interface RemoteImage {
  dataUrl: string;
  mime: string;
  bytes: number;
}

export const imageIpc = {
  /** Writes pasted / dropped bytes beside the document (folder from the `image_folder_template` pref). */
  save: (docPath: string, bytes: Uint8Array, name?: string) =>
    callRaw<SavedImage>("image_save", bytes, { "x-amark-doc": encodeURIComponent(docPath), ...(name ? { "x-amark-name": encodeURIComponent(name) } : {}) }),
  /** A local file or (with `fetchUrl`) a web address, brought into the document's image folder. */
  import: (doc: string, source: string, fetchUrl = false) => call<SavedImage>("image_import", { doc, source, fetchUrl }),
  /** Downloads a remote image in Rust (size / type limits) and returns it as a data URL. */
  fetchRemote: (url: string, approvedHosts: string[]) => call<RemoteImage>("image_fetch_remote", { url, approvedHosts }),
  /** Replaces what the `amark-img://` scheme may serve: the open folder and the open documents' folders. */
  scopeSet: (folder: string | null, docDirs: string[]) => call<void>("image_scope_set", { folder, docDirs }),
  pickFile: () => call<string | null>("pick_image_file"),
};

export const ipc = {
  pickFolder: () => call<string | null>("pick_folder"),
  pickMarkdownFiles: () => call<string[]>("pick_markdown_files"),
  saveFileDialog: (defaultName: string, dir?: string | null) =>
    call<string | null>("save_file_dialog", { defaultName, dir: dir ?? null }),

  /** `agent`: for the agent's tools, which never see AMark's own data. */
  listDirTree: (root: string, showIgnored?: boolean, maxNodes?: number, agent?: boolean) =>
    call<TreeResult>("list_dir_tree", { root, showIgnored, maxNodes, agent }),
  /** Which of these paths (absolute, or `file://`) are AMark's own data, closed to agents. */
  privatePaths: (paths: string[]) => call<boolean[]>("private_paths", { paths }),
  readFile: (path: string) => call<FileContent>("read_file", { path }),
  /** Atomic write. Resolves with the new mtime (ms). */
  writeFile: (path: string, content: string) => call<number>("write_file", { path, content }),
  /**
   * Atomic write that refuses (written: false) when the file no longer has `expectedHash`.
   * `agentEdit`: the text contains an edit an agent made through the MCP bridge; such a save never
   * records an approval for a `propose` / `comment` file.
   */
  writeFileIfUnchanged: (path: string, expectedHash: string | null, content: string, allowMissing = false, agentEdit = false) =>
    call<GuardedWrite>("write_file_if_unchanged", { path, expectedHash, content, allowMissing, agentEdit }),
  /** The one spelling of a path documents are keyed by (symlinks resolved; new files: canonical parent + name). */
  canonicalPath: (path: string) => call<string>("canonical_path", { path }),
  createFile: (path: string, content?: string) => call<void>("create_file", { path, content }),
  /** File tree rename / move. `confirm` set: the edit policy asks first, nothing was done; call again with `confirmed`. */
  /** Help > Copy Diagnostics: builds the report and puts it on the clipboard; returns it too. */
  diagnosticsCopy: () => call<string>("diagnostics_copy"),
  renamePath: (from: string, to: string, confirmed = false) => call<{ confirm: string[] | null; done: boolean; notes: string[] }>("rename_path", { from, to, confirmed }),
  trashPath: (path: string) => call<void>("trash_path", { path }),
  revealInFinder: (path: string) => call<void>("reveal_in_finder", { path }),
  pathKind: (path: string) => call<"file" | "dir" | "missing">("path_kind", { path }),
  documentId: (path: string) => call<string>("document_id", { path }),

  prefsGet: () => call<Prefs>("prefs_get"),
  /** Shallow merge; a `null` value removes the key. Resolves with the full object. */
  prefsSet: (patch: Record<string, unknown>) => call<Prefs>("prefs_set", { patch }),

  recentsList: (kind: "file" | "folder", limit?: number) => call<Recent[]>("recents_list", { kind, limit }),
  recentsAdd: (path: string, kind: "file" | "folder") => call<void>("recents_add", { path, kind }),
  recentsRemove: (path: string) => call<void>("recents_remove", { path }),
  recentsClear: (kind: "file" | "folder") => call<void>("recents_clear", { kind }),

  draftCreate: () => call<Draft>("draft_create"),
  draftSave: (id: string, raw: string) => call<void>("draft_save", { id, raw }),
  draftGet: (id: string) => call<Draft | null>("draft_get", { id }),
  draftList: () => call<Draft[]>("draft_list"),
  draftDelete: (id: string) => call<void>("draft_delete", { id }),

  workspaceGet: () => call<unknown>("workspace_get"),
  workspaceSet: (workspace: unknown) => call<void>("workspace_set", { workspace }),

  takePendingOpen: () => call<string[]>("take_pending_open"),
  frontendLog: (level: string, message: string) => call<void>("frontend_log", { level, message }),
  quitApp: () => call<void>("quit_app"),
  /** The frontend took over a quit request (true) or cancelled it (false): disables the 3 s force-exit watchdog. */
  quitAck: (ack: boolean) => call<void>("quit_ack", { ack }),
  setMenuChecked: (id: string, checked: boolean) => call<void>("set_menu_checked", { id, checked }),
  /** Writes the words of a menu line that only says something (Review > Agent Mode's document). */
  setMenuLabel: (id: string, text: string) => call<void>("set_menu_label", { id, text }),
  appInfo: () => call<{ name: string; version: string; build: "debug" | "release" }>("app_info"),
};

export const events = {
  /** Native menu item activated; payload is the menu item id. */
  onCommand: (fn: (id: string) => void): Promise<UnlistenFn> => listen<string>("amark://command", (e) => fn(e.payload)),
  /** Files were handed to the app (Finder open, second launch); drain with `ipc.takePendingOpen`. */
  /** Cmd-Q / last window closed: flush pending saves, then call `ipc.quitApp`. */
  onQuitRequested: (fn: () => void): Promise<UnlistenFn> => listen("amark://quit-requested", () => fn()),
  onPendingOpen: (fn: () => void): Promise<UnlistenFn> => listen("amark://pending-open", () => fn()),
};

// ---- browser panel (M1) ----

/** One tab of the browser panel. */
export interface BrowserTab {
  id: number;
  url: string;
  title: string;
  loading: boolean;
  /** `data:` URL of the page's icon. */
  favicon: string | null;
  /** The tab waits for a user name and password. */
  needsAuth: boolean;
  /** The latest load failed: the panel shows this in the page's place. `url` and `title` stay what the view holds. */
  failure?: BrowserFailure | null;
  /** What the agent is doing with the tab (`waiting`: an approval card about it waits for the user). */
  agent?: "reading" | "acting" | "waiting" | null;
}

/** A page that could not be loaded. */
export interface BrowserFailure {
  url: string;
  reason: string;
}

export interface BrowserDownload {
  id: number;
  tab: number;
  fileName: string;
  path: string;
  host: string;
  /** `waiting`: the agent caused it and the user has to allow it. */
  status: "waiting" | "downloading" | "done" | "failed" | "cancelled";
  detail: string;
  /** It started in a tab the agent had acted on and the user had not touched since. */
  byAgent: boolean;
}

export interface BrowserNotice {
  id: number;
  tab: number;
  message: string;
  /** When it (last) happened, ms since 1970. */
  at: number;
}

/** A pending HTTP sign-in. */
export interface BrowserAuth {
  id: number;
  tab: number;
  host: string;
  port: number;
  realm: string;
  /** The password would travel unprotected. */
  insecure: boolean;
  /** The previous attempt was rejected. */
  failed: boolean;
}

/** State of the browser panel, pushed as `browser://state`. The flat fields describe the active tab. */
export interface BrowserNavState {
  url: string;
  title: string;
  loading: boolean;
  /** 0..1 while loading. */
  progress: number;
  canGoBack: boolean;
  canGoForward: boolean;
  /** The native webview exists. */
  created: boolean;
  /** The native webview is currently on screen. */
  visible: boolean;
  activeTab: number;
  tabs: BrowserTab[];
  downloads: BrowserDownload[];
  notices: BrowserNotice[];
  /** The active tab's pending sign-in. */
  auth: BrowserAuth | null;
}

export interface BrowserFindResult {
  found: boolean;
  count: number | null;
  /** 1-based position of the selected match. */
  current: number | null;
}

export interface LinkDestination {
  url: string;
  /** The host that answers, as AMark's own URL parser reads it. */
  host: string;
  /** Why the user is asked first; null where the agent could have gone by itself. */
  ask: string | null;
}

export const browserIpc = {
  state: () => call<BrowserNavState>("browser_state"),
  /** Slot rectangle in logical window px (CSS px x webview zoom). */
  setBounds: (x: number, y: number, width: number, height: number) => call<void>("browser_set_bounds", { x, y, width, height }),
  setVisible: (visible: boolean) => call<void>("browser_set_visible", { visible }),
  /** `tab`: the tab to load it in; without it the active one. */
  navigate: (input: string, tab?: number) => call<void>("browser_navigate", { input, tab }),
  /** Where a link written in a document leads, and whether following it needs the user's yes. */
  linkDestination: (href: string) => call<LinkDestination>("browser_link_destination", { href }),
  /** Follows a document's link in the active tab; the site does not become "opened by the user". */
  followLink: (href: string, confirmed: boolean) => call<void>("browser_follow_link", { href, confirmed }),
  back: () => call<void>("browser_back"),
  forward: () => call<void>("browser_forward"),
  reload: () => call<void>("browser_reload"),
  stop: () => call<void>("browser_stop"),
  openExternal: (url?: string) => call<void>("browser_open_external", { url }),
  /** PNG data URL of the current page (placeholder while an overlay covers the native view). */
  snapshotImage: () => call<string>("browser_snapshot_image"),
  hasFocus: () => call<boolean>("browser_has_focus"),
  focusMain: () => call<void>("browser_focus_main"),
  /** Gives the keyboard to the active tab's page; false when it is not on screen. */
  focusPage: () => call<boolean>("browser_focus_page"),
  tabNew: () => call<number>("browser_tab_new"),
  tabClose: (tab: number) => call<void>("browser_tab_close", { tab }),
  tabActivate: (tab: number) => call<void>("browser_tab_activate", { tab }),
  /** Find in the active page; `fresh` when the query changed. */
  find: (query: string, backwards: boolean, fresh: boolean) => call<BrowserFindResult>("browser_find", { query, backwards, fresh }),
  downloadRespond: (id: number, allow: boolean) => call<void>("browser_download_respond", { id, allow }),
  downloadDismiss: (id: number) => call<void>("browser_download_dismiss", { id }),
  noticeDismiss: (id: number) => call<void>("browser_notice_dismiss", { id }),
  /** `username: null` cancels the sign-in. The values go to WebKit only. */
  authRespond: (id: number, username: string | null, password: string | null) => call<void>("browser_auth_respond", { id, username, password }),
};

export const browserEvents = {
  onState: (fn: (s: BrowserNavState) => void): Promise<UnlistenFn> => listen<BrowserNavState>("browser://state", (e) => fn(e.payload)),
  /** The agent asked for the browser panel to be shown. */
  onShow: (fn: () => void): Promise<UnlistenFn> => listen("browser://show", () => fn()),
};

// ---- agent chat + UI bridge (M2) ----

export const agentIpc = {
  providers: () => call<AgentInfo[]>("agent_providers"),
  /** Whether the agent's program is there and signed in (Claude's when none is named). */
  cliStatus: (provider?: AgentId) => call<CliStatus>("agent_cli_status", { provider: provider ?? null }),
  sessionsList: () =>
    call<{ sessions: SessionRow[]; statuses: Record<string, SessionStatus> }>(
      "agent_sessions_list",
    ),
  sessionCreate: (cwd: string | null, model: string | null, provider?: AgentId) =>
    call<SessionRow>("agent_session_create", { cwd, model, provider: provider ?? null }),
  sessionDelete: (sessionId: string) => call<void>("agent_session_delete", { sessionId }),
  /** An empty title goes back to the automatic one. */
  sessionRename: (sessionId: string, title: string) => call<void>("agent_session_rename", { sessionId, title }),
  /** Sends the last user message of the chat again. */
  retry: (sessionId: string, model: string | null) => call<void>("agent_retry", { sessionId, model }),
  /** An image of a chat message as a `data:` URL. */
  image: (sessionId: string, imageId: string) => call<string>("agent_image", { sessionId, imageId }),
  readImageFile: (path: string) => call<ImageInput & { name: string }>("agent_read_image_file", { path }),
  items: (sessionId: string) => call<ChatItem[]>("agent_items", { sessionId }),
  /** The chats in which a message of the user's carries `needle`. */
  sessionsMentioning: (needle: string) => call<string[]>("agent_sessions_mentioning", { needle }),
  /** `model`: a model id, `"default"` to reset to the CLI default, `null` to keep the chat's model. */
  send: (sessionId: string, text: string, model: string | null, images: ImageInput[] = [], attachments: Attachment[] = []) =>
    call<void>("agent_send", { sessionId, text, model, images, attachments }),
  interrupt: (sessionId: string) => call<void>("agent_interrupt", { sessionId }),
  approvalRespond: (approvalId: string, choice: ApprovalChoice) =>
    call<boolean>("agent_approval_respond", { approvalId, choice }),
  permissions: (sessionId: string) => call<Permission[]>("agent_permissions", { sessionId }),
  permissionRevoke: (sessionId: string, permissionId: string) => call<boolean>("agent_permission_revoke", { sessionId, permissionId }),
};

export const agentEvents = {
  onPermissions: (fn: (p: { sessionId: string; permissions: Permission[] }) => void): Promise<UnlistenFn> =>
    listen<{ sessionId: string; permissions: Permission[] }>("agent://permissions", (e) => fn(e.payload)),
  onItem: (fn: (e: { sessionId: string; item: ChatItem }) => void): Promise<UnlistenFn> =>
    listen<{ sessionId: string; item: ChatItem }>("agent://item", (e) => fn(e.payload)),
  onDelta: (fn: (e: { sessionId: string; itemId: number; text: string }) => void): Promise<UnlistenFn> =>
    listen<{ sessionId: string; itemId: number; text: string }>("agent://delta", (e) => fn(e.payload)),
  onStatus: (fn: (e: { sessionId: string; status: SessionStatus }) => void): Promise<UnlistenFn> =>
    listen<{ sessionId: string; status: SessionStatus }>("agent://status", (e) => fn(e.payload)),
  onSession: (fn: (s: SessionRow) => void): Promise<UnlistenFn> =>
    listen<SessionRow>("agent://session", (e) => fn(e.payload)),
};

export interface BridgeRequest {
  id: string;
  tool: string;
  args: Record<string, unknown>;
}

export const bridgeIpc = {
  respond: (id: string, result: unknown, error?: string) =>
    call<boolean>("ui_bridge_respond", error === undefined ? { id, result: result ?? null } : { id, error }),
  onRequest: (fn: (r: BridgeRequest) => void): Promise<UnlistenFn> =>
    listen<BridgeRequest>("ui-bridge://request", (e) => fn(e.payload)),
  /** Rust gave up on a request (timeout, or the agent cancelled): stop working on it, do not commit. */
  onCancel: (fn: (id: string) => void): Promise<UnlistenFn> => listen<{ id: string }>("ui-bridge://cancel", (e) => fn(e.payload.id)),
};


// ---- review / versions / watch (M3a) ----

export interface SnapshotMeta {
  id: number;
  cause: string;
  name: string | null;
  inserted_at: string;
  size: number;
}
export interface Snapshot extends SnapshotMeta {
  content: string;
}
export interface BaselineRow {
  document_id: string;
  content: string;
  origin_kind: string;
  origin_ref: string | null;
  origin_label: string | null;
  lanes: string | null;
  disk_text: string | null;
  /** The review's numbering and decisions (`features/review/ledger.ts`). */
  ledger?: string | null;
}
/** A tracked file below the folder that may wait for review (`review_pending`). */
export interface PendingRow {
  path: string;
  content: string;
  origin_kind: string;
  origin_ref: string | null;
  lanes: string | null;
  disk_text: string | null;
  ledger: string | null;
  current: string;
  conflict: string | null;
}
export interface BaselinePatch {
  content?: string;
  origin_kind?: string;
  origin_ref?: string | null;
  origin_label?: string | null;
  lanes?: string;
  disk_text?: string;
  ledger?: string;
}
export interface FileChangeEvent {
  path: string;
  /** `renamed`: moved to `to` outside AMark (recognised by its content); its history already moved. */
  kind: "modified" | "removed" | "renamed";
  content: string | null;
  to?: string;
}

export const reviewIpc = {
  userName: () => call<string>("os_user_name_cmd"),
  baselineGet: (path: string) => call<BaselineRow | null>("review_get", { path }),
  baselineSet: (path: string, patch: BaselinePatch) => call<string>("review_set", { path, patch }),
  overwrittenAdd: (path: string, body: string) => call<void>("overwritten_add_cmd", { path, body }),
  overwrittenList: (path: string) => call<Array<{ id: number; inserted_at: string; size: number }>>("overwritten_list_cmd", { path }),
  overwrittenGet: (id: number) => call<string | null>("overwritten_get_cmd", { id }),
  conflictGet: (path: string) => call<string | null>("conflict_get_cmd", { path }),
  conflictSet: (path: string, json: string | null) => call<void>("conflict_set_cmd", { path, json }),
  snapshotCreate: (path: string, content: string, cause: string, name?: string | null) =>
    call<SnapshotMeta | null>("snapshot_create", { path, content, cause, name: name ?? null }),
  snapshotList: (path: string) => call<SnapshotMeta[]>("snapshot_list", { path }),
  snapshotGet: (id: number) => call<Snapshot>("snapshot_get", { id }),
  snapshotRename: (id: number, name: string | null) => call<void>("snapshot_rename", { id, name }),
  snapshotDelete: (id: number) => call<void>("snapshot_delete", { id }),
  watchPaths: (paths: string[]) => call<void>("watch_paths", { paths }),
  /** The reason an agent gave for one edit (`editId` is the `a:<id>` lane of the text it wrote), and its turn. */
  agentReasonSet: (path: string, editId: string, reason: string, turn?: string) => call<void>("agent_reason_set", { path, editId, reason, turn: turn ?? null }),
  agentReasons: (path: string) => call<Array<{ id: string; reason: string; turn?: string | null }>>("agent_reasons_get", { path }),
  /** The edits one agent turn made, in every file. */
  turnEdits: (turn: string) => call<Array<{ path: string; id: string }>>("agent_turn_edits", { turn }),
  /** Tracked files below `folder` that differ from their review baseline. */
  pending: (folder: string) => call<PendingRow[]>("review_pending", { folder }),
  onFileChanged: (fn: (e: FileChangeEvent) => void): Promise<UnlistenFn> =>
    listen<FileChangeEvent>("amark://file-changed", (e) => fn(e.payload)),
};

// ---- search + export (M3b) ----

export interface SearchLineMatch {
  line: number;
  text: string;
  /** [start, end) in UTF-16 units of `text`. */
  ranges: Array<[number, number]>;
}
export interface SearchFileResult {
  path: string;
  rel: string;
  matches: SearchLineMatch[];
  count: number;
}
export interface SearchSummary {
  files: number;
  matches: number;
  files_scanned: number;
  truncated: boolean;
  cancelled: boolean;
}
export interface NameHit {
  path: string;
  rel: string;
  score: number;
  positions: number[];
}

export const searchIpc = {
  /** `agent` (also on `text`): as for `ipc.listDirTree`. */
  names: (root: string, query: string, limit?: number, refresh?: boolean, agent?: boolean) =>
    call<NameHit[]>("search_names", { root, query, limit, refresh, agent }),
  /** Starts a streaming search under `id` (chosen by the caller); results arrive through `searchEvents`. */
  textStart: (id: string, root: string, query: string, flags: TextSearchFlags, glob?: string, maxMatches?: number) =>
    call<void>("search_text_start", { id, root, query, flags, glob, maxMatches }),
  cancel: (id: string) => call<void>("search_cancel", { id }),
  text: (root: string, query: string, flags: TextSearchFlags, glob?: string, maxMatches?: number, agent?: boolean) =>
    call<{ files: SearchFileResult[]; summary: SearchSummary }>("search_text", { root, query, flags, glob, maxMatches, agent }),
};

export const searchEvents = {
  onBatch: (fn: (e: { id: string; files: SearchFileResult[] }) => void): Promise<UnlistenFn> =>
    listen<{ id: string; files: SearchFileResult[] }>("search://batch", (e) => fn(e.payload)),
  onDone: (fn: (e: { id: string; summary?: SearchSummary; error?: string }) => void): Promise<UnlistenFn> =>
    listen<{ id: string; summary?: SearchSummary; error?: string }>("search://done", (e) => fn(e.payload)),
};

export interface ExportStatus {
  pandoc: { path: string | null; version: string | null };
  typst: { path: string | null; version: string | null };
  install_hint: string;
}
export interface ExportRequest {
  markdown: string;
  format: ExportFormat;
  output: string;
  includeComments: boolean;
  includeTrackChanges: boolean;
  title?: string;
  resourceDir?: string;
  /** The open folder: its images may be exported besides the document's own folder. */
  folder?: string;
  /** Hosts the user allowed for this document; only their remote images are exported. */
  approvedHosts?: string[];
  /** The document's file: Rust refuses an output that is this file. */
  source?: string;
  /** Pictures the Markdown refers to by bare file name (Mermaid diagrams rendered to PNG). */
  images?: Array<{ name: string; data: string }>;
}
export interface ExportResult {
  path: string;
  format: ExportFormat;
  warnings: string[];
  /** Images left out of the export because they are not permitted (outside the folders, host not allowed, not an image). */
  skipped: string[];
  bytes: number;
}

export const exportIpc = {
  status: () => call<ExportStatus>("export_status"),
  run: (req: ExportRequest) => call<ExportResult>("export_document", { req }),
  /** Save dialog for the export file; null when cancelled. */
  pickPath: (defaultName: string, dir: string | null, format: ExportFormat) =>
    call<string | null>("export_pick_path", { defaultName, dir, format }),
};
