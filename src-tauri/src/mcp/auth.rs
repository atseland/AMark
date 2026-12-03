//! Credentials of the MCP server. Every spawned `claude` process gets its own random token; the
//! server maps the token to the chat session it was issued for, so the session of a request is
//! never taken from a header the client controls. A token is revoked when its process exits.

use std::collections::HashMap;
use crate::sync::LockExt;
use std::sync::Mutex;

/// Who is calling, as established by the bearer token.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Principal {
    /// The `claude` process of this chat session.
    Session(String),
    /// Debug-build token written by `AMARK_MCP_INFO` for curl checks. Has no chat session, so it
    /// can never obtain an approval.
    Dev,
}

#[derive(Default)]
pub struct Credentials {
    tokens: Mutex<HashMap<String, Principal>>,
}

pub fn random_token() -> String {
    format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple())
}

/// Constant-time-ish equality of two tokens.
fn same(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

impl Credentials {
    pub fn issue(&self, principal: Principal) -> String {
        let t = random_token();
        self.tokens.lock_safe().insert(t.clone(), principal);
        t
    }

    pub fn revoke(&self, token: &str) {
        self.tokens.lock_safe().remove(token);
    }

    /// Looks the presented `Authorization` header value up.
    pub fn authenticate(&self, header_value: Option<&str>) -> Option<Principal> {
        let presented = header_value?.strip_prefix("Bearer ")?;
        let map = self.tokens.lock_safe();
        // Compare against every token (no early exit on the first match position of a prefix).
        let mut found = None;
        for (t, p) in map.iter() {
            if same(t, presented) {
                found = Some(p.clone());
            }
        }
        found
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.tokens.lock_safe().len()
    }
}

/// Is `host` (a `Host` header value) this machine's loopback name with exactly `port`? The servers
/// listen on 127.0.0.1 only, so any other name means the request was aimed at some other host
/// name that resolves here (DNS rebinding from a web page).
pub fn is_loopback_host(host: &str, port: u16) -> bool {
    let Some((name, p)) = host.rsplit_once(':') else { return false };
    p.parse::<u16>() == Ok(port) && matches!(name.to_ascii_lowercase().as_str(), "127.0.0.1" | "localhost" | "[::1]")
}

/// Why a request is refused before its token is even looked at, if it is. AMark's two local HTTP
/// servers (MCP and the `amark` CLI endpoint) are called by programs, never by web pages:
/// a request that carries an `Origin` (every cross-site `fetch` / form post from a browser does) or
/// names another host is refused whatever token it holds.
pub fn refuse_non_local(host: Option<&str>, origin: Option<&str>, port: u16) -> Option<&'static str> {
    if origin.is_some() {
        return Some("requests from web pages are not accepted");
    }
    match host {
        Some(h) if is_loopback_host(h, port) => None,
        _ => Some("unexpected Host header"),
    }
}

/// axum middleware for [`refuse_non_local`]; the state is the port the server listens on.
pub async fn local_only(axum::extract::State(port): axum::extract::State<u16>, req: axum::extract::Request, next: axum::middleware::Next) -> Result<axum::response::Response, axum::http::StatusCode> {
    use axum::http::header;
    // A header that is not text counts as present (and never matches a host name).
    let refused = {
        let text = |name: header::HeaderName| req.headers().get(name).map(|v| v.to_str().unwrap_or("\u{0}"));
        refuse_non_local(text(header::HOST), text(header::ORIGIN), port).is_some()
    };
    if refused {
        return Err(axum::http::StatusCode::FORBIDDEN);
    }
    Ok(next.run(req).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_local_non_browser_requests_pass() {
        assert_eq!(refuse_non_local(Some("127.0.0.1:4000"), None, 4000), None);
        assert_eq!(refuse_non_local(Some("localhost:4000"), None, 4000), None);
        assert_eq!(refuse_non_local(Some("[::1]:4000"), None, 4000), None);
        // DNS rebinding: the page's own host name, resolving to 127.0.0.1.
        assert!(refuse_non_local(Some("evil.example:4000"), None, 4000).is_some());
        assert!(refuse_non_local(Some("127.0.0.1.nip.io:4000"), None, 4000).is_some());
        assert!(refuse_non_local(Some("127.0.0.1:4001"), None, 4000).is_some(), "another port");
        assert!(refuse_non_local(Some("127.0.0.1"), None, 4000).is_some(), "no port");
        assert!(refuse_non_local(None, None, 4000).is_some());
        // Any browser context: a page in the browser panel, a local page, a sandboxed frame.
        for origin in ["https://evil.example", "http://127.0.0.1:4000", "http://localhost:1420", "null", "tauri://localhost"] {
            assert!(refuse_non_local(Some("127.0.0.1:4000"), Some(origin), 4000).is_some(), "{origin}");
        }
    }

    #[test]
    fn token_maps_to_its_session_only() {
        let c = Credentials::default();
        let a = c.issue(Principal::Session("s1".into()));
        let b = c.issue(Principal::Session("s2".into()));
        assert_ne!(a, b);
        assert!(a.len() >= 64);
        assert_eq!(c.authenticate(Some(&format!("Bearer {a}"))), Some(Principal::Session("s1".into())));
        assert_eq!(c.authenticate(Some(&format!("Bearer {b}"))), Some(Principal::Session("s2".into())));
    }

    #[test]
    fn wrong_malformed_and_missing_tokens_are_rejected() {
        let c = Credentials::default();
        let a = c.issue(Principal::Session("s1".into()));
        assert_eq!(c.authenticate(None), None);
        assert_eq!(c.authenticate(Some(&a)), None, "no Bearer prefix");
        assert_eq!(c.authenticate(Some("Bearer nope")), None);
        assert_eq!(c.authenticate(Some(&format!("Bearer {a}x"))), None);
        assert_eq!(c.authenticate(Some(&format!("Bearer {}", &a[..a.len() - 1]))), None);
    }

    #[test]
    fn revoked_tokens_stop_working() {
        let c = Credentials::default();
        let a = c.issue(Principal::Session("s1".into()));
        let d = c.issue(Principal::Dev);
        c.revoke(&a);
        assert_eq!(c.authenticate(Some(&format!("Bearer {a}"))), None);
        assert_eq!(c.authenticate(Some(&format!("Bearer {d}"))), Some(Principal::Dev));
        assert_eq!(c.len(), 1);
    }
}
