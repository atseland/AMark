//! A page that could not be loaded: the address that was asked for and why, in plain words. The
//! panel draws it in the page's place (`LoadFailurePage.tsx`) and offers to try again.
//!
//! It is kept apart from the tab's navigation state on purpose. The native view still holds what it
//! held before (nothing, or the previous page), and everything that decides what the agent may read
//! asks about *that* address, never about the one that failed.

/// The latest load of a tab's main frame failed before a page arrived.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoadFailure {
    /// The address that was asked for (after redirects).
    pub url: String,
    pub reason: String,
}

/// Not failures: another navigation took over, or the response became a download.
pub fn is_cancellation(domain: &str, code: i64) -> bool {
    (domain == "NSURLErrorDomain" && code == -999) || (domain == "WebKitErrorDomain" && code == 102)
}

/// The system's error in words that say what to check. `system` is WebKit's own description, used
/// when there is nothing better to say.
pub fn describe(domain: &str, code: i64, system: &str) -> String {
    let words = match (domain, code) {
        ("NSURLErrorDomain", -1000 | -1002) => "AMark cannot open this kind of address.",
        ("NSURLErrorDomain", -1001) => "The server took too long to answer.",
        ("NSURLErrorDomain", -1003 | -1006) => "No server was found with this name. Check the spelling of the address.",
        ("NSURLErrorDomain", -1004) => "Could not connect to the server. It may be down, or the port may be wrong.",
        ("NSURLErrorDomain", -1005) => "The connection to the server was lost.",
        ("NSURLErrorDomain", -1007) => "The server redirected too many times.",
        ("NSURLErrorDomain", -1009) => "This Mac appears to be offline.",
        ("NSURLErrorDomain", -1022) => "macOS does not allow this unencrypted connection.",
        ("NSURLErrorDomain", -1100) => "The file does not exist.",
        ("NSURLErrorDomain", -1102) => "AMark is not allowed to read this file.",
        ("NSURLErrorDomain", -1206..=-1200) => "A secure connection could not be made: the server’s certificate or encryption was not accepted.",
        ("WebKitErrorDomain", 101) => "This address cannot be shown.",
        ("WebKitErrorDomain", 103) => "Pages cannot be loaded from this port: it is reserved for other services.",
        _ => "",
    };
    if !words.is_empty() {
        return words.to_owned();
    }
    let system: String = system.trim().chars().take(200).collect();
    if system.is_empty() {
        format!("The page could not be loaded (error {code}).")
    } else {
        system
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn common_errors_are_said_in_plain_words() {
        assert!(describe("NSURLErrorDomain", -1003, "x").contains("No server was found"));
        assert!(describe("NSURLErrorDomain", -1004, "x").contains("Could not connect"));
        assert!(describe("NSURLErrorDomain", -1202, "x").contains("certificate"));
        assert!(describe("WebKitErrorDomain", 103, "x").contains("port"));
        assert_eq!(describe("NSURLErrorDomain", -3000, " Something else. "), "Something else.");
        assert_eq!(describe("Other", 7, ""), "The page could not be loaded (error 7).");
    }

    #[test]
    fn a_taken_over_or_downloaded_navigation_is_no_failure() {
        assert!(is_cancellation("NSURLErrorDomain", -999));
        assert!(is_cancellation("WebKitErrorDomain", 102));
        assert!(!is_cancellation("NSURLErrorDomain", -1004));
    }
}
