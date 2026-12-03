//! Real input for the browser views (macOS), and the guard that keeps the user's keyboard focus.
//!
//! Events are handed straight to the `WKWebView` (`mouseDown:`, `keyDown:`, `insertText:`), so the
//! page sees `isTrusted == true`. Nothing here activates the app or changes the key window.
//!
//! Keyboard focus: WebKit only inserts text into the view that is the window's first responder, and
//! script focus from the agent's calls moves the first responder too. Every agent action therefore
//! runs under a *focus hold*: the responder the user had is restored afterwards, and at once if the
//! user presses a key in the meantime (the event monitor sees it before it is dispatched).
//!
//! WebKit sends key events the page did not consume back through `-[NSApplication sendEvent:]`, so
//! that menu shortcuts work. For our events that would type into whatever has focus by then (the
//! editor), so the monitor swallows them.
//!
//! All functions run on the main thread; state is thread local.

use super::input::NativeKey;
use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::{msg_send, MainThreadMarker};
use objc2_app_kit::{NSEvent, NSEventMask, NSEventModifierFlags, NSEventType, NSResponder, NSView, NSWindow};
use objc2_foundation::{NSPoint, NSProcessInfo, NSRange, NSRect, NSString};
use objc2_web_kit::WKWebView;
use std::cell::{Cell, RefCell};
use std::collections::{HashMap, VecDeque};
use std::ptr::NonNull;
use std::time::{Duration, Instant};

/// A user who pressed a key this recently is typing: the agent then does not borrow the keyboard.
const TYPING_QUIET: Duration = Duration::from_millis(1500);
/// A keystroke this fresh may still be on its way into the editor: no agent action starts yet.
const KEY_IN_FLIGHT: Duration = Duration::from_millis(600);
/// How many of our own events are remembered for recognising resends.
const SENT_MEMORY: usize = 2048;

struct Hold {
    count: u32,
    window: Retained<NSWindow>,
    previous: Retained<NSResponder>,
    /// The user clicked somewhere while we held focus: leave the focus where they put it.
    cancelled: bool,
    /// The user typed or clicked meanwhile: their caret is where they want it.
    disturbed: bool,
}

thread_local! {
    static VIEWS: RefCell<HashMap<u32, Retained<WKWebView>>> = RefCell::new(HashMap::new());
    static HOLD: RefCell<Option<Hold>> = const { RefCell::new(None) };
    static SENT: RefCell<VecDeque<Retained<NSEvent>>> = const { RefCell::new(VecDeque::new()) };
    static LAST_USER_KEY: Cell<Option<Instant>> = const { Cell::new(None) };
    static MONITOR: Cell<bool> = const { Cell::new(false) };
}

pub fn register_view(tab: u32, view: Retained<WKWebView>) {
    VIEWS.with(|v| v.borrow_mut().insert(tab, view));
}

pub fn unregister_view(tab: u32) {
    let gone = VIEWS.with(|v| v.borrow_mut().remove(&tab));
    drop(gone);
}

fn views() -> Vec<(u32, Retained<WKWebView>)> {
    VIEWS.with(|v| v.borrow().iter().map(|(k, w)| (*k, w.clone())).collect())
}

/// The tab whose view contains `responder`.
fn tab_of(responder: Option<&NSResponder>) -> Option<u32> {
    let view = responder?.downcast_ref::<NSView>()?;
    views().into_iter().find(|(_, w)| view.isDescendantOf(w)).map(|(t, _)| t)
}

/// The tab whose view holds the keyboard focus of `window`.
pub fn focused_tab(window: &NSWindow) -> Option<u32> {
    tab_of(window.firstResponder().as_deref())
}

/// Starts a focus hold for one agent action. Returns whether [`release_focus`] is owed: false when
/// the user's focus already is in a browser view, where there is nothing to give back.
pub fn hold_focus(view: &WKWebView) -> bool {
    if HOLD.with(|h| h.borrow_mut().as_mut().map(|h| h.count += 1).is_some()) {
        return true;
    }
    let Some(window) = view.window() else { return false };
    let Some(previous) = window.firstResponder() else { return false };
    if tab_of(Some(&previous)).is_some() {
        return false;
    }
    HOLD.with(|h| *h.borrow_mut() = Some(Hold { count: 1, window, previous, cancelled: false, disturbed: false }));
    true
}

/// Gives the keyboard focus back to what had it before the action.
fn restore(window: &NSWindow, previous: &NSResponder) {
    if focused_tab(window).is_some() {
        window.makeFirstResponder(Some(previous));
    }
}

/// Is a hold active?
pub fn holding() -> bool {
    HOLD.with(|h| h.borrow().is_some())
}

/// Ends one hold. True when this was the last one and the focus went back without the user having
/// done anything meanwhile.
pub fn release_focus() -> bool {
    let done = HOLD.with(|h| {
        let mut h = h.borrow_mut();
        let left = h.as_mut().map(|x| {
            x.count -= 1;
            x.count
        });
        if left == Some(0) {
            h.take()
        } else {
            None
        }
    });
    let Some(h) = done else { return false };
    if !h.cancelled {
        restore(&h.window, &h.previous);
    }
    !h.disturbed
}

/// Did the user press a key outside the browser views within `window_of_time`?
fn typed_elsewhere_within(view: &WKWebView, window_of_time: Duration) -> bool {
    let Some(window) = view.window() else { return false };
    let recent = LAST_USER_KEY.with(Cell::get).is_some_and(|t| t.elapsed() < window_of_time);
    let elsewhere = match HOLD.with(|h| h.borrow().as_ref().map(|h| tab_of(Some(&h.previous)))) {
        Some(t) => t.is_none(),
        None => focused_tab(&window).is_none(),
    };
    recent && elsewhere
}

/// The user is typing in AMark outside the browser view right now.
pub fn user_is_typing(view: &WKWebView) -> bool {
    typed_elsewhere_within(view, TYPING_QUIET)
}

/// A keystroke may still be on its way: moving the focus now could put the editor's caret astray.
pub fn key_in_flight(view: &WKWebView) -> bool {
    typed_elsewhere_within(view, KEY_IN_FLIGHT)
}

/// Makes `view` the first responder, which WebKit needs for text input. Only call under a hold or
/// when the focus is in a browser view already.
pub fn take_focus(view: &WKWebView) -> bool {
    let Some(window) = view.window() else { return false };
    window.makeFirstResponder(Some(view))
}

/// An input method (not a plain keyboard layout) would compose our keystrokes.
pub fn input_method_active(view: &WKWebView) -> bool {
    // SAFETY: `inputContext` returns an NSTextInputContext or nil; the source id is a string or nil.
    unsafe {
        let context: Option<Retained<AnyObject>> = msg_send![view, inputContext];
        let Some(context) = context else { return false };
        let source: Option<Retained<NSString>> = msg_send![&*context, selectedKeyboardInputSource];
        source.is_some_and(|s| !s.to_string().contains(".keylayout."))
    }
}

fn now() -> f64 {
    NSProcessInfo::processInfo().systemUptime()
}

fn remember(event: &Retained<NSEvent>) {
    SENT.with(|s| {
        let mut s = s.borrow_mut();
        s.push_back(event.clone());
        if s.len() > SENT_MEMORY {
            s.pop_front();
        }
    });
}

/// A left click at CSS pixel `(x, y)` of the page's viewport.
pub fn click(view: &WKWebView, x: f64, y: f64) -> Result<(), String> {
    let window = view.window().ok_or("the page is not in a window")?;
    // SAFETY: plain property reads on the main thread.
    let zoom = unsafe { view.pageZoom() * view.magnification() };
    let size = view.bounds().size;
    let (vx, vy) = (x * zoom, y * zoom);
    if !(vx >= 0.0 && vy >= 0.0 && vx < size.width && vy < size.height) {
        return Err("the element is outside the visible part of the page".into());
    }
    let vy = if view.isFlipped() { vy } else { size.height - vy };
    let location = view.convertPoint_toView(NSPoint::new(vx, vy), None);
    let make = |kind: NSEventType, pressure: f32| {
        NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
            kind,
            location,
            NSEventModifierFlags::empty(),
            now(),
            window.windowNumber(),
            None,
            0,
            1,
            pressure,
        )
        .ok_or_else(|| "could not create a mouse event".to_string())
    };
    let down = make(NSEventType::LeftMouseDown, 1.0)?;
    let up = make(NSEventType::LeftMouseUp, 0.0)?;
    remember(&down);
    view.mouseDown(&down);
    remember(&up);
    view.mouseUp(&up);
    Ok(())
}

/// Key down and up for each key, in order. The view must have the focus ([`take_focus`]).
pub fn keys(view: &WKWebView, keys: &[NativeKey]) -> Result<(), String> {
    let window = view.window().ok_or("the page is not in a window")?;
    for k in keys {
        let mut flags = NSEventModifierFlags::empty();
        if k.shift {
            flags |= NSEventModifierFlags::Shift;
        }
        if k.function {
            flags |= NSEventModifierFlags::Function;
        }
        let characters = NSString::from_str(&k.characters);
        let unshifted = NSString::from_str(&k.unshifted);
        for kind in [NSEventType::KeyDown, NSEventType::KeyUp] {
            let event = NSEvent::keyEventWithType_location_modifierFlags_timestamp_windowNumber_context_characters_charactersIgnoringModifiers_isARepeat_keyCode(
                kind,
                NSPoint::new(0.0, 0.0),
                flags,
                now(),
                window.windowNumber(),
                None,
                &characters,
                &unshifted,
                false,
                k.key_code,
            )
            .ok_or("could not create a key event")?;
            remember(&event);
            if kind == NSEventType::KeyDown {
                view.keyDown(&event);
            } else {
                view.keyUp(&event);
            }
        }
    }
    Ok(())
}

/// Inserts text as an input method or a paste would: one trusted `input`, no key events.
pub fn insert_text(view: &WKWebView, text: &str) {
    let text = NSString::from_str(text);
    let at_selection = NSRange::new(objc2_foundation::NSNotFound as usize, 0);
    // SAFETY: WKWebView adopts NSTextInputClient on macOS.
    unsafe {
        let _: () = msg_send![view, insertText: &*text, replacementRange: at_selection];
    }
}

/// Moves a hidden view far outside the window and unhides it, so that it renders for a snapshot
/// without appearing or taking clicks. Returns its frame for [`restore_from_offscreen`].
pub fn move_offscreen(view: &WKWebView) -> NSRect {
    let frame = view.frame();
    let mut away = frame;
    away.origin.x = -100_000.0;
    view.setFrame(away);
    view.setHidden(false);
    frame
}

pub fn restore_from_offscreen(view: &WKWebView, frame: NSRect) {
    view.setHidden(true);
    view.setFrame(frame);
}

/// The key of a plain Command shortcut (no other modifier).
fn command_key(ev: &NSEvent) -> Option<String> {
    let held = ev.modifierFlags() & (NSEventModifierFlags::Command | NSEventModifierFlags::Shift | NSEventModifierFlags::Option | NSEventModifierFlags::Control);
    (held == NSEventModifierFlags::Command).then(|| ev.charactersIgnoringModifiers().map(|s| s.to_string())).flatten()
}

/// The virtual key code of F6 (`kVK_F6`).
const F6: u16 = 97;

/// F6 or Shift-F6 pressed on its own: `Some(true)` for the way back.
fn leaving_key(ev: &NSEvent) -> Option<bool> {
    let flags = ev.modifierFlags();
    if ev.keyCode() != F6 || flags.intersects(NSEventModifierFlags::Command | NSEventModifierFlags::Option | NSEventModifierFlags::Control) {
        return None;
    }
    Some(flags.contains(NSEventModifierFlags::Shift))
}

/// Watches the app's own event stream (once). `touched(tab)` is called when the user clicks or
/// types in a tab's view. `shortcut(key, repeated)` is asked about Command shortcuts pressed there;
/// true takes the key from the page, as a browser does with its own tab keys. `leave(back)` is
/// called for F6 / Shift-F6 there: the key never reaches the page, so no page can hold on to the
/// keyboard.
pub fn install_monitor(touched: impl Fn(u32) + 'static, shortcut: impl Fn(&str, bool) -> bool + 'static, leave: impl Fn(bool) + 'static) {
    if MONITOR.with(|m| m.replace(true)) || MainThreadMarker::new().is_none() {
        return;
    }
    let mask = NSEventMask::KeyDown | NSEventMask::KeyUp | NSEventMask::LeftMouseDown | NSEventMask::RightMouseDown;
    let block = RcBlock::new(move |event: NonNull<NSEvent>| -> *mut NSEvent {
        // SAFETY: AppKit passes a valid event to the monitor.
        let ev: &NSEvent = unsafe { event.as_ref() };
        let ours = SENT.with(|s| s.borrow().iter().any(|e| std::ptr::eq(&**e, ev)));
        if ours {
            // WebKit resending a key the page did not use: it must not reach the editor or a menu.
            return std::ptr::null_mut();
        }
        let Some(mtm) = MainThreadMarker::new() else { return event.as_ptr() };
        let Some(window) = ev.window(mtm) else { return event.as_ptr() };
        match ev.r#type() {
            NSEventType::KeyDown => {
                LAST_USER_KEY.with(|k| k.set(Some(Instant::now())));
                let held = HOLD.with(|h| {
                    h.borrow_mut().as_mut().map(|h| {
                        h.disturbed = true;
                        (h.window.clone(), h.previous.clone(), h.cancelled)
                    })
                });
                match held {
                    // The user types while the agent borrows the keyboard: give it back first.
                    Some((w, previous, false)) => restore(&w, &previous),
                    _ => {
                        if let Some(tab) = focused_tab(&window) {
                            if let Some(back) = leaving_key(ev) {
                                if !ev.isARepeat() {
                                    leave(back);
                                }
                                return std::ptr::null_mut();
                            }
                            touched(tab);
                            if command_key(ev).is_some_and(|key| shortcut(&key, ev.isARepeat())) {
                                return std::ptr::null_mut();
                            }
                        }
                    }
                }
            }
            NSEventType::LeftMouseDown | NSEventType::RightMouseDown => {
                HOLD.with(|h| {
                    if let Some(h) = h.borrow_mut().as_mut() {
                        h.cancelled = true;
                        h.disturbed = true;
                    }
                });
                let hit = window.contentView().and_then(|c| c.hitTest(ev.locationInWindow()));
                if let Some(tab) = tab_of(hit.as_deref().map(|v| -> &NSResponder { v })) {
                    touched(tab);
                }
            }
            _ => {}
        }
        event.as_ptr()
    });
    // SAFETY: the block returns either the event it was given or null.
    let monitor = unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(mask, &block) };
    // Lives as long as the app.
    std::mem::forget(monitor);
}

/// Dev verification only: posts keystrokes to the app as if the user typed them.
#[cfg(debug_assertions)]
pub fn post_user_key(window: &NSWindow, k: &NativeKey, command: bool) {
    let Some(mtm) = MainThreadMarker::new() else { return };
    let characters = NSString::from_str(&k.characters);
    let unshifted = NSString::from_str(&k.unshifted);
    for kind in [NSEventType::KeyDown, NSEventType::KeyUp] {
        if let Some(event) = NSEvent::keyEventWithType_location_modifierFlags_timestamp_windowNumber_context_characters_charactersIgnoringModifiers_isARepeat_keyCode(
            kind,
            NSPoint::new(0.0, 0.0),
            if command { NSEventModifierFlags::Command } else { NSEventModifierFlags::empty() },
            now(),
            window.windowNumber(),
            None,
            &characters,
            &unshifted,
            false,
            k.key_code,
        ) {
            objc2_app_kit::NSApplication::sharedApplication(mtm).postEvent_atStart(&event, false);
        }
    }
}

/// Does the tab's view hold the keyboard focus?
pub fn has_focus(tab: u32) -> bool {
    let window = VIEWS.with(|v| v.borrow().get(&tab).and_then(|w| w.window()));
    window.is_some_and(|w| focused_tab(&w) == Some(tab))
}
