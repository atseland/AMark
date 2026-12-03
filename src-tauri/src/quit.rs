//! Quit requests and who decides them. The frontend owns the decision (it flushes every document and
//! shows the "could not save" dialog); this module gets every way of quitting there.
//!
//! - The menu item (Cmd-Q) runs in the frontend directly.
//! - Closing the last window raises `RunEvent::ExitRequested` (see `lib.rs`).
//! - Dock "Quit", logout / restart / shutdown and a `quit` Apple event end in
//!   `-[NSApplication terminate:]`, which never reaches Tauri: tao's application delegate does not
//!   implement `applicationShouldTerminate:`, so the process would just end. [`install`] adds that
//!   method. It answers "later" (`NSTerminateLater`, the AppKit convention for asking about unsaved
//!   work), asks the frontend, and [`answer`] replies when the frontend quits (yes) or the person
//!   chooses "Keep editing" (no, which also cancels a logout). While nobody answers the dialog the
//!   reply stays open: macOS then gives up on the logout by itself and AMark keeps running with the
//!   dialog. Only a frontend that does not even acknowledge the request is overruled.

use crate::{commands, Quitting, MAIN_WINDOW};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

/// How long a frontend has to acknowledge a quit request before it is considered dead.
pub const ACK_TIMEOUT: Duration = Duration::from_secs(3);

/// Whether the main webview exists. Not `webview_windows()`: once the browser panel has added a child
/// webview, Tauri no longer counts the main window as a "webview window".
pub fn has_main(app: &AppHandle) -> bool {
    app.get_webview(MAIN_WINDOW).is_some()
}

/// Asks the frontend to flush and then quit (or keep running). The caller handles the watchdog.
pub fn ask_frontend(app: &AppHandle) {
    commands::QUIT_ACK.store(false, Ordering::SeqCst);
    let _ = app.emit("amark://quit-requested", ());
}

/// What to do with a termination request.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum Plan {
    /// Nothing to protect: let the process end.
    Terminate,
    /// Hold the termination and ask the frontend.
    Ask,
    /// A termination is already held; refuse the second request (the first one is still open).
    Refuse,
}

pub fn plan(quitting: bool, has_main: bool, held: bool) -> Plan {
    if quitting || !has_main {
        Plan::Terminate
    } else if held {
        Plan::Refuse
    } else {
        Plan::Ask
    }
}

/// The one termination AppKit may be waiting on. Each request has its own number, so a watchdog that
/// was started for an answered request can never answer a later one.
#[derive(Default)]
pub struct Held {
    current: AtomicU64,
    last: AtomicU64,
}

impl Held {
    pub const fn new() -> Self {
        Self { current: AtomicU64::new(0), last: AtomicU64::new(0) }
    }

    pub fn is_held(&self) -> bool {
        self.current.load(Ordering::SeqCst) != 0
    }

    pub fn hold(&self) -> u64 {
        let n = self.last.fetch_add(1, Ordering::SeqCst) + 1;
        self.current.store(n, Ordering::SeqCst);
        n
    }

    /// Claims whatever is held; true when there was something to answer.
    pub fn take(&self) -> bool {
        self.current.swap(0, Ordering::SeqCst) != 0
    }

    /// Claims request `n` only (the watchdog).
    pub fn take_if(&self, n: u64) -> bool {
        self.current.compare_exchange(n, 0, Ordering::SeqCst, Ordering::SeqCst).is_ok()
    }
}

static HELD: Held = Held::new();

/// Answers a held `applicationShouldTerminate:`. False when none is held (a quit that came another way).
/// Must run on the main thread (the quit commands do).
pub fn answer(app: &AppHandle, proceed: bool) -> bool {
    if !HELD.take() {
        return false;
    }
    reply(app, proceed);
    true
}

fn reply(app: &AppHandle, proceed: bool) {
    if proceed {
        app.state::<Quitting>().0.store(true, Ordering::SeqCst);
    }
    #[cfg(target_os = "macos")]
    macos::reply(proceed);
}

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use objc2::ffi::class_addMethod;
    use objc2::runtime::{AnyClass, AnyObject, Bool, Imp, Sel};
    use objc2::{class, msg_send, sel};
    use std::sync::OnceLock;

    static APP: OnceLock<AppHandle> = OnceLock::new();

    // NSApplicationTerminateReply
    const TERMINATE_CANCEL: usize = 0;
    const TERMINATE_NOW: usize = 1;
    const TERMINATE_LATER: usize = 2;

    fn on_should_terminate() -> usize {
        let Some(app) = APP.get() else { return TERMINATE_NOW };
        match plan(app.state::<Quitting>().0.load(Ordering::SeqCst), has_main(app), HELD.is_held()) {
            Plan::Terminate => TERMINATE_NOW,
            Plan::Refuse => TERMINATE_CANCEL,
            Plan::Ask => {
                let request = HELD.hold();
                ask_frontend(app);
                let app = app.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(ACK_TIMEOUT);
                    // Same rule as for the other quit paths: only a frontend that never answered is overruled.
                    if !commands::QUIT_ACK.load(Ordering::SeqCst) && HELD.take_if(request) {
                        let h = app.clone();
                        let _ = app.run_on_main_thread(move || super::reply(&h, true));
                    }
                });
                TERMINATE_LATER
            }
        }
    }

    unsafe extern "C-unwind" fn should_terminate(_this: *mut AnyObject, _cmd: Sel, _sender: *mut AnyObject) -> usize {
        on_should_terminate()
    }

    pub fn reply(proceed: bool) {
        // SAFETY: called on the main thread; `sharedApplication` returns the running NSApplication.
        unsafe {
            let ns_app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
            let _: () = msg_send![ns_app, replyToApplicationShouldTerminate: Bool::new(proceed)];
        }
    }

    /// Adds `applicationShouldTerminate:` to the delegate's class (tao's). Main thread, after launch.
    pub fn install(app: &AppHandle) {
        let _ = APP.set(app.clone());
        // SAFETY: main thread. The method's signature matches the type string: NSUInteger (Q) returned,
        // receiver (@), selector (:), the sending NSApplication (@).
        unsafe {
            let ns_app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
            let delegate: *mut AnyObject = msg_send![ns_app, delegate];
            let Some(delegate) = delegate.as_ref() else {
                eprintln!("[amark] no application delegate: Dock quit and logout will not ask about unsaved text");
                return;
            };
            let cls: &AnyClass = delegate.class();
            let imp: Imp = std::mem::transmute::<unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject) -> usize, Imp>(should_terminate);
            let added = class_addMethod(cls as *const AnyClass as *mut AnyClass, sel!(applicationShouldTerminate:), imp, c"Q@:@".as_ptr());
            if !added.as_bool() {
                eprintln!("[amark] the application delegate already handles termination: Dock quit and logout will not ask about unsaved text");
            }
        }
    }
}

/// Hooks the system's termination requests (macOS). Call on the main thread once the app is running.
pub fn install(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    macos::install(app);
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_running_app_with_a_window_holds_a_termination() {
        assert_eq!(plan(false, true, false), Plan::Ask);
        assert_eq!(plan(false, true, true), Plan::Refuse);
        // The frontend already decided (quit_app), or there is no window left to ask.
        assert_eq!(plan(true, true, false), Plan::Terminate);
        assert_eq!(plan(false, false, false), Plan::Terminate);
    }

    #[test]
    fn a_held_termination_is_answered_once() {
        let held = Held::new();
        assert!(!held.take(), "nothing held");
        held.hold();
        assert!(held.is_held());
        assert!(held.take());
        assert!(!held.take());
        assert!(!held.is_held());
    }

    #[test]
    fn a_watchdog_of_an_answered_request_cannot_answer_the_next_one() {
        let held = Held::new();
        let first = held.hold();
        assert!(held.take()); // "Keep editing"
        let second = held.hold();
        assert!(!held.take_if(first));
        assert!(held.is_held());
        assert!(held.take_if(second));
        assert!(!held.is_held());
    }
}
