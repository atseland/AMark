//! AMark comment markers (`<!--amark: ...-->anchor<!--amark-end-->`, see [`crate::marker_grammar`])
//! for `amark check` on `comment` files: a comment-only change must leave the text unchanged once
//! the markers are removed.

use crate::marker_grammar::{comment, comment_end};

/// The text without comment markers. Only when every comment is closed (as many end markers as
/// open markers) are they removed; an unbalanced file is returned unchanged, so a half marker can
/// not be used to hide an edit.
pub fn strip_comment_markers(text: &str) -> String {
    let opens = comment().captures_iter(text).filter(|m| m.get(1).is_none()).count();
    let ends = comment_end().find_iter(text).count();
    if opens != ends {
        return text.to_owned();
    }
    comment_end().replace_all(&comment().replace_all(text, ""), "").into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_comments_and_replies() {
        let t = "Hello <!--amark: {\"author\":\"A\",\"time\":\"t\"}@@note-->world<!--amark-end--> and <!--amark: anon-->x<!--amark-reply: {\"author\":\"B\"}@@yes-->y<!--amark-end-->.\n";
        assert_eq!(strip_comment_markers(t), "Hello world and xy.\n");
        assert_eq!(strip_comment_markers("plain <!-- html comment -->"), "plain <!-- html comment -->");
    }

    #[test]
    fn unbalanced_markers_are_content() {
        let t = "a <!--amark: dangling-->b";
        assert_eq!(strip_comment_markers(t), t);
    }

    #[test]
    fn the_shared_fixtures_strip_as_written() {
        for c in crate::marker_grammar::tests::cases() {
            assert_eq!(strip_comment_markers(&c.markdown), c.stripped, "{}", c.name);
        }
    }
}
