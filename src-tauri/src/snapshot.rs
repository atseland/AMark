//! PNG snapshot of a webview via `WKWebView.takeSnapshot`. Used for dev verification
//! (`AMARK_SNAPSHOT=<delay_secs>:<path>`) and reusable for the browser panel's screenshots (M1).

use tauri::WebviewWindow;
use crate::sync::LockExt;

type Done = std::sync::Arc<std::sync::Mutex<Option<Box<dyn FnOnce(Result<Vec<u8>, String>) + Send>>>>;

/// Runs on the main thread with the `WKWebView` pointer from `PlatformWebview::inner()`.
#[cfg(target_os = "macos")]
unsafe fn take_snapshot(inner: *mut std::ffi::c_void, done: Done) {
    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage};
    use objc2_foundation::{NSDictionary, NSError};
    use objc2_web_kit::{WKSnapshotConfiguration, WKWebView};

    // SAFETY: `inner` is the WKWebView pointer on macOS; callers run on the main thread.
    unsafe {
        let wk: &WKWebView = &*(inner as *const WKWebView);
        let cfg = WKSnapshotConfiguration::new(objc2::MainThreadMarker::new_unchecked());
        let block = RcBlock::new(move |img: *mut NSImage, err: *mut NSError| {
            let Some(cb) = done.lock_safe().take() else { return };
            if img.is_null() {
                let msg = if err.is_null() { "no image".to_string() } else { (*err).localizedDescription().to_string() };
                return cb(Err(msg));
            }
            let img: Retained<NSImage> = Retained::retain(img).unwrap();
            let png = img
                .TIFFRepresentation()
                .and_then(|tiff| NSBitmapImageRep::imageRepWithData(&tiff))
                .and_then(|rep| rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &NSDictionary::new()));
            match png {
                Some(data) => cb(Ok(data.to_vec())),
                None => cb(Err("PNG encoding failed".into())),
            }
        });
        wk.takeSnapshotWithConfiguration_completionHandler(Some(&cfg), &block);
    }
}

#[cfg(target_os = "macos")]
#[cfg_attr(not(debug_assertions), allow(dead_code))]
pub fn snapshot_png(window: &WebviewWindow, done: impl FnOnce(Result<Vec<u8>, String>) + Send + 'static) {
    let done: Done = std::sync::Arc::new(std::sync::Mutex::new(Some(Box::new(done))));
    let outer = done.clone();
    // SAFETY: the closure runs on the main thread.
    let res = window.with_webview(move |pv| unsafe { take_snapshot(pv.inner(), done) });
    if let Err(e) = res {
        if let Some(cb) = outer.lock_safe().take() {
            cb(Err(e.to_string()));
        }
    }
}

/// Same as [`snapshot_png`] for a child webview (the browser panel).
#[cfg(target_os = "macos")]
pub fn snapshot_webview_png(webview: &tauri::Webview, done: impl FnOnce(Result<Vec<u8>, String>) + Send + 'static) {
    let done: Done = std::sync::Arc::new(std::sync::Mutex::new(Some(Box::new(done))));
    let outer = done.clone();
    // SAFETY: the closure runs on the main thread.
    let res = webview.with_webview(move |pv| unsafe { take_snapshot(pv.inner(), done) });
    if let Err(e) = res {
        if let Some(cb) = outer.lock_safe().take() {
            cb(Err(e.to_string()));
        }
    }
}

#[cfg(not(target_os = "macos"))]
#[cfg_attr(not(debug_assertions), allow(dead_code))]
pub fn snapshot_png(_: &WebviewWindow, done: impl FnOnce(Result<Vec<u8>, String>) + Send + 'static) {
    done(Err("snapshots are only implemented on macOS".into()));
}

#[cfg(not(target_os = "macos"))]
pub fn snapshot_webview_png(_: &tauri::Webview, done: impl FnOnce(Result<Vec<u8>, String>) + Send + 'static) {
    done(Err("snapshots are only implemented on macOS".into()));
}

/// `AMARK_SNAPSHOT=<delay_secs>:<output path>`: write a PNG of the main webview after a delay.
#[cfg(debug_assertions)]
pub fn schedule_from_env(window: WebviewWindow) {
    let Ok(spec) = std::env::var("AMARK_SNAPSHOT") else { return };
    let Some((delay, path)) = spec.split_once(':') else { return };
    let (delay, path) = (delay.parse::<u64>().unwrap_or(3), path.to_string());
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(delay));
        let p = path.clone();
        snapshot_png(&window, move |r| match r {
            Ok(bytes) => match std::fs::write(&p, bytes) {
                Ok(()) => eprintln!("[amark] snapshot written to {p}"),
                Err(e) => eprintln!("[amark] snapshot write failed: {e}"),
            },
            Err(e) => eprintln!("[amark] snapshot failed: {e}"),
        });
    });
}

/// `AMARK_EVAL=<js file>`: evaluate a script in the main webview 2 s after startup (dev verification).
/// Debug builds only: it runs with the app's IPC permissions.
#[cfg(debug_assertions)]
pub fn eval_from_env(window: WebviewWindow) {
    let Ok(path) = std::env::var("AMARK_EVAL") else { return };
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(2));
        match std::fs::read_to_string(&path) {
            Ok(js) => {
                if let Err(e) = window.eval(&js) {
                    eprintln!("[amark] eval failed: {e}");
                }
            }
            Err(e) => eprintln!("[amark] cannot read AMARK_EVAL {path}: {e}"),
        }
    });
}
