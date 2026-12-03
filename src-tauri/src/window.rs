//! Main window creation, geometry persistence and the native menu.
//!
//! Structure decision (see docs/DEVLOG.md): the main window is a `WebviewWindow` (one window with
//! one webview that fills it). M1 adds the browser as a child webview via
//! `main.as_ref().window().add_child(...)` (needs the `unstable` feature, enabled in Cargo.toml).
//! `smoke_child_webview` proves that call works on this setup.

use crate::db::{store, Db};
use crate::{MAIN_WINDOW};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::utils::config::BackgroundThrottlingPolicy;
use tauri::menu::{AboutMetadata, CheckMenuItem, Menu, MenuItem, MenuItemKind, PredefinedMenuItem, Submenu, HELP_SUBMENU_ID, WINDOW_SUBMENU_ID};
use tauri::{
    AppHandle, LogicalPosition, LogicalSize, Manager, TitleBarStyle, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent, Wry,
};

const DEFAULT_SIZE: (f64, f64) = (1280.0, 820.0);
const MIN_SIZE: (f64, f64) = (760.0, 480.0);

pub fn create_main_window(app: &AppHandle) -> tauri::Result<()> {
    let chrome = {
        let db = app.state::<Db>();
        store::window_state_get(&db, MAIN_WINDOW).map(|(_, c)| c).unwrap_or(Value::Null)
    };
    let f = |k: &str| chrome.get(k).and_then(Value::as_f64);

    let (w, h) = match (f("width"), f("height")) {
        (Some(w), Some(h)) if w >= MIN_SIZE.0 && h >= MIN_SIZE.1 => (w, h),
        _ => DEFAULT_SIZE,
    };
    // The Vite dev server is the app's page only in `tauri dev`.
    let dev_url = if tauri::is_dev() { app.config().build.dev_url.clone() } else { None };
    let mut builder = WebviewWindowBuilder::new(app, MAIN_WINDOW, WebviewUrl::App("index.html".into()))
        .title("AMark")
        .inner_size(w, h)
        .min_inner_size(MIN_SIZE.0, MIN_SIZE.1)
        .title_bar_style(TitleBarStyle::Overlay)
        .hidden_title(true)
        // WKWebView suspends JS of a hidden, occluded or screen-locked window after ~20 s. AMark's
        // timers (autosave debounce, watcher merges) and the agent's UI-bridge tools must keep
        // running while the user is away, so the main webview is never throttled.
        .background_throttling(BackgroundThrottlingPolicy::Disabled)
        .visible(false)
        .focused(!background())
        // The app's own page is the only thing this webview ever shows: it has the IPC permissions.
        // Called for sub-frames too, so nothing in a document can frame a web page either.
        .on_navigation(move |u| main_may_load(u, dev_url.as_ref()))
        // A link that asks for a new window (the link tooltip's address) goes to the default browser.
        .on_new_window(|u, _| {
            if matches!(u.scheme(), "http" | "https" | "mailto") {
                let _ = crate::browser::open_external(u.as_str());
            }
            tauri::webview::NewWindowResponse::Deny
        });

    // Restore the position only when it still lands on a connected monitor.
    match (f("x"), f("y")) {
        (Some(x), Some(y)) if position_on_screen(app, x, y) => builder = builder.position(x, y),
        _ => builder = builder.center(),
    }
    let window = builder.build()?;
    if chrome.get("maximized").and_then(Value::as_bool).unwrap_or(false) {
        let _ = window.maximize();
    }
    if chrome.get("fullscreen").and_then(Value::as_bool).unwrap_or(false) {
        let _ = window.set_fullscreen(true);
    }
    if background() {
        show_behind(&window.as_ref().window());
    } else {
        let _ = window.show();
    }
    place_traffic_lights(&window.as_ref().window());
    watch_geometry(&window);

    // Verification hooks (a screenshot, a script evaluated in the app's webview): debug builds only.
    // A release build must not take code to run with the app's permissions from its environment.
    #[cfg(debug_assertions)]
    {
        crate::snapshot::schedule_from_env(window.clone());
        crate::snapshot::eval_from_env(window.clone());
        if std::env::var_os("AMARK_SMOKE_CHILD").is_some() {
            smoke_child_webview(&window);
        }
    }
    Ok(())
}

/// The height of the title bar the page draws (`--titlebar-h` in `src/index.css`), and where the
/// first traffic light starts in it.
const TITLE_BAR_HEIGHT: f64 = 44.0;
const TRAFFIC_LIGHTS_LEFT: f64 = 16.0;

/// `AMARK_BACKGROUND=1` (debug builds only): a verification run that never takes the user's
/// keyboard or covers their work. The app cannot become active (no Dock icon, no ⌘-Tab), its
/// window is ordered behind every other window, and nothing in the app brings it forward.
/// Drive it with `AMARK_EVAL` / `AMARK_BROWSER_SCRIPT` (in-app events, no OS input) and take
/// pictures with `save_main_png` / `save_png`, or `screencapture -l <window id>`.
pub fn background() -> bool {
    cfg!(debug_assertions) && std::env::var_os("AMARK_BACKGROUND").is_some()
}

/// Bring the main window forward for the user (a file opened from Finder, a second launch).
/// Not in a background run.
pub fn bring_forward(w: &tauri::Window) {
    if background() {
        return;
    }
    let _ = w.unminimize();
    let _ = w.show();
    let _ = w.set_focus();
}

/// In a background run: show the window behind all others, without making it key.
#[cfg(target_os = "macos")]
fn show_behind(window: &tauri::Window) {
    use objc2_app_kit::NSWindow;
    let w = window.clone();
    let _ = window.run_on_main_thread(move || {
        let Ok(pointer) = w.ns_window() else { return };
        if pointer.is_null() {
            return;
        }
        // SAFETY: the `NSWindow` of a window that is alive, used on the main thread.
        unsafe {
            let ns: &NSWindow = &*(pointer as *const NSWindow);
            ns.orderBack(None);
        }
    });
}

#[cfg(not(target_os = "macos"))]
fn show_behind(window: &tauri::Window) {
    let _ = window.show();
}

/// Centres the traffic lights in the page's title bar. AppKit centres them in its own, lower one, and
/// Tauri's `traffic_light_position` does nothing for a window built with child webviews (wry applies
/// it only to a window's own webview). AppKit lays them out again when the window changes, so this is
/// repeated then.
#[cfg(target_os = "macos")]
pub fn place_traffic_lights(window: &tauri::Window) {
    use objc2_app_kit::{NSWindow, NSWindowButton};

    let w = window.clone();
    let _ = window.run_on_main_thread(move || {
        // In full screen macOS keeps them in a bar of its own that slides down.
        if w.is_fullscreen().unwrap_or(false) {
            return;
        }
        let Ok(pointer) = w.ns_window() else { return };
        if pointer.is_null() {
            return;
        }
        // SAFETY: the `NSWindow` of a window that is alive, used on the main thread.
        unsafe {
            let ns: &NSWindow = &*(pointer as *const NSWindow);
            let buttons = [NSWindowButton::CloseButton, NSWindowButton::MiniaturizeButton, NSWindowButton::ZoomButton].map(|kind| ns.standardWindowButton(kind));
            let [Some(close), Some(miniaturize), zoom] = buttons else { return };
            // Only the buttons move, measured from the top of their own bar: AppKit puts that bar back
            // to its height whenever it likes (a child webview added is enough), and a position given
            // this way is right whatever that height is.
            let Some(bar) = close.superview() else { return };
            let step = miniaturize.frame().origin.x - close.frame().origin.x;
            let height = bar.frame().size.height;
            for (i, button) in [Some(close), Some(miniaturize), zoom].into_iter().flatten().enumerate() {
                let size = button.frame().size.height;
                let mut origin = button.frame().origin;
                origin.x = TRAFFIC_LIGHTS_LEFT + i as f64 * step;
                origin.y = height - TITLE_BAR_HEIGHT / 2.0 - size / 2.0;
                button.setFrameOrigin(origin);
            }
        }
    });
}

#[cfg(not(target_os = "macos"))]
pub fn place_traffic_lights(_window: &tauri::Window) {}

/// May the app's own webview (any frame of it) load `u`? Only the app's page: `tauri://localhost`
/// (and the dev server in `tauri dev`), plus the empty documents a frame starts with.
pub fn main_may_load(u: &tauri::Url, dev_url: Option<&tauri::Url>) -> bool {
    match u.scheme() {
        "tauri" => u.host_str() == Some("localhost"),
        "about" => matches!(u.path(), "blank" | "srcdoc"),
        "http" | "https" => {
            (u.scheme() == "http" && u.host_str() == Some("tauri.localhost"))
                || dev_url.is_some_and(|d| d.scheme() == u.scheme() && d.host_str() == u.host_str() && d.port_or_known_default() == u.port_or_known_default())
        }
        _ => false,
    }
}

fn position_on_screen(app: &AppHandle, x: f64, y: f64) -> bool {
    let Ok(monitors) = app.available_monitors() else { return false };
    monitors.iter().any(|m| {
        let s = m.scale_factor();
        let p = m.position().to_logical::<f64>(s);
        let sz = m.size().to_logical::<f64>(s);
        x >= p.x - 50.0 && x < p.x + sz.width - 100.0 && y >= p.y - 10.0 && y < p.y + sz.height - 100.0
    })
}

fn save_geometry(window: &WebviewWindow) {
    let (Ok(pos), Ok(size), Ok(scale)) = (window.outer_position(), window.inner_size(), window.scale_factor()) else {
        return;
    };
    let maximized = window.is_maximized().unwrap_or(false);
    let fullscreen = window.is_fullscreen().unwrap_or(false);
    if fullscreen || maximized {
        // Keep the last normal frame; only record the flags.
        let db = window.state::<Db>();
        if let Ok((_, mut chrome)) = store::window_state_get(&db, MAIN_WINDOW) {
            chrome["maximized"] = json!(maximized);
            chrome["fullscreen"] = json!(fullscreen);
            let _ = store::window_chrome_set(&db, MAIN_WINDOW, &chrome);
        }
        return;
    }
    let (p, s): (LogicalPosition<f64>, LogicalSize<f64>) = (pos.to_logical(scale), size.to_logical(scale));
    let chrome = json!({"x": p.x, "y": p.y, "width": s.width, "height": s.height, "maximized": false, "fullscreen": false});
    let db = window.state::<Db>();
    let _ = store::window_chrome_set(&db, MAIN_WINDOW, &chrome);
}

/// Saves the frame 400 ms after the last move/resize, and immediately on close.
fn watch_geometry(window: &WebviewWindow) {
    let counter = Arc::new(AtomicU64::new(0));
    let w = window.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::Focused(_) | WindowEvent::ThemeChanged(_) => place_traffic_lights(&w.as_ref().window()),
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
            place_traffic_lights(&w.as_ref().window());
            let n = counter.fetch_add(1, Ordering::SeqCst) + 1;
            let (c, w) = (counter.clone(), w.clone());
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(400));
                if c.load(Ordering::SeqCst) == n {
                    save_geometry(&w);
                }
            });
        }
        WindowEvent::CloseRequested { .. } => save_geometry(&w),
        _ => {}
    });
}

/// Dev-only check (AMARK_SMOKE_CHILD=1): adds a child webview to the main window.
#[cfg(debug_assertions)]
fn smoke_child_webview(window: &WebviewWindow) {
    use tauri::webview::WebviewBuilder;
    let res = window.as_ref().window().add_child(
        WebviewBuilder::new("smoke-child", WebviewUrl::External("about:blank".parse().unwrap())),
        LogicalPosition::new(900.0, 200.0),
        LogicalSize::new(200.0, 200.0),
    );
    match res {
        Ok(wv) => eprintln!("[amark] smoke: child webview created, label={}", wv.label()),
        Err(e) => eprintln!("[amark] smoke: child webview FAILED: {e}"),
    }
}

/// The command registry the frontend uses too (`src/app/keymap.json`): the accelerators come from it.
const KEYMAP: &str = include_str!("../../src/app/keymap.json");

/// The menu accelerator of a command: the first of its keys, `Mod-Shift-o` -> `CmdOrCtrl+Shift+O`.
fn accelerator(id: &str) -> Option<String> {
    let all: Value = serde_json::from_str(KEYMAP).ok()?;
    let entry = all.as_array()?.iter().find(|c| c["id"] == id)?;
    to_accelerator(entry["keys"].get(0)?.as_str()?)
}

/// The tab command of the browser panel that Command + `key` stands for (`keymap.json`).
pub fn browser_command(key: &str) -> Option<&'static str> {
    let pressed = format!("CmdOrCtrl+{}", key.to_ascii_uppercase());
    ["browser_new_tab", "browser_close_tab"].into_iter().find(|id| accelerator(id).as_deref() == Some(pressed.as_str()))
}

fn to_accelerator(spec: &str) -> Option<String> {
    let mut parts: Vec<String> = Vec::new();
    let mut rest = spec;
    // `split_once` takes the first dash, so a key that is itself `-` (`Mod--`) stays the key.
    while let Some((head, tail)) = rest.split_once('-') {
        let modifier = match head {
            "Mod" => "CmdOrCtrl",
            "Ctrl" => "Ctrl",
            "Alt" => "Alt",
            "Shift" => "Shift",
            _ => break,
        };
        if tail.is_empty() {
            break;
        }
        parts.push(modifier.to_string());
        rest = tail;
    }
    if rest.is_empty() {
        return None;
    }
    parts.push(if rest.len() == 1 { rest.to_ascii_uppercase() } else { rest.to_string() });
    Some(parts.join("+"))
}

// ---- the native menu ----

/// A menu entry, declared as data so that its structure can be tested (menus themselves need a
/// running app). `item` and `check` carry the command id of `keymap.json`: `keymap.test.ts` reads
/// them from this file and checks that menu and registry agree.
#[derive(Clone, Copy, Debug)]
enum Entry {
    Item(&'static str, &'static str),
    /// An item with a check mark; the frontend keeps it in step (`set_menu_checked`).
    Check(&'static str, &'static str),
    /// A line that only says something (never enabled); the frontend writes its words (`set_menu_label`).
    Label(&'static str, &'static str),
    Native(Native),
    Separator,
    Sub(&'static str, &'static [Entry]),
    /// File > Open Recent, filled from the database.
    Recents,
}

/// The items macOS handles itself.
#[derive(Clone, Copy, Debug)]
enum Native {
    About,
    Services,
    Hide,
    HideOthers,
    ShowAll,
    Cut,
    Copy,
    Paste,
    SelectAll,
    Minimize,
    Zoom,
    Fullscreen,
}

const fn item(id: &'static str, label: &'static str) -> Entry {
    Entry::Item(id, label)
}

const fn check(id: &'static str, label: &'static str) -> Entry {
    Entry::Check(id, label)
}

struct MenuSpec {
    title: &'static str,
    /// Set for the menus macOS knows by id (Window, Help).
    id: Option<&'static str>,
    entries: &'static [Entry],
}

const MENUS: &[MenuSpec] = &[
    MenuSpec {
        title: "AMark",
        id: None,
        entries: &[
            Entry::Native(Native::About),
            Entry::Separator,
            item("settings", "Settings…"),
            Entry::Separator,
            Entry::Native(Native::Services),
            Entry::Separator,
            Entry::Native(Native::Hide),
            Entry::Native(Native::HideOthers),
            Entry::Native(Native::ShowAll),
            Entry::Separator,
            // Not the predefined item: macOS runs `terminate:` for that one, which ends the process on the
            // spot (no `ExitRequested`, so the frontend could not flush or warn about unsaved text).
            item("quit", "Quit AMark"),
        ],
    },
    MenuSpec {
        title: "File",
        id: None,
        entries: &[
            item("new_draft", "New Draft"),
            item("open_file", "Open File…"),
            item("open_folder", "Open Folder…"),
            Entry::Recents,
            item("chat_new", "New Agent Chat"),
            Entry::Separator,
            item("save", "Save"),
            item("close_tab", "Close Tab"),
            Entry::Separator,
            item("export", "Export…"),
        ],
    },
    MenuSpec {
        title: "Edit",
        id: None,
        entries: &[
            // Custom items so undo/redo always reach the active editor's own history.
            item("undo", "Undo"),
            item("redo", "Redo"),
            Entry::Separator,
            Entry::Native(Native::Cut),
            Entry::Native(Native::Copy),
            Entry::Native(Native::Paste),
            Entry::Native(Native::SelectAll),
            Entry::Separator,
            item("find", "Find…"),
            item("find_replace", "Find and Replace…"),
            item("find_next", "Find Next"),
            item("find_prev", "Find Previous"),
            item("search_folder", "Search in Folder…"),
            Entry::Separator,
            item("select_next_occurrence", "Select Next Occurrence"),
            item("select_all_occurrences", "Select All Occurrences"),
        ],
    },
    MenuSpec {
        title: "Format",
        id: None,
        entries: &[
            item("bold", "Bold"),
            item("italic", "Italic"),
            item("strikethrough", "Strikethrough"),
            item("inline_code", "Inline Code"),
            Entry::Separator,
            item("paragraph", "Paragraph"),
            Entry::Sub(
                "Heading",
                &[
                    item("heading_1", "Heading 1"),
                    item("heading_2", "Heading 2"),
                    item("heading_3", "Heading 3"),
                    item("heading_4", "Heading 4"),
                    item("heading_5", "Heading 5"),
                    item("heading_6", "Heading 6"),
                ],
            ),
            item("bullet_list", "Bulleted List"),
            item("ordered_list", "Numbered List"),
            item("quote", "Quote"),
            item("code_block", "Code Block"),
            Entry::Separator,
            item("insert_link", "Link…"),
            item("follow_link", "Follow Link"),
            item("insert_image", "Image…"),
            item("comment_new", "Comment"),
            item("cite", "Cite…"),
            Entry::Separator,
            item("selection_menu", "Selection Menu"),
            item("ask_agent", "Ask Agent About Selection"),
        ],
    },
    MenuSpec {
        title: "View",
        id: None,
        entries: &[
            item("toggle_view", "Switch Formatted / Source"),
            Entry::Separator,
            check("toggle_sidebar", "Sidebar"),
            check("toggle_margin", "Margin"),
            check("toggle_browser", "Browser"),
            check("toggle_chat", "Agent Chat"),
            check("toggle_sources", "Sources"),
            Entry::Separator,
            item("show_files", "Files"),
            item("show_outline", "Outline"),
            item("show_versions", "Versions"),
            Entry::Separator,
            item("focus_address", "Focus Browser Address Bar"),
            item("focus_page", "Focus Web Page"),
            item("next_panel", "Focus Next Region"),
            item("prev_panel", "Focus Previous Region"),
            Entry::Separator,
            check("toggle_focus", "Focus Mode"),
            check("toggle_typewriter", "Typewriter Mode"),
            Entry::Separator,
            item("zoom_in", "Zoom In"),
            item("zoom_out", "Zoom Out"),
            item("zoom_reset", "Actual Size"),
            Entry::Separator,
            Entry::Native(Native::Fullscreen),
        ],
    },
    MenuSpec {
        title: "Review",
        id: None,
        entries: &[
            item("change_next", "Next Change"),
            item("change_prev", "Previous Change"),
            item("change_accept", "Accept Change"),
            item("change_reject", "Reject Change"),
            Entry::Separator,
            item("file_next", "Next Undecided File"),
            item("file_prev", "Previous Undecided File"),
            Entry::Separator,
            item("comment_next", "Next Comment"),
            item("comment_prev", "Previous Comment"),
            Entry::Separator,
            item("review_undo", "Undo Last Review Action"),
            item("review_options", "Review Options…"),
            Entry::Sub(
                "Agent Mode",
                &[
                    // Which document the items below act on: the active one, named by the frontend.
                    Entry::Label(AGENT_MODE_DOC, "No document"),
                    Entry::Separator,
                    item("agent_mode_direct", "Direct"),
                    item("agent_mode_audit", "Audit"),
                    item("agent_mode_propose", "Propose"),
                    item("agent_mode_comment", "Comment"),
                ],
            ),
            Entry::Separator,
            item("git_next_file", "Next Changed File (Git)"),
            item("git_prev_file", "Previous Changed File (Git)"),
            Entry::Separator,
            item("review_list", "Show Change Cards"),
            item("comment_cards", "Show or Hide Comment Cards"),
            item("comment_markers", "Show or Hide Comment Markers"),
        ],
    },
    MenuSpec {
        title: "Window",
        id: Some(WINDOW_SUBMENU_ID),
        entries: &[
            Entry::Native(Native::Minimize),
            Entry::Native(Native::Zoom),
            Entry::Separator,
            item("tab_move_left", "Move Tab Left"),
            item("tab_move_right", "Move Tab Right"),
        ],
    },
    MenuSpec {
        title: "Help",
        id: Some(HELP_SUBMENU_ID),
        entries: &[item("shortcuts", "Keyboard Shortcuts"), Entry::Separator, item("copy_diagnostics", "Copy Diagnostics")],
    },
];

const RECENT_MENU_ID: &str = "open_recent";
/// A recent item's id is this and its path (`OPEN_RECENT` in `src/app/commands.ts`).
const RECENT_PREFIX: &str = "open_recent:";
const CLEAR_RECENTS: Entry = item("clear_recents", "Clear Menu");
const RECENT_FOLDERS: usize = 8;
const RECENT_FILES: usize = 10;

/// One line of File > Open Recent above "Clear Menu".
#[derive(Debug, PartialEq)]
enum RecentLine {
    Open { id: String, label: String },
    Separator,
    Empty,
}

/// "name — folder it is in", the home folder as `~`, long folders cut at the front.
fn recent_label(path: &str, home: Option<&str>) -> String {
    let p = std::path::Path::new(path);
    let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| path.to_owned());
    let mut dir = p.parent().map(|d| d.display().to_string()).unwrap_or_default();
    if let Some(rest) = home.filter(|h| !h.is_empty()).and_then(|h| dir.strip_prefix(h)) {
        if rest.is_empty() || rest.starts_with('/') {
            dir = format!("~{rest}");
        }
    }
    let chars = dir.chars().count();
    if chars > 40 {
        dir = format!("…{}", dir.chars().skip(chars - 39).collect::<String>());
    }
    let label = if dir.is_empty() { name } else { format!("{name} — {dir}") };
    // `&` marks a mnemonic in menu texts; two make one.
    label.replace('&', "&&")
}

fn recent_lines(folders: &[String], files: &[String], home: Option<&str>) -> Vec<RecentLine> {
    let line = |p: &String| RecentLine::Open { id: format!("{RECENT_PREFIX}{p}"), label: recent_label(p, home) };
    let mut out: Vec<RecentLine> = folders.iter().take(RECENT_FOLDERS).map(line).collect();
    if !out.is_empty() && !files.is_empty() {
        out.push(RecentLine::Separator);
    }
    out.extend(files.iter().take(RECENT_FILES).map(line));
    if out.is_empty() {
        out.push(RecentLine::Empty);
    }
    out
}

fn fill_recents(app: &AppHandle, menu: &Submenu<Wry>) -> tauri::Result<()> {
    let db = app.state::<Db>();
    let paths = |kind: &str, limit: usize| store::recents_list(&db, kind, limit).map(|l| l.into_iter().map(|r| r.path).collect::<Vec<_>>()).unwrap_or_default();
    let home = app.path().home_dir().ok().map(|h| h.display().to_string());
    let lines = recent_lines(&paths("folder", RECENT_FOLDERS), &paths("file", RECENT_FILES), home.as_deref());
    let empty = lines == [RecentLine::Empty];
    for line in lines {
        match line {
            RecentLine::Open { id, label } => menu.append(&MenuItem::with_id(app, id, label, true, None::<&str>)?)?,
            RecentLine::Separator => menu.append(&PredefinedMenuItem::separator(app)?)?,
            RecentLine::Empty => menu.append(&MenuItem::new(app, "No Recent Items", false, None::<&str>)?)?,
        }
    }
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    if let Entry::Item(id, label) = CLEAR_RECENTS {
        menu.append(&MenuItem::with_id(app, id, label, !empty, None::<&str>)?)?;
    }
    Ok(())
}

fn submenu_with_id(items: Vec<MenuItemKind<Wry>>, id: &str) -> Option<Submenu<Wry>> {
    for it in items {
        if let MenuItemKind::Submenu(s) = it {
            if s.id().0 == id {
                return Some(s);
            }
            if let Some(found) = s.items().ok().and_then(|i| submenu_with_id(i, id)) {
                return Some(found);
            }
        }
    }
    None
}

/// Rebuilds File > Open Recent after the list of recent files and folders changed.
pub fn refresh_recents(app: &AppHandle) {
    let Some(menu) = app.menu().and_then(|m| m.items().ok()).and_then(|i| submenu_with_id(i, RECENT_MENU_ID)) else { return };
    let rebuild = || -> tauri::Result<()> {
        while !menu.items()?.is_empty() {
            menu.remove_at(0)?;
        }
        fill_recents(app, &menu)
    };
    if let Err(e) = rebuild() {
        eprintln!("[amark] could not update Open Recent: {e}");
    }
}

fn append(app: &AppHandle, menu: &Submenu<Wry>, entry: Entry, prefs: &Value) -> tauri::Result<()> {
    match entry {
        Entry::Item(id, label) => menu.append(&MenuItem::with_id(app, id, label, true, accelerator(id))?),
        Entry::Check(id, label) => {
            // The modes are preferences; the frontend sets the panels' marks when it starts.
            let on = match id {
                "toggle_focus" => prefs.get("focus_mode"),
                "toggle_typewriter" => prefs.get("typewriter_mode"),
                _ => None,
            };
            menu.append(&CheckMenuItem::with_id(app, id, label, true, on.and_then(Value::as_bool).unwrap_or(false), accelerator(id))?)
        }
        Entry::Label(id, label) => menu.append(&MenuItem::with_id(app, id, label, false, None::<&str>)?),
        Entry::Separator => menu.append(&PredefinedMenuItem::separator(app)?),
        Entry::Sub(title, entries) => {
            let sub = Submenu::new(app, title, true)?;
            for e in entries {
                append(app, &sub, *e, prefs)?;
            }
            menu.append(&sub)
        }
        Entry::Recents => {
            let sub = Submenu::with_id(app, RECENT_MENU_ID, "Open Recent", true)?;
            fill_recents(app, &sub)?;
            menu.append(&sub)
        }
        Entry::Native(native) => {
            let it = match native {
                Native::About => PredefinedMenuItem::about(
                    app,
                    Some("About AMark"),
                    Some(AboutMetadata { name: Some("AMark".into()), version: Some(env!("CARGO_PKG_VERSION").into()), ..Default::default() }),
                )?,
                Native::Services => PredefinedMenuItem::services(app, None)?,
                Native::Hide => PredefinedMenuItem::hide(app, None)?,
                Native::HideOthers => PredefinedMenuItem::hide_others(app, None)?,
                Native::ShowAll => PredefinedMenuItem::show_all(app, None)?,
                Native::Cut => PredefinedMenuItem::cut(app, None)?,
                Native::Copy => PredefinedMenuItem::copy(app, None)?,
                Native::Paste => PredefinedMenuItem::paste(app, None)?,
                Native::SelectAll => PredefinedMenuItem::select_all(app, None)?,
                Native::Minimize => PredefinedMenuItem::minimize(app, None)?,
                Native::Zoom => PredefinedMenuItem::maximize(app, None)?,
                Native::Fullscreen => PredefinedMenuItem::fullscreen(app, None)?,
            };
            menu.append(&it)
        }
    }
}

pub fn build_menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let prefs = store::prefs_get(&app.state::<Db>()).unwrap_or(Value::Null);
    let menu = Menu::new(app)?;
    for spec in MENUS {
        let sub = match spec.id {
            Some(id) => Submenu::with_id(app, id, spec.title, true)?,
            None => Submenu::new(app, spec.title, true)?,
        };
        for e in spec.entries {
            append(app, &sub, *e, &prefs)?;
        }
        menu.append(&sub)?;
    }
    Ok(menu)
}

/// Sets the check mark of a View menu item (the frontend owns the state; this keeps the menu in step).
#[tauri::command]
pub fn set_menu_checked(app: AppHandle, id: String, checked: bool) -> Result<(), String> {
    fn find(items: Vec<MenuItemKind<Wry>>, id: &str) -> Option<CheckMenuItem<Wry>> {
        for it in items {
            match it {
                MenuItemKind::Check(c) if c.id().0 == id => return Some(c),
                MenuItemKind::Submenu(s) => {
                    if let Some(c) = s.items().ok().and_then(|i| find(i, id)) {
                        return Some(c);
                    }
                }
                _ => {}
            }
        }
        None
    }
    let menu = app.menu().ok_or("no menu")?;
    let item = find(menu.items().map_err(|e| e.to_string())?, &id).ok_or_else(|| format!("no check item {id}"))?;
    item.set_checked(checked).map_err(|e| e.to_string())
}

/// The line in Review > Agent Mode that names the document the modes are set for.
const AGENT_MODE_DOC: &str = "agent_mode_doc";
/// The menu lines whose words the frontend writes. Never an item that does something.
const LABELS: &[&str] = &[AGENT_MODE_DOC];
const MAX_LABEL: usize = 80;

/// Menu words from a file name: one line, no control characters, not longer than a menu is wide.
fn menu_label(text: &str) -> String {
    let clean: String = text.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    let clean = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    if clean.chars().count() > MAX_LABEL {
        format!("{}…", clean.chars().take(MAX_LABEL - 1).collect::<String>())
    } else {
        clean
    }
}

/// Writes the words of one of the menu's label lines (the frontend knows which document is active).
#[tauri::command]
pub fn set_menu_label(app: AppHandle, id: String, text: String) -> Result<(), String> {
    fn find(items: Vec<MenuItemKind<Wry>>, id: &str) -> Option<MenuItem<Wry>> {
        for it in items {
            match it {
                MenuItemKind::MenuItem(m) if m.id().0 == id => return Some(m),
                MenuItemKind::Submenu(s) => {
                    if let Some(m) = s.items().ok().and_then(|i| find(i, id)) {
                        return Some(m);
                    }
                }
                _ => {}
            }
        }
        None
    }
    if !LABELS.contains(&id.as_str()) {
        return Err(format!("{id} is not a label"));
    }
    let menu = app.menu().ok_or("no menu")?;
    let item = find(menu.items().map_err(|e| e.to_string())?, &id).ok_or_else(|| format!("no label {id}"))?;
    item.set_text(menu_label(&text)).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Review L5: the Agent Mode menu names its document; only label lines can be rewritten.
    #[test]
    fn the_agent_mode_menu_names_its_document_on_a_line_that_does_nothing() {
        let review = menu("Review");
        let at = review.iter().position(|e| matches!(e, Entry::Label(id, _) if *id == AGENT_MODE_DOC)).expect("the label");
        assert!(matches!(review[at + 2], Entry::Item("agent_mode_direct", _)), "the label stands above the modes");
        // No command has a label's id, so a label can never be made to look like one that acts.
        for id in LABELS {
            assert!(!MENUS.iter().flat_map(|m| ids(&menu(m.title))).any(|i| i == *id));
        }
        assert_eq!(menu_label("  notes\n\tfor\u{0} review.md "), "notes for review.md");
        assert_eq!(menu_label(&"x".repeat(200)).chars().count(), MAX_LABEL);
    }

    #[test]
    fn the_apps_webview_loads_only_the_app() {
        let u = |s: &str| tauri::Url::parse(s).unwrap();
        let dev = u("http://localhost:1420/");
        for ok in ["tauri://localhost/", "tauri://localhost/index.html", "about:blank", "about:srcdoc"] {
            assert!(main_may_load(&u(ok), None), "{ok}");
        }
        assert!(main_may_load(&u("http://localhost:1420/src/main.tsx"), Some(&dev)));
        for bad in [
            "https://example.com/",
            "http://localhost:1420/",       // the dev server, in a release build
            "http://127.0.0.1:1420/",
            "tauri://evil.test/",
            "file:///etc/passwd",
            "data:text/html,<script>1</script>",
            "javascript:alert(1)",
            "blob:tauri://localhost/x",
            "amark-img://localhost/%2Fetc%2Fhosts",
            "about:config",
        ] {
            assert!(!main_may_load(&u(bad), None), "{bad}");
        }
        assert!(!main_may_load(&u("http://localhost:1421/"), Some(&dev)), "another port is not the dev server");
        assert!(!main_may_load(&u("https://localhost:1420/"), Some(&dev)));
    }

    #[test]
    fn accelerators_come_from_the_command_registry() {
        assert_eq!(accelerator("quit").as_deref(), Some("CmdOrCtrl+Q"));
        assert_eq!(accelerator("open_file").as_deref(), Some("CmdOrCtrl+Shift+O"));
        assert_eq!(accelerator("zoom_out").as_deref(), Some("CmdOrCtrl+-"));
        assert_eq!(accelerator("zoom_in").as_deref(), Some("CmdOrCtrl+="));
        assert_eq!(accelerator("shortcuts").as_deref(), Some("CmdOrCtrl+/"));
        assert_eq!(accelerator("tab_move_left").as_deref(), Some("CmdOrCtrl+Shift+PageUp"));
        assert_eq!(accelerator("toggle_focus").as_deref(), Some("F8"));
        assert_eq!(accelerator("export"), None);
        assert_eq!(accelerator("no_such_command"), None);
    }

    #[test]
    fn the_browsers_tab_keys_come_from_the_command_registry() {
        assert_eq!(browser_command("t"), Some("browser_new_tab"));
        assert_eq!(browser_command("w"), Some("browser_close_tab"));
        assert_eq!(browser_command("l"), None, "the page keeps its other shortcuts");
        assert_eq!(browser_command(""), None);
    }

    #[test]
    fn every_menu_command_of_the_registry_has_a_parsable_accelerator() {
        let all: Value = serde_json::from_str(KEYMAP).expect("keymap.json is valid JSON");
        for c in all.as_array().expect("a list") {
            if c["menu"] != Value::Bool(true) {
                continue;
            }
            let Some(key) = c["keys"].get(0).and_then(Value::as_str) else { continue };
            let accel = to_accelerator(key).expect("an accelerator");
            assert!(!accel.contains("Mod"), "{accel}");
        }
    }

    /// Every entry of a menu, submenus included.
    fn flat(entries: &'static [Entry], out: &mut Vec<Entry>) {
        for e in entries {
            out.push(*e);
            if let Entry::Sub(_, inner) = e {
                flat(inner, out);
            }
        }
    }

    fn menu(title: &str) -> Vec<Entry> {
        let spec = MENUS.iter().find(|m| m.title == title).unwrap_or_else(|| panic!("no menu {title}"));
        let mut out = Vec::new();
        flat(spec.entries, &mut out);
        out
    }

    fn ids(entries: &[Entry]) -> Vec<&'static str> {
        entries
            .iter()
            .filter_map(|e| match e {
                Entry::Item(id, _) | Entry::Check(id, _) => Some(*id),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn the_menus_and_the_registry_name_the_same_commands() {
        assert_eq!(MENUS.iter().map(|m| m.title).collect::<Vec<_>>(), ["AMark", "File", "Edit", "Format", "View", "Review", "Window", "Help"]);
        let mut in_menu: Vec<&str> = MENUS.iter().flat_map(|m| ids(&menu(m.title))).collect();
        in_menu.extend(ids(&[CLEAR_RECENTS]));
        in_menu.sort_unstable();
        let all: Value = serde_json::from_str(KEYMAP).expect("keymap.json is valid JSON");
        let mut registered: Vec<&str> = all.as_array().expect("a list").iter().filter(|c| c["menu"] == Value::Bool(true)).filter_map(|c| c["id"].as_str()).collect();
        registered.sort_unstable();
        assert_eq!(in_menu, registered, "each command once, and none missing");
        let mut accelerators: Vec<String> = in_menu.iter().filter_map(|id| accelerator(id)).collect();
        accelerators.sort();
        let n = accelerators.len();
        accelerators.dedup();
        assert_eq!(accelerators.len(), n, "no accelerator twice");
    }

    #[test]
    fn the_format_menu_holds_the_writing_commands() {
        let f = ids(&menu("Format"));
        for id in [
            "bold", "italic", "strikethrough", "inline_code", "paragraph", "heading_1", "heading_6", "bullet_list", "ordered_list", "quote", "code_block",
            "insert_link", "insert_image", "comment_new",
        ] {
            assert!(f.contains(&id), "{id}");
        }
        assert_eq!(accelerator("insert_link").as_deref(), Some("CmdOrCtrl+K"));
        assert_eq!(accelerator("insert_image").as_deref(), Some("CmdOrCtrl+Shift+I"));
        assert_eq!(accelerator("comment_new").as_deref(), Some("CmdOrCtrl+Alt+M"));
        assert_eq!(accelerator("prev_panel").as_deref(), Some("Shift+F6"));
    }

    #[test]
    fn shortcut_only_commands_have_menu_items() {
        // M9 accessibility: every command that had only a key is in a menu too.
        let review = ids(&menu("Review"));
        for id in ["change_next", "change_prev", "change_accept", "change_reject", "file_next", "file_prev", "comment_next", "comment_prev", "comment_cards", "comment_markers"] {
            assert!(review.contains(&id), "{id}");
        }
        let format = ids(&menu("Format"));
        for id in ["follow_link", "cite", "ask_agent", "selection_menu"] {
            assert!(format.contains(&id), "{id}");
        }
        assert!(ids(&menu("View")).contains(&"focus_page"));
        assert!(ids(&menu("Edit")).contains(&"select_next_occurrence"));
        assert_eq!(accelerator("follow_link").as_deref(), Some("Alt+Enter"));
        assert_eq!(accelerator("change_next").as_deref(), Some("CmdOrCtrl+Alt+ArrowRight"));
        assert_eq!(accelerator("file_next").as_deref(), Some("CmdOrCtrl+Alt+]"));
        assert_eq!(accelerator("comment_next").as_deref(), Some("Ctrl+CmdOrCtrl+ArrowRight"));
    }

    #[test]
    fn panels_and_modes_are_check_items_and_shortcuts_are_under_help() {
        let checks: Vec<&str> = menu("View").iter().filter_map(|e| if let Entry::Check(id, _) = e { Some(*id) } else { None }).collect();
        assert_eq!(checks, ["toggle_sidebar", "toggle_margin", "toggle_browser", "toggle_chat", "toggle_sources", "toggle_focus", "toggle_typewriter"]);
        assert_eq!(ids(&menu("Help")), ["shortcuts", "copy_diagnostics"]);
        assert!(!ids(&menu("View")).contains(&"shortcuts"));
        assert!(menu("File").iter().any(|e| matches!(e, Entry::Recents)), "File > Open Recent");
        assert_eq!(MENUS.iter().find(|m| m.title == "Help").and_then(|m| m.id), Some(HELP_SUBMENU_ID));
    }

    #[test]
    fn open_recent_lists_folders_then_files() {
        assert_eq!(recent_lines(&[], &[], None), [RecentLine::Empty]);
        let folders = vec!["/Users/me/notes & more".to_string()];
        let files = vec!["/Users/me/notes/a.md".to_string(), "/Users/mel/b.md".to_string()];
        let lines = recent_lines(&folders, &files, Some("/Users/me"));
        assert_eq!(
            lines,
            [
                RecentLine::Open { id: "open_recent:/Users/me/notes & more".into(), label: "notes && more — ~".into() },
                RecentLine::Separator,
                RecentLine::Open { id: "open_recent:/Users/me/notes/a.md".into(), label: "a.md — ~/notes".into() },
                RecentLine::Open { id: "open_recent:/Users/mel/b.md".into(), label: "b.md — /Users/mel".into() },
            ]
        );
        let many: Vec<String> = (0..30).map(|i| format!("/w/{i}.md")).collect();
        assert_eq!(recent_lines(&many, &many, None).len(), RECENT_FOLDERS + 1 + RECENT_FILES);
        let long = recent_label(&format!("/{}/x.md", "d".repeat(200)), None);
        assert!(long.starts_with("x.md — …") && long.chars().count() < 52, "{long}");
    }
}
