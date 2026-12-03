//! What wry's WebKit delegates do not do for the browser views (macOS): downloads we place
//! ourselves, HTTP sign-in, denied permission requests and refused file pickers.
//!
//! wry installs its own navigation and UI delegate on every `WKWebView`. For each browser view we
//! put a small proxy in front of them: it implements the methods below and forwards everything
//! else to wry's object, so wry's navigation policy, page-load and popup handling keep working.
//! WebKit holds delegates weakly; the proxies live in `TABS` until the tab is closed.
//!
//! WebKit requires every completion handler to be called exactly once: handlers that wait for the
//! user are kept here and are answered when the user decides or when the tab goes away.
//!
//! Everything runs on the main thread.

use super::{events, DownloadPlan};
use block2::{DynBlock, RcBlock};
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Bool, NSObject, NSObjectProtocol, ProtocolObject, Sel};
use objc2::{define_class, msg_send, DefinedClass, MainThreadMarker, MainThreadOnly};
use objc2_foundation::{
    NSError, NSHTTPURLResponse, NSString, NSURLAuthenticationChallenge, NSURLCredential, NSURLCredentialPersistence, NSURLRequest, NSURLResponse,
    NSURLSessionAuthChallengeDisposition, NSURL,
};
use objc2_web_kit::{
    WKDownload, WKDownloadDelegate, WKFrameInfo, WKMediaCaptureType, WKNavigation, WKNavigationAction, WKNavigationDelegate, WKNavigationResponse, WKNavigationResponsePolicy,
    WKOpenPanelParameters, WKPermissionDecision, WKSecurityOrigin, WKUIDelegate, WKWebView,
};
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Url};

type AuthBlock = DynBlock<dyn Fn(NSURLSessionAuthChallengeDisposition, *mut NSURLCredential)>;
type OpenPanelBlock = DynBlock<dyn Fn(*const objc2_foundation::NSArray<NSURL>)>;

/// Sign-in prompts one tab may have waiting.
const MAX_AUTH_PER_TAB: usize = 6;

struct TabDelegates {
    _navigation: Retained<NavProxy>,
    _ui: Retained<UiProxy>,
}

struct PendingAuth {
    tab: u32,
    handler: RcBlock<dyn Fn(NSURLSessionAuthChallengeDisposition, *mut NSURLCredential)>,
}

struct PendingDownload {
    tab: u32,
    handler: RcBlock<dyn Fn(*mut NSURL)>,
    key: usize,
    download: Retained<WKDownload>,
    delegate: Retained<DownloadProxy>,
}

struct ActiveDownload {
    id: u64,
    path: PathBuf,
    _download: Retained<WKDownload>,
    _delegate: Retained<DownloadProxy>,
}

thread_local! {
    static TABS: RefCell<HashMap<u32, TabDelegates>> = RefCell::new(HashMap::new());
    static AUTH: RefCell<HashMap<u64, PendingAuth>> = RefCell::new(HashMap::new());
    static WAITING: RefCell<HashMap<u64, PendingDownload>> = RefCell::new(HashMap::new());
    static ACTIVE: RefCell<HashMap<usize, ActiveDownload>> = RefCell::new(HashMap::new());
    /// Downloads that became downloads but have no destination yet keep their delegate alive here.
    static NEW: RefCell<HashMap<usize, Retained<DownloadProxy>>> = RefCell::new(HashMap::new());
    static NEXT_AUTH: Cell<u64> = const { Cell::new(1) };
}

fn url_of(url: Option<Retained<NSURL>>) -> Option<Url> {
    Url::parse(&url?.absoluteString()?.to_string()).ok()
}

fn file_url(path: &Path) -> Retained<NSURL> {
    NSURL::fileURLWithPath_isDirectory(&NSString::from_str(&path.to_string_lossy()), false)
}

/// The address a failed load was after, as the error carries it.
fn failing_url(error: &NSError) -> Option<String> {
    let value = error.userInfo().objectForKey(&NSString::from_str("NSErrorFailingURLStringKey"))?;
    value.downcast_ref::<NSString>().map(NSString::to_string).filter(|s| !s.is_empty())
}

fn note_failure(app: &AppHandle, tab: u32, error: &NSError, provisional: bool) {
    super::load_failed(app, tab, error.domain().to_string(), error.code() as i64, error.localizedDescription().to_string(), provisional, failing_url(error));
}

fn origin_label(origin: &WKSecurityOrigin) -> String {
    // SAFETY: plain property reads.
    unsafe {
        let host = origin.host().to_string();
        if host.is_empty() {
            "this page".into()
        } else {
            host
        }
    }
}

pub struct ProxyIvars {
    inner: Retained<AnyObject>,
    tab: u32,
    app: AppHandle,
}

/// `respondsToSelector:` for a proxy: its own methods, or the wrapped delegate's.
fn inner_responds(inner: &AnyObject, sel: Sel) -> bool {
    // SAFETY: every NSObject answers this.
    let r: Bool = unsafe { msg_send![inner, respondsToSelector: sel] };
    r.as_bool()
}

define_class!(
    // SAFETY: NSObject has no subclassing requirements; the class has no Drop impl.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "AMarkBrowserNavigationDelegate"]
    #[ivars = ProxyIvars]
    struct NavProxy;

    unsafe impl NSObjectProtocol for NavProxy {}

    impl NavProxy {
        #[unsafe(method(respondsToSelector:))]
        fn responds(&self, sel: Sel) -> Bool {
            // SAFETY: asking the superclass.
            let own: Bool = unsafe { msg_send![super(self), respondsToSelector: sel] };
            Bool::new(own.as_bool() || inner_responds(&self.ivars().inner, sel))
        }

        #[unsafe(method(forwardingTargetForSelector:))]
        fn forward(&self, _sel: Sel) -> *mut AnyObject {
            Retained::as_ptr(&self.ivars().inner).cast_mut()
        }
    }

    unsafe impl WKNavigationDelegate for NavProxy {
        // Notes the main frame's HTTP status, then lets wry decide what to do with the response.
        #[unsafe(method(webView:decidePolicyForNavigationResponse:decisionHandler:))]
        fn response_policy(&self, web_view: &WKWebView, response: &WKNavigationResponse, handler: &DynBlock<dyn Fn(WKNavigationResponsePolicy)>) {
            // SAFETY: plain property reads on the main thread.
            let (main_frame, raw) = unsafe { (response.isForMainFrame(), response.response()) };
            if main_frame {
                let status = raw.downcast_ref::<NSHTTPURLResponse>().and_then(|r| u16::try_from(r.statusCode()).ok());
                super::main_response(&self.ivars().app, self.ivars().tab, status);
            }
            let inner = &*self.ivars().inner;
            if inner_responds(inner, objc2::sel!(webView:decidePolicyForNavigationResponse:decisionHandler:)) {
                // SAFETY: forwarding the same arguments to wry's implementation of the same method.
                unsafe {
                    let _: () = msg_send![inner, webView: web_view, decidePolicyForNavigationResponse: response, decisionHandler: handler];
                }
            } else {
                handler.call((WKNavigationResponsePolicy::Allow,));
            }
        }

        // A new load makes an earlier failure history, whoever started it.
        #[unsafe(method(webView:didStartProvisionalNavigation:))]
        fn started(&self, web_view: &WKWebView, navigation: Option<&WKNavigation>) {
            super::load_started(&self.ivars().app, self.ivars().tab);
            let inner = &*self.ivars().inner;
            if inner_responds(inner, objc2::sel!(webView:didStartProvisionalNavigation:)) {
                // SAFETY: forwarding the same arguments.
                unsafe {
                    let _: () = msg_send![inner, webView: web_view, didStartProvisionalNavigation: navigation];
                }
            }
        }

        #[unsafe(method(webView:didFailProvisionalNavigation:withError:))]
        fn failed_provisional(&self, web_view: &WKWebView, navigation: Option<&WKNavigation>, error: &NSError) {
            note_failure(&self.ivars().app, self.ivars().tab, error, true);
            let inner = &*self.ivars().inner;
            if inner_responds(inner, objc2::sel!(webView:didFailProvisionalNavigation:withError:)) {
                // SAFETY: forwarding the same arguments.
                unsafe {
                    let _: () = msg_send![inner, webView: web_view, didFailProvisionalNavigation: navigation, withError: error];
                }
            }
        }

        #[unsafe(method(webView:didFailNavigation:withError:))]
        fn failed_committed(&self, web_view: &WKWebView, navigation: Option<&WKNavigation>, error: &NSError) {
            note_failure(&self.ivars().app, self.ivars().tab, error, false);
            let inner = &*self.ivars().inner;
            if inner_responds(inner, objc2::sel!(webView:didFailNavigation:withError:)) {
                // SAFETY: forwarding the same arguments.
                unsafe {
                    let _: () = msg_send![inner, webView: web_view, didFailNavigation: navigation, withError: error];
                }
            }
        }

        #[unsafe(method(webView:didReceiveAuthenticationChallenge:completionHandler:))]
        fn challenge(&self, web_view: &WKWebView, challenge: &NSURLAuthenticationChallenge, handler: &AuthBlock) {
            on_challenge(self.ivars().tab, &self.ivars().app, web_view, challenge, handler);
        }

        #[unsafe(method(webView:navigationAction:didBecomeDownload:))]
        fn action_download(&self, _web_view: &WKWebView, _action: &WKNavigationAction, download: &WKDownload) {
            adopt(self.mtm(), self.ivars().tab, &self.ivars().app, download);
        }

        #[unsafe(method(webView:navigationResponse:didBecomeDownload:))]
        fn response_download(&self, _web_view: &WKWebView, _response: &WKNavigationResponse, download: &WKDownload) {
            adopt(self.mtm(), self.ivars().tab, &self.ivars().app, download);
        }
    }
);

define_class!(
    // SAFETY: as above.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "AMarkBrowserUIDelegate"]
    #[ivars = ProxyIvars]
    struct UiProxy;

    unsafe impl NSObjectProtocol for UiProxy {}

    impl UiProxy {
        #[unsafe(method(respondsToSelector:))]
        fn responds(&self, sel: Sel) -> Bool {
            // SAFETY: asking the superclass.
            let own: Bool = unsafe { msg_send![super(self), respondsToSelector: sel] };
            Bool::new(own.as_bool() || inner_responds(&self.ivars().inner, sel))
        }

        #[unsafe(method(forwardingTargetForSelector:))]
        fn forward(&self, _sel: Sel) -> *mut AnyObject {
            Retained::as_ptr(&self.ivars().inner).cast_mut()
        }

        // WebKit's private permission questions (BOOL answers). Always no.
        #[unsafe(method(_webView:requestNotificationPermissionForSecurityOrigin:decisionHandler:))]
        fn notifications(&self, _web_view: &WKWebView, origin: &WKSecurityOrigin, handler: &DynBlock<dyn Fn(Bool)>) {
            handler.call((Bool::NO,));
            super::permission_denied(&self.ivars().app, self.ivars().tab, "notifications", &origin_label(origin));
        }

        #[unsafe(method(_webView:requestGeolocationPermissionForFrame:decisionHandler:))]
        fn geolocation_frame(&self, _web_view: &WKWebView, frame: &WKFrameInfo, handler: &DynBlock<dyn Fn(Bool)>) {
            handler.call((Bool::NO,));
            // SAFETY: plain property read.
            let origin = unsafe { frame.securityOrigin() };
            super::permission_denied(&self.ivars().app, self.ivars().tab, "location", &origin_label(&origin));
        }

        // The public geolocation question (macOS 27 and later).
        #[unsafe(method(webView:requestGeolocationPermissionForOrigin:initiatedByFrame:decisionHandler:))]
        fn geolocation(&self, _web_view: &WKWebView, origin: &WKSecurityOrigin, _frame: &WKFrameInfo, handler: &DynBlock<dyn Fn(WKPermissionDecision)>) {
            handler.call((WKPermissionDecision::Deny,));
            super::permission_denied(&self.ivars().app, self.ivars().tab, "location", &origin_label(origin));
        }
    }

    unsafe impl WKUIDelegate for UiProxy {
        #[unsafe(method(webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:))]
        fn media(&self, _web_view: &WKWebView, origin: &WKSecurityOrigin, _frame: &WKFrameInfo, kind: WKMediaCaptureType, handler: &DynBlock<dyn Fn(WKPermissionDecision)>) {
            handler.call((WKPermissionDecision::Deny,));
            let what = match kind {
                WKMediaCaptureType::Camera => "the camera",
                WKMediaCaptureType::Microphone => "the microphone",
                _ => "the camera and microphone",
            };
            super::permission_denied(&self.ivars().app, self.ivars().tab, what, &origin_label(origin));
        }

        #[unsafe(method(webView:runOpenPanelWithParameters:initiatedByFrame:completionHandler:))]
        fn open_panel(&self, web_view: &WKWebView, parameters: &WKOpenPanelParameters, frame: &WKFrameInfo, handler: &OpenPanelBlock) {
            // A file picker the agent caused is cancelled: choosing files is the user's act.
            if !super::file_panel_allowed(&self.ivars().app, self.ivars().tab) {
                handler.call((std::ptr::null(),));
                return;
            }
            let inner = &*self.ivars().inner;
            if inner_responds(inner, objc2::sel!(webView:runOpenPanelWithParameters:initiatedByFrame:completionHandler:)) {
                // SAFETY: forwarding the same arguments to wry's implementation of the same method.
                unsafe {
                    let _: () = msg_send![inner, webView: web_view, runOpenPanelWithParameters: parameters, initiatedByFrame: frame, completionHandler: handler];
                }
            } else {
                handler.call((std::ptr::null(),));
            }
        }
    }
);

define_class!(
    // SAFETY: as above.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "AMarkBrowserDownloadDelegate"]
    #[ivars = (u32, AppHandle)]
    struct DownloadProxy;

    unsafe impl NSObjectProtocol for DownloadProxy {}

    unsafe impl WKDownloadDelegate for DownloadProxy {
        #[unsafe(method(download:decideDestinationUsingResponse:suggestedFilename:completionHandler:))]
        fn destination(&self, download: &WKDownload, response: &NSURLResponse, suggested: &NSString, handler: &DynBlock<dyn Fn(*mut NSURL)>) {
            let (tab, app) = self.ivars();
            let key = std::ptr::from_ref(download) as usize;
            let Some(delegate) = NEW.with(|n| n.borrow_mut().remove(&key)) else {
                handler.call((std::ptr::null_mut(),));
                return;
            };
            // SAFETY: plain property reads; `retain` of a live object.
            let (requested, download) = unsafe {
                let requested = download.originalRequest().and_then(|r: Retained<NSURLRequest>| url_of(r.URL()));
                (requested, Retained::retain(std::ptr::from_ref(download).cast_mut()))
            };
            let Some(download) = download else {
                handler.call((std::ptr::null_mut(),));
                return;
            };
            let responded = url_of(response.URL());
            match super::download_plan(app, *tab, requested.as_ref(), responded.as_ref(), &suggested.to_string()) {
                DownloadPlan::Save { id, path } => start(key, id, path, download, delegate, handler),
                DownloadPlan::Ask { id } => {
                    let pending = PendingDownload { tab: *tab, handler: handler.copy(), key, download, delegate };
                    WAITING.with(|w| w.borrow_mut().insert(id, pending));
                }
                DownloadPlan::Refuse => handler.call((std::ptr::null_mut(),)),
            }
        }

        #[unsafe(method(downloadDidFinish:))]
        fn finished(&self, download: &WKDownload) {
            end(&self.ivars().1, download, None);
        }

        #[unsafe(method(download:didFailWithError:resumeData:))]
        fn failed(&self, download: &WKDownload, error: &NSError, _resume: Option<&objc2_foundation::NSData>) {
            end(&self.ivars().1, download, Some(error.localizedDescription().to_string()));
        }
    }
);

/// A navigation turned into a download: take it over.
fn adopt(mtm: MainThreadMarker, tab: u32, app: &AppHandle, download: &WKDownload) {
    let delegate = mtm.alloc::<DownloadProxy>().set_ivars((tab, app.clone()));
    // SAFETY: NSObject's designated initialiser.
    let delegate: Retained<DownloadProxy> = unsafe { msg_send![super(delegate), init] };
    // SAFETY: the delegate is kept alive in `NEW` / `ACTIVE` while the download lives.
    unsafe { download.setDelegate(Some(ProtocolObject::from_ref(&*delegate))) };
    NEW.with(|n| n.borrow_mut().insert(std::ptr::from_ref(download) as usize, delegate));
}

fn start(key: usize, id: u64, path: PathBuf, download: Retained<WKDownload>, delegate: Retained<DownloadProxy>, handler: &DynBlock<dyn Fn(*mut NSURL)>) {
    let url = file_url(&path);
    ACTIVE.with(|a| a.borrow_mut().insert(key, ActiveDownload { id, path, _download: download, _delegate: delegate }));
    handler.call((Retained::as_ptr(&url).cast_mut(),));
}

fn end(app: &AppHandle, download: &WKDownload, error: Option<String>) {
    let done = ACTIVE.with(|a| a.borrow_mut().remove(&(std::ptr::from_ref(download) as usize)));
    let Some(done) = done else { return };
    // Also a partial file left by a failed download came from the internet.
    if done.path.symlink_metadata().is_ok() {
        if let Err(e) = super::downloads::quarantine(&done.path) {
            eprintln!("[amark] could not quarantine a download: {e}");
        }
    }
    super::download_finished(app, done.id, error);
}

/// The user's answer to a waiting download: save it to `path`, or not at all.
pub fn answer_download(id: u64, path: Option<PathBuf>) -> bool {
    let Some(p) = WAITING.with(|w| w.borrow_mut().remove(&id)) else { return false };
    match path {
        Some(path) => start(p.key, id, path, p.download, p.delegate, &p.handler),
        None => p.handler.call((std::ptr::null_mut(),)),
    }
    true
}

fn on_challenge(tab: u32, app: &AppHandle, web_view: &WKWebView, challenge: &NSURLAuthenticationChallenge, handler: &AuthBlock) {
    let default = || handler.call((NSURLSessionAuthChallengeDisposition::PerformDefaultHandling, std::ptr::null_mut()));
    let space = challenge.protectionSpace();
    let method = space.authenticationMethod().to_string();
    // Only HTTP sign-in. Server trust (TLS), client certificates and proxies keep the system's
    // handling: nothing here ever overrides certificate checks.
    let http_auth = matches!(method.as_str(), "NSURLAuthenticationMethodHTTPBasic" | "NSURLAuthenticationMethodHTTPDigest" | "NSURLAuthenticationMethodDefault");
    if !http_auth || space.isProxy() {
        return default();
    }
    let host = space.host().to_string();
    let port = u16::try_from(space.port()).unwrap_or(0);
    let scheme = space.protocol().map(|p| p.to_string()).unwrap_or_default();
    // SAFETY: plain property read.
    let page = url_of(unsafe { web_view.URL() });
    // A request inside the page for another site must not bring up a sign-in prompt.
    if !super::same_server(page.as_ref(), &scheme, &host, port) {
        return default();
    }
    let waiting = AUTH.with(|a| a.borrow().values().filter(|p| p.tab == tab).count());
    if waiting >= MAX_AUTH_PER_TAB {
        handler.call((NSURLSessionAuthChallengeDisposition::CancelAuthenticationChallenge, std::ptr::null_mut()));
        return;
    }
    let id = NEXT_AUTH.with(|n| n.replace(n.get() + 1));
    AUTH.with(|a| a.borrow_mut().insert(id, PendingAuth { tab, handler: handler.copy() }));
    let realm = space.realm().map(|r| r.to_string()).unwrap_or_default();
    super::auth_requested(app, id, tab, &host, port, &realm, !space.receivesCredentialSecurely(), challenge.previousFailureCount() > 0);
}

/// Answers a sign-in prompt. The credential is kept for this app session only.
pub fn answer_auth(id: u64, credential: Option<(String, String)>) -> bool {
    let Some(p) = AUTH.with(|a| a.borrow_mut().remove(&id)) else { return false };
    match credential {
        Some((user, password)) => {
            let c = NSURLCredential::credentialWithUser_password_persistence(
                &NSString::from_str(&user),
                &NSString::from_str(&password),
                NSURLCredentialPersistence::ForSession,
            );
            p.handler.call((NSURLSessionAuthChallengeDisposition::UseCredential, Retained::as_ptr(&c).cast_mut()));
        }
        None => p.handler.call((NSURLSessionAuthChallengeDisposition::CancelAuthenticationChallenge, std::ptr::null_mut())),
    }
    true
}

/// Cancels every sign-in prompt of a tab (it navigates elsewhere or closes). Returns their ids.
pub fn cancel_auth(tab: u32) -> Vec<u64> {
    let ids: Vec<u64> = AUTH.with(|a| a.borrow().iter().filter(|(_, p)| p.tab == tab).map(|(id, _)| *id).collect());
    for id in &ids {
        answer_auth(*id, None);
    }
    ids
}

/// Puts the proxies in front of wry's delegates and configures the view.
pub fn install(view: &WKWebView, tab: u32, app: &AppHandle) -> Result<(), String> {
    let mtm = MainThreadMarker::new().ok_or("not on the main thread")?;
    // SAFETY: main thread; the delegates read here are wry's, which live as long as the view.
    unsafe {
        let navigation = view.navigationDelegate().ok_or("the view has no navigation delegate")?;
        let ui = view.UIDelegate().ok_or("the view has no UI delegate")?;
        let navigation: Retained<AnyObject> = Retained::cast_unchecked(navigation);
        let ui: Retained<AnyObject> = Retained::cast_unchecked(ui);

        let n = mtm.alloc::<NavProxy>().set_ivars(ProxyIvars { inner: navigation, tab, app: app.clone() });
        let n: Retained<NavProxy> = msg_send![super(n), init];
        let u = mtm.alloc::<UiProxy>().set_ivars(ProxyIvars { inner: ui, tab, app: app.clone() });
        let u: Retained<UiProxy> = msg_send![super(u), init];
        view.setNavigationDelegate(Some(ProtocolObject::from_ref(&*n)));
        view.setUIDelegate(Some(ProtocolObject::from_ref(&*u)));
        let preferences = view.configuration().preferences();
        // Like any browser: a page opens windows only in response to a click or a key.
        preferences.setJavaScriptCanOpenWindowsAutomatically(false);
        // Browser pages never reach the real camera or microphone: WebKit gets stand-in devices, so
        // macOS is never asked for access, and the request itself is then denied below.
        let mock: Bool = msg_send![&*preferences, respondsToSelector: objc2::sel!(_setMockCaptureDevicesEnabled:)];
        if mock.as_bool() {
            let _: () = msg_send![&*preferences, _setMockCaptureDevicesEnabled: Bool::YES];
        } else {
            eprintln!("[amark] this WebKit cannot stub capture devices");
        }

        TABS.with(|t| t.borrow_mut().insert(tab, TabDelegates { _navigation: n, _ui: u }));
        events::register_view(tab, Retained::retain(std::ptr::from_ref(view).cast_mut()).ok_or("no view")?);
    }
    Ok(())
}

/// The app is quitting: answers every handler that still waits.
pub fn shutdown() {
    let auth: Vec<u64> = AUTH.with(|a| a.borrow().keys().copied().collect());
    for id in auth {
        answer_auth(id, None);
    }
    let waiting: Vec<u64> = WAITING.with(|w| w.borrow().keys().copied().collect());
    for id in waiting {
        answer_download(id, None);
    }
}

/// Before a tab's view is closed: answers everything that waits and drops the delegates.
pub fn remove(tab: u32) {
    cancel_auth(tab);
    let waiting: Vec<u64> = WAITING.with(|w| w.borrow().iter().filter(|(_, p)| p.tab == tab).map(|(id, _)| *id).collect());
    for id in waiting {
        answer_download(id, None);
    }
    events::unregister_view(tab);
    let gone = TABS.with(|t| t.borrow_mut().remove(&tab));
    drop(gone);
}
