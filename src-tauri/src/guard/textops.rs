//! The text edits of `edit_document` in Rust (mirror of `src/bridge/textOps.ts`), used by
//! `propose_edit` so a proposal can be built without the app (CLI, stdio MCP).

pub fn line_count(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }
    let n = text.split('\n').count();
    if text.ends_with('\n') {
        n - 1
    } else {
        n
    }
}

fn line_of_offset(text: &str, offset: usize) -> usize {
    1 + text.as_bytes()[..offset.min(text.len())].iter().filter(|b| **b == b'\n').count()
}

/// Replace `old` by `new`; `old` must occur exactly once unless `all`.
pub fn replace_string(text: &str, old: &str, new: &str, all: bool) -> Result<String, String> {
    if old.is_empty() {
        return Err("old_string must not be empty.".into());
    }
    if old == new {
        return Err("old_string and new_string are identical; nothing to change.".into());
    }
    let positions: Vec<usize> = text.match_indices(old).map(|(i, _)| i).collect();
    if positions.is_empty() {
        return Err("old_string was not found in the file. It must match exactly, including whitespace and Markdown characters. Read the file again and copy the text from there.".into());
    }
    if positions.len() > 1 && !all {
        let lines: Vec<String> = positions.iter().take(6).map(|p| line_of_offset(text, *p).to_string()).collect();
        return Err(format!(
            "old_string occurs {} times (lines {}{}). Include more surrounding text to make it unique, or set replace_all to true.",
            positions.len(),
            lines.join(", "),
            if positions.len() > 6 { ", ..." } else { "" }
        ));
    }
    Ok(if all { text.replace(old, new) } else { format!("{}{}{}", &text[..positions[0]], new, &text[positions[0] + old.len()..]) })
}

/// Replace lines `start..=end` (1-based) by `new_text`; `end == start - 1` inserts before `start`.
pub fn replace_lines(text: &str, start: i64, end: i64, new_text: &str) -> Result<String, String> {
    let total = line_count(text) as i64;
    if start < 1 || start > total + 1 {
        return Err(format!("start_line {start} is outside the file (1..{}).", total + 1));
    }
    if end < start - 1 || end > total {
        return Err(format!("end_line {end} must be between {} and {total}.", start - 1));
    }
    let trailing = text.ends_with('\n') || text.is_empty();
    let mut lines: Vec<&str> = if text.is_empty() { vec![] } else { text.split('\n').take(total as usize).collect() };
    let repl_src = new_text.strip_suffix('\n').unwrap_or(new_text);
    let replacement: Vec<&str> = if new_text.is_empty() { vec![] } else { repl_src.split('\n').collect() };
    lines.splice((start - 1) as usize..end as usize, replacement);
    let joined = lines.join("\n");
    Ok(format!("{joined}{}", if trailing && !lines.is_empty() { "\n" } else { "" }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replace_string_cases() {
        assert_eq!(replace_string("a b c", "b", "X", false).unwrap(), "a X c");
        assert!(replace_string("a b b", "b", "X", false).unwrap_err().contains("2 times"));
        assert_eq!(replace_string("a b b", "b", "X", true).unwrap(), "a X X");
        assert!(replace_string("a", "z", "y", false).unwrap_err().contains("not found"));
        assert!(replace_string("a", "", "y", false).is_err());
        assert!(replace_string("a", "a", "a", false).is_err());
    }

    #[test]
    fn replace_lines_cases() {
        let t = "one\ntwo\nthree\n";
        assert_eq!(replace_lines(t, 2, 2, "TWO").unwrap(), "one\nTWO\nthree\n");
        assert_eq!(replace_lines(t, 2, 1, "new").unwrap(), "one\nnew\ntwo\nthree\n");
        assert_eq!(replace_lines(t, 1, 3, "").unwrap(), "");
        assert_eq!(replace_lines(t, 4, 3, "four").unwrap(), "one\ntwo\nthree\nfour\n");
        assert!(replace_lines(t, 5, 5, "x").is_err());
        assert!(replace_lines(t, 2, 9, "x").is_err());
        assert_eq!(replace_lines("", 1, 0, "a").unwrap(), "a\n");
        assert_eq!(line_count("a\nb\n"), 2);
        assert_eq!(line_count("a\nb"), 2);
        assert_eq!(line_count(""), 0);
    }
}
