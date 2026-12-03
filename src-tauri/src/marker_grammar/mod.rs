//! The names of the in-file comment and change markers: the one place on the Rust side that knows
//! their prefix (used by `guard` and `export`; the TypeScript side:
//! `src/features/comments/markerGrammar.ts`, the export filter: `export/lua/amark_markers.lua`; all
//! are tested against `fixtures/markers.json`).
//!
//! The citation comment `<!-- amark-cite {...} -->` is not a marker, with or without the space:
//! every pattern names what may follow [`PREFIX`].

use regex::Regex;
use std::sync::OnceLock;

pub const PREFIX: &str = "amark";

/// A pattern for `<!--` and the prefix, followed by `rest`.
fn marker(rest: &str) -> String {
    format!("<!--{PREFIX}(?:{rest})")
}

macro_rules! pattern {
    ($(#[$doc:meta])* $name:ident, $rest:expr) => {
        $(#[$doc])*
        pub fn $name() -> &'static Regex {
            static RE: OnceLock<Regex> = OnceLock::new();
            RE.get_or_init(|| Regex::new(&marker($rest)).expect("a valid pattern"))
        }
    };
}

pattern!(
    /// A comment's opening or reply marker; group 1 matches for a reply.
    comment, r"(-reply)?:[^\n]*?-->"
);
pattern!(
    /// The marker that ends a commented span.
    comment_end, r"-end-->"
);
pattern!(
    /// Any comment or tracked-change marker.
    any, r"(?:-reply)?:[^\n]*?-->|-end-->|-(?:ins|del)(?:[: \t][^\n]*?)?-->|-end-(?:ins|del)-->"
);

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde::Deserialize;

    /// The cases the TypeScript side is tested against too.
    #[derive(Deserialize)]
    pub(crate) struct Case {
        pub name: String,
        pub markdown: String,
        pub markers: Vec<String>,
        pub comments: Vec<serde_json::Value>,
        pub stripped: String,
    }

    pub(crate) fn cases() -> Vec<Case> {
        serde_json::from_str(include_str!("fixtures/markers.json")).unwrap()
    }

    #[test]
    fn the_shared_fixtures_are_recognised_as_written() {
        let cases = cases();
        assert!(cases.len() >= 15);
        for c in cases {
            let found: Vec<&str> = any().find_iter(&c.markdown).map(|m| m.as_str()).collect();
            assert_eq!(found, c.markers, "{}", c.name);
            let ends = comment_end().find_iter(&c.markdown).count();
            let opens = comment().captures_iter(&c.markdown).filter(|m| m.get(1).is_none()).count();
            if !c.comments.is_empty() {
                assert_eq!((opens, ends), (c.comments.len(), c.comments.len()), "{}", c.name);
            }
        }
    }
}
