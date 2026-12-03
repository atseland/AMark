//! How the installed version of an agent's program stands to the one AMark was tested with, and
//! what the window says about it: the same rule and the same words for every agent.
//!
//! - The tested minor version (any patch release): runs.
//! - A newer one: runs only after a real check of what AMark uses of its protocol (Codex: the
//!   JSON schema its `app-server` generates; an ACP agent: the `initialize` answer, which states
//!   the protocol version and capabilities), and the chat and the agent picker say it is untested.
//! - An older one, one whose check fails, or one AMark cannot read: refused, with what to do.

use serde::Serialize;

/// The verdict on one version.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    Tested,
    /// Newer than tested: may run once its protocol check passed.
    Newer,
    /// Not run; the sentence says why and what to do.
    Refused(String),
}

/// `major.minor.patch` at the start of `text` or after a space or `/` ("codex-cli 0.172.0",
/// "amark/0.173.1 (macOS)", "0.72.0").
pub fn parse(text: &str) -> Option<(u64, u64, u64)> {
    text.split(|c: char| c.is_whitespace() || c == '/').find_map(|word| {
        let mut parts = word.split(['.', '-', '+']).map(|p| p.parse::<u64>().ok());
        Some((parts.next()??, parts.next()??, parts.next()??))
    })
}

pub fn judge(product: &str, found: &str, tested: &str) -> Verdict {
    let (Some(have), Some(want)) = (parse(found), parse(tested)) else {
        return Verdict::Refused(format!("AMark cannot tell which version of {product} this is, and was tested with {product} {tested}. Install {product} {tested}, or update AMark."));
    };
    match (have.0, have.1).cmp(&(want.0, want.1)) {
        std::cmp::Ordering::Equal => Verdict::Tested,
        std::cmp::Ordering::Greater => Verdict::Newer,
        std::cmp::Ordering::Less => Verdict::Refused(format!("{product} {} is older than the version AMark was tested with ({tested}). Update {product}.", plain(have))),
    }
}

fn plain(v: (u64, u64, u64)) -> String {
    format!("{}.{}.{}", v.0, v.1, v.2)
}

/// What the chat and the picker say about a newer version that passed its check.
pub fn untested(product: &str, found: &str, tested: &str) -> String {
    let found = parse(found).map(plain).unwrap_or_else(|| found.to_owned());
    format!("{product} {found} has not been tested with AMark (tested with {tested}). It passed AMark's check of the protocol, so chats run; if something does not work, install {product} {tested} or update AMark.")
}

/// A newer version whose protocol lacks what AMark uses.
pub fn incompatible(product: &str, found: &str, tested: &str, missing: &[String]) -> String {
    let found = parse(found).map(plain).unwrap_or_else(|| found.to_owned());
    let mut missing = missing.to_vec();
    missing.truncate(5);
    format!("{product} {found} has not been tested with AMark (tested with {tested}), and its protocol has changed where AMark needs it ({}). Install {product} {tested}, or update AMark.", missing.join(", "))
}

/// The version part of [`super::CliStatus`].
#[derive(Serialize, Debug, Clone, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VersionStatus {
    /// The version AMark was tested with (none: AMark does not check this agent's version).
    pub tested: Option<String>,
    /// Runs, but untested: the sentence to show.
    pub note: Option<String>,
    /// Does not run: the sentence to show.
    pub refused: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_rule_for_every_agent() {
        assert_eq!(parse("codex-cli 0.172.0"), Some((0, 172, 0)));
        assert_eq!(parse("amark/0.173.1 (Mac OS 26.2.0; arm64) iTerm"), Some((0, 173, 1)));
        assert_eq!(parse("0.72.0-nightly.20261201"), Some((0, 72, 0)));
        assert_eq!(parse("Gemini CLI"), None);
        assert_eq!(judge("Codex", "0.172.9", "0.172.0"), Verdict::Tested);
        assert_eq!(judge("Codex", "0.173.0", "0.172.0"), Verdict::Newer);
        assert_eq!(judge("Codex", "1.0.0", "0.172.0"), Verdict::Newer);
        let Verdict::Refused(old) = judge("Gemini CLI", "0.71.3", "0.72.0") else { panic!() };
        assert_eq!(old, "Gemini CLI 0.71.3 is older than the version AMark was tested with (0.72.0). Update Gemini CLI.");
        assert!(matches!(judge("Codex", "", "0.172.0"), Verdict::Refused(s) if s.contains("cannot tell which version")));
        assert!(untested("Codex", "codex-cli 0.173.0", "0.172.0").starts_with("Codex 0.173.0 has not been tested with AMark (tested with 0.172.0)."));
        assert!(incompatible("Codex", "0.180.0", "0.172.0", &["turn/steer".into()]).contains("(turn/steer)"));
    }
}
