//! Fetching remote images safely (display, import, export).
//!
//! The document is untrusted input, so a URL in it must not make AMark talk to this machine or the
//! user's network (SSRF). Every hop of a download:
//!
//! 1. is parsed (`http` / `https` only, no userinfo) and its host must be one the user approved for
//!    the document (the caller passes the approved list; redirects are followed manually, at most
//!    [`MAX_REDIRECTS`], and every target is checked again);
//! 2. is resolved *here* and every address must be public (see [`is_public_ip`]); an IP literal is
//!    checked directly;
//! 3. is connected to the validated address only (`resolve_to_addrs` pins the client to it, so a
//!    second DNS answer cannot redirect the connection; TLS still verifies the host name);
//!    system proxies are ignored (a proxy would resolve the name itself);
//! 4. has a connect timeout of 5 s, a total timeout of 15 s and a byte cap that is applied while
//!    streaming;
//! 5. must answer with an image content type (or a generic binary one) and the body must start
//!    with image magic bytes (`super::sniff`); anything else is refused.

use crate::error::{AppError, AppResult};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::Duration;

pub const MAX_REDIRECTS: usize = 3;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const TOTAL_TIMEOUT: Duration = Duration::from_secs(15);

fn is_public_v4(a: Ipv4Addr) -> bool {
    let o = a.octets();
    !(o[0] == 0 // "this network", unspecified
        || o[0] == 10
        || (o[0] == 100 && (64..128).contains(&o[1])) // CGNAT 100.64/10
        || o[0] == 127
        || (o[0] == 169 && o[1] == 254)
        || (o[0] == 172 && (16..32).contains(&o[1]))
        || (o[0] == 192 && o[1] == 0 && o[2] == 0) // IETF protocol assignments
        || (o[0] == 192 && o[1] == 0 && o[2] == 2)
        || (o[0] == 192 && o[1] == 168)
        || (o[0] == 198 && (o[1] == 18 || o[1] == 19)) // benchmarking
        || (o[0] == 198 && o[1] == 51 && o[2] == 100)
        || (o[0] == 203 && o[1] == 0 && o[2] == 113)
        || o[0] >= 224) // multicast, reserved, broadcast
}

/// True for an address a document may make us contact: anything that is not loopback, private,
/// link-local, CGNAT, multicast, unspecified, reserved, an IPv4-mapped / compatible / translated
/// IPv6 form, unique-local or site-local.
pub fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(a) => is_public_v4(a),
        IpAddr::V6(a) => is_public_v6(a),
    }
}

fn is_public_v6(a: Ipv6Addr) -> bool {
    let s = a.segments();
    if a.is_unspecified() || a.is_loopback() || a.is_multicast() {
        return false;
    }
    // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96): refused outright.
    if s[..5] == [0, 0, 0, 0, 0] && (s[5] == 0xffff || s[5] == 0) {
        return false;
    }
    // NAT64 64:ff9b::/96 and 64:ff9b:1::/48 (translators reach the embedded IPv4 / private space).
    if s[0] == 0x64 && s[1] == 0xff9b {
        return false;
    }
    // 6to4 2002::/16 embeds an IPv4 address: judge that one.
    if s[0] == 0x2002 {
        return is_public_v4(Ipv4Addr::new((s[1] >> 8) as u8, s[1] as u8, (s[2] >> 8) as u8, s[2] as u8));
    }
    !(s[0] & 0xfe00 == 0xfc00 // unique local fc00::/7
        || s[0] & 0xffc0 == 0xfe80 // link local fe80::/10
        || s[0] & 0xffc0 == 0xfec0 // site local fec0::/10 (deprecated)
        || (s[0] == 0x2001 && s[1] == 0) // Teredo 2001::/32
        || (s[0] == 0x2001 && s[1] == 0xdb8) // documentation
        || (s[0] == 0x100 && s[1] == 0 && s[2] == 0 && s[3] == 0)) // discard 100::/64
}

/// What the network layer is allowed to do. Tests relax `allow_private` to talk to a local server.
#[derive(Clone, Copy)]
pub struct Policy {
    pub max_bytes: usize,
    pub allow_private: bool,
}

#[derive(Debug)]
pub struct Fetched {
    pub bytes: Vec<u8>,
    pub mime: &'static str,
    pub ext: &'static str,
}

fn host_approved(host: &str, approved: &[String]) -> bool {
    let h = host.trim_end_matches('.').to_ascii_lowercase();
    approved.iter().any(|a| a.trim_end_matches('.').eq_ignore_ascii_case(&h))
}

/// Resolves `host` and returns the addresses to pin the connection to; fails when any is not public.
async fn resolve_checked(host: &str, port: u16, policy: Policy) -> AppResult<Vec<SocketAddr>> {
    if let Ok(ip) = host.trim_matches(['[', ']']).parse::<IpAddr>() {
        if !policy.allow_private && !is_public_ip(ip) {
            return Err(AppError::Invalid(format!("images from {host} (this computer or a private network) are not loaded")));
        }
        return Ok(vec![SocketAddr::new(ip, port)]);
    }
    let addrs: Vec<SocketAddr> = tokio::time::timeout(CONNECT_TIMEOUT, tokio::net::lookup_host((host, port)))
        .await
        .map_err(|_| AppError::Other(format!("looking up {host} timed out")))?
        .map_err(|e| AppError::Other(format!("could not look up {host}: {e}")))?
        .collect();
    if addrs.is_empty() {
        return Err(AppError::Other(format!("{host} did not resolve to an address")));
    }
    if !policy.allow_private && addrs.iter().any(|a| !is_public_ip(a.ip())) {
        return Err(AppError::Invalid(format!("{host} resolves to this computer or a private network; its images are not loaded")));
    }
    Ok(addrs)
}

fn content_type_ok(ct: Option<&str>) -> bool {
    match ct.map(|c| c.split(';').next().unwrap_or("").trim().to_ascii_lowercase()) {
        None => true,
        Some(c) if c.is_empty() => true,
        Some(c) => c.starts_with("image/") || c == "application/octet-stream" || c == "binary/octet-stream",
    }
}

/// Downloads `url` under the rules in the module docs. `approved_hosts` are the hosts (lower case,
/// no port) the user allowed for the document; the URL and every redirect target must be among them.
pub async fn fetch(url: &str, approved_hosts: &[String], policy: Policy) -> AppResult<Fetched> {
    let mut current = reqwest::Url::parse(url.trim()).map_err(|_| AppError::Invalid("that is not a valid web address".into()))?;
    for hop in 0..=MAX_REDIRECTS {
        if !matches!(current.scheme(), "http" | "https") {
            return Err(AppError::Invalid("only http and https image addresses can be loaded".into()));
        }
        if !current.username().is_empty() || current.password().is_some() {
            return Err(AppError::Invalid("web addresses with a user name or password are not loaded".into()));
        }
        let host = current.host_str().ok_or_else(|| AppError::Invalid("the web address has no host".into()))?.to_owned();
        if !host_approved(&host, approved_hosts) {
            return Err(AppError::Invalid(if hop == 0 {
                format!("images from {host} have not been allowed for this document")
            } else {
                format!("the image redirects to {host}, which has not been allowed for this document")
            }));
        }
        let port = current.port_or_known_default().unwrap_or(443);
        let addrs = resolve_checked(&host, port, policy).await?;
        let mut builder = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(TOTAL_TIMEOUT)
            .user_agent("AMark");
        if host.trim_matches(['[', ']']).parse::<IpAddr>().is_err() {
            builder = builder.resolve_to_addrs(&host, &addrs);
        }
        let client = builder.build().map_err(|e| AppError::Other(format!("could not start the download: {e}")))?;
        let mut resp = client.get(current.clone()).send().await.map_err(|e| AppError::Other(describe(&e)))?;
        let status = resp.status();
        if status.is_redirection() {
            let loc = resp.headers().get(reqwest::header::LOCATION).and_then(|v| v.to_str().ok()).ok_or_else(|| AppError::Other("a redirect without a location".into()))?;
            current = current.join(loc).map_err(|_| AppError::Other("a redirect to an invalid address".into()))?;
            if hop == MAX_REDIRECTS {
                return Err(AppError::Other("too many redirects".into()));
            }
            continue;
        }
        if !status.is_success() {
            return Err(AppError::Other(format!("the server answered {status}")));
        }
        let ct = resp.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).map(str::to_owned);
        if !content_type_ok(ct.as_deref()) {
            return Err(AppError::Invalid(format!("that address serves {}, not an image", ct.unwrap_or_default())));
        }
        if resp.content_length().is_some_and(|n| n as usize > policy.max_bytes) {
            return Err(AppError::Invalid(format!("the image is larger than {} MiB", policy.max_bytes / 1024 / 1024)));
        }
        let mut bytes: Vec<u8> = Vec::new();
        while let Some(chunk) = resp.chunk().await.map_err(|e| AppError::Other(describe(&e)))? {
            if bytes.len() + chunk.len() > policy.max_bytes {
                return Err(AppError::Invalid(format!("the image is larger than {} MiB", policy.max_bytes / 1024 / 1024)));
            }
            bytes.extend_from_slice(&chunk);
        }
        let (ext, mime) = super::sniff(&bytes).ok_or_else(|| AppError::Invalid("that address does not serve an image".into()))?;
        return Ok(Fetched { bytes, mime, ext });
    }
    Err(AppError::Other("too many redirects".into()))
}

fn describe(e: &reqwest::Error) -> String {
    let mut msg = e.to_string();
    if let Some(u) = e.url() {
        msg = msg.replace(u.as_str(), "the address");
    }
    if e.is_timeout() {
        "the download timed out".into()
    } else if e.is_connect() {
        "could not connect to the server".into()
    } else {
        format!("the download failed: {msg}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn classifies_addresses() {
        for bad in [
            "0.0.0.0", "10.1.2.3", "100.64.0.1", "100.127.255.255", "127.0.0.1", "127.9.9.9", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.0.1", "192.0.0.8", "198.18.0.1",
            "224.0.0.1", "239.255.255.255", "240.0.0.1", "255.255.255.255", "::", "::1", "ff02::1", "fc00::1", "fd12:3456::1", "fe80::1", "fec0::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8",
            "::127.0.0.1", "64:ff9b::7f00:1", "2002:7f00:1::1", "2002:0a00:1::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2", "2001:db8::1",
        ] {
            assert!(!is_public_ip(ip(bad)), "{bad} must be refused");
        }
        for good in ["8.8.8.8", "93.184.216.34", "1.1.1.1", "172.32.0.1", "100.63.255.255", "100.128.0.1", "2606:4700:4700::1111", "2001:4860:4860::8888", "2002:0808:0808::1"] {
            assert!(is_public_ip(ip(good)), "{good} must be allowed");
        }
    }

    #[test]
    fn content_types() {
        assert!(content_type_ok(Some("image/png")));
        assert!(content_type_ok(Some("Image/SVG+xml; charset=utf-8")));
        assert!(content_type_ok(Some("application/octet-stream")));
        assert!(content_type_ok(None));
        assert!(!content_type_ok(Some("text/html")));
        assert!(!content_type_ok(Some("application/json")));
    }

    #[test]
    fn approved_hosts_match_case_insensitively() {
        assert!(host_approved("Example.COM", &["example.com".into()]));
        assert!(!host_approved("evil.example.com", &["example.com".into()]));
    }

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01\x08\x06\0\0\0\x1f\x15\xc4\x89";

    /// A tiny HTTP server; `routes(path) -> (status line, extra headers, body)`.
    async fn serve(routes: fn(&str) -> (&'static str, String, Vec<u8>)) -> u16 {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = l.accept().await else { return };
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 4096];
                    let n = s.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).into_owned();
                    let path = req.split_whitespace().nth(1).unwrap_or("/").to_owned();
                    let (status, headers, body) = routes(&path);
                    let head = format!("HTTP/1.1 {status}\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                    let _ = s.write_all(head.as_bytes()).await;
                    let _ = s.write_all(&body).await;
                });
            }
        });
        port
    }

    fn routes(path: &str) -> (&'static str, String, Vec<u8>) {
        match path {
            "/ok.png" => ("200 OK", "Content-Type: image/png\r\n".into(), PNG.to_vec()),
            "/html" => ("200 OK", "Content-Type: text/html\r\n".into(), b"<html>".to_vec()),
            "/fake.png" => ("200 OK", "Content-Type: image/png\r\n".into(), b"<html>not an image".to_vec()),
            "/big.png" => ("200 OK", "Content-Type: image/png\r\n".into(), [PNG, &vec![0u8; 5000]].concat()),
            "/r1" => ("302 Found", "Location: /r2\r\n".into(), vec![]),
            "/r2" => ("302 Found", "Location: /r3\r\n".into(), vec![]),
            "/r3" => ("302 Found", "Location: /r4\r\n".into(), vec![]),
            "/r4" => ("302 Found", "Location: /ok.png\r\n".into(), vec![]),
            "/to-other" => ("302 Found", "Location: http://other.invalid/x.png\r\n".into(), vec![]),
            "/r-ok" => ("302 Found", "Location: /ok.png\r\n".into(), vec![]),
            _ => ("404 Not Found", String::new(), vec![]),
        }
    }

    fn test_policy(max: usize) -> Policy {
        Policy { max_bytes: max, allow_private: true }
    }

    #[tokio::test]
    async fn fetches_validates_and_limits() {
        let port = serve(routes).await;
        let base = format!("http://127.0.0.1:{port}");
        let ok = vec!["127.0.0.1".to_owned()];
        let f = fetch(&format!("{base}/ok.png"), &ok, test_policy(1000)).await.unwrap();
        assert_eq!((f.mime, f.bytes.len()), ("image/png", PNG.len()));
        assert!(fetch(&format!("{base}/html"), &ok, test_policy(1000)).await.is_err(), "content type");
        assert!(fetch(&format!("{base}/fake.png"), &ok, test_policy(1000)).await.is_err(), "magic bytes");
        assert!(fetch(&format!("{base}/big.png"), &ok, test_policy(1000)).await.unwrap_err().to_string().contains("larger"));
        assert!(fetch(&format!("{base}/nope"), &ok, test_policy(1000)).await.is_err(), "404");
        // One redirect is followed, three are the limit (r1 -> r2 -> r3 -> r4 is the 3rd), four are not.
        assert!(fetch(&format!("{base}/r-ok"), &ok, test_policy(1000)).await.is_ok());
        assert!(fetch(&format!("{base}/r1"), &ok, test_policy(1000)).await.unwrap_err().to_string().contains("too many redirects"));
        // A redirect to a host the user did not approve is refused.
        let e = fetch(&format!("{base}/to-other"), &ok, test_policy(1000)).await.unwrap_err().to_string();
        assert!(e.contains("other.invalid") && e.contains("not been allowed"), "{e}");
        // Not approved at all / bad scheme / userinfo.
        assert!(fetch(&format!("{base}/ok.png"), &[], test_policy(1000)).await.is_err());
        assert!(fetch("file:///etc/passwd", &ok, test_policy(1000)).await.is_err());
        assert!(fetch("http://user:pw@127.0.0.1/x.png", &ok, test_policy(1000)).await.is_err());
    }

    #[tokio::test]
    async fn refuses_private_destinations_by_default() {
        let port = serve(routes).await;
        let strict = Policy { max_bytes: 1000, allow_private: false };
        for host in ["127.0.0.1", "localhost", "[::1]", "169.254.169.254", "10.0.0.1"] {
            let url = format!("http://{host}:{port}/ok.png");
            let e = fetch(&url, &[host.trim_matches(['[', ']']).to_owned(), host.to_owned()], strict).await.unwrap_err().to_string();
            assert!(e.contains("not loaded") || e.contains("private network") || e.contains("could not look up"), "{host}: {e}");
        }
    }
}
