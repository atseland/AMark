//! The citation footnote grammar (docs/PLAN.md "M5c Source trail"), the same one the editor writes
//! and parses (`src/features/sources/citations.ts`). The footnote definition is the only place a
//! citation lives:
//!
//! ```markdown
//! [^amark-3f2a9c1d]: [Release notes](https://example.org/notes), accessed 2026-12-02: “Version 1.0 shipped in March 2019.” <!-- amark-cite {"source":"src_0123456789abcdef"} -->
//! ```
//!
//! The editor writes exactly that form. Reading tolerates what people do to it by hand. Both
//! implementations are tested against `fixtures/citations.json`; change the three together.
//!
//! Grammar, as it is read:
//!  1. Definition line: `[^amark-<8 hex>]:` indented at most 3 spaces, optionally behind block quote
//!     markers. It does not count when its `[` is in front matter, code (fenced, indented or inline),
//!     a formula block, raw HTML or an HTML comment, as the Markdown parser reads the document.
//!  2. Continuation: following lines that are indented (4 spaces or a tab), also across blank lines,
//!     and lazy lines (not indented, no blank line before them) that start no other block. In a block
//!     quote the markers are taken off. The lines are trimmed and joined by one space. A definition
//!     longer than 64 Ki characters is no citation.
//!  3. Of all the footnote definitions of one label, as GFM matches labels (without case, so
//!     `[^AMARK-…]` and a Kelvin sign for the `k` are the same one), the first is the footnote,
//!     whatever it holds and wherever it is (a list item, another footnote); later ones never count.
//!     (A label with white space is no footnote label, so it takes nothing.)
//!  4. It is a citation only when that first one is a definition line as in rules 1 and 2, its label
//!     is written `amark-` and lowercase hex digits, and it holds an
//!     HTML comment `<!-- amark-cite {"source":"src_<16 lowercase hex>"} -->` (other keys allowed; the
//!     first such comment counts) that is neither code nor written with `\<`. Only the text in front of
//!     that comment is read, every other HTML comment in it as a space; what follows is the writer's.
//!  5. If that text starts with `[title](url "optional")` or `<scheme:url>`, that is the link.
//!  6. `accessed YYYY-MM-DD` (any case, `:` after `accessed` allowed) before the first quotation
//!     mark is the date.
//!  7. The quote runs from the first of `“ „ " «` after that to the last of `” “ " »` that no
//!     backslash escapes (an escaped one only when no other closes). It must not be empty.
//!     Title, link and date may be missing (read as empty strings).
//!  8. Title and quote are read as text: backslash escapes, character references (`&amp; &lt; &gt;
//!     &quot; &apos; &nbsp;` and numeric ones), autolinks and links; white space collapsed. The link
//!     destination has its escapes and character references read.
//!  9. Wherever rules 5 and 8 look for the `]` of a `[`, it is looked for in 8192 UTF-16 code units,
//!     both brackets included. A definition where it is not found there, with text left over, is no
//!     citation.
//!
//! Anything else, every footnote with another label included, is an ordinary footnote.

use pulldown_cmark::{Event, Options, Parser, Tag};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::ops::Range;
use std::sync::OnceLock;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Citation {
    /// Footnote label without `^`, e.g. `amark-3f2a9c1d`.
    pub label: String,
    pub source_id: String,
    pub quote: String,
    /// Empty when the footnote has no link.
    pub url: String,
    pub title: String,
    /// `YYYY-MM-DD`, or empty.
    pub accessed: String,
}

const MARKER: &str = "[^amark-";
/// Longest definition that is read, in UTF-16 code units (as the editor counts).
const MAX_DEFINITION: usize = 64 * 1024;
/// Links nested deeper than this inside a title or quote stay literal.
const MAX_NESTING: usize = 16;
/// Rule 9: how far the `]` of a `[` is looked for, in UTF-16 code units, both brackets included.
const MAX_BRACKET: usize = 8 * 1024;

macro_rules! pattern {
    ($name:ident, $re:expr) => {
        fn $name() -> &'static Regex {
            static RE: OnceLock<Regex> = OnceLock::new();
            RE.get_or_init(|| Regex::new($re).expect("a valid pattern"))
        }
    };
}

// The prefix in every spelling GFM takes for `amark` (rule 3): `(?i)` covers U+212A (Kelvin) for `k`.
pattern!(definition_line, r"^((?: {0,3}> ?)*) {0,3}(\[\^((?i:amark)-[0-9a-fA-F]{8})\]:)[ \t]*(.*)$");
// A footnote definition's start as GFM reads it: no white space in the label.
pattern!(footnote_label, r"\A\[\^([^\]\[ \t\r\n]+)\]:");
// `[^ x]:` and `[^x ]:`, which are not.
pattern!(padded_label, r"\[\^[^\]\[\r\n]*[ \t][^\]\[\r\n]*\]:");
pattern!(quote_prefix, r"^(?: {0,3}> ?)+");
// A line that ends the definition above it, when it is not indented.
pattern!(block_start, r"^ {0,3}(?:\[\^[^\]]+\]:|\[[^\]]+\]:|#{1,6}(?:\s|$)|>|```|~~~|<|\||(?:[-*+]|[0-9]{1,9}[.)])\s|(?:-[ \t]*){3,}$|(?:\*[ \t]*){3,}$|(?:_[ \t]*){3,}$|=+[ \t]*$)");
pattern!(front_matter, r"\A\x{FEFF}?---[ \t]*\r?\n(?:(?s:.)*?\r?\n)?(?:---|\.\.\.)[ \t]*(?:\r?\n|\z)");
pattern!(cite_comment, r"(?s)\A<!--\s*amark-cite\s+(\{.*\})\s*-->\z");
pattern!(autolink, r"\A<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*)>");
pattern!(access_date, r"(?i-u:\baccessed\b)[ \t]*:?[ \t]*([0-9]{4}-[0-9]{2}-[0-9]{2})");

/// Is `id` the id of a source (`src_` and 16 lowercase hex digits)?
pub fn valid_source_id(id: &str) -> bool {
    id.strip_prefix("src_").is_some_and(|h| h.len() == 16 && h.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

// ---- reading Markdown text back ----

/// Does an odd number of backslashes stand in front of byte `at`?
fn escaped_at(s: &str, at: usize) -> bool {
    s.as_bytes()[..at].iter().rev().take_while(|b| **b == b'\\').count() % 2 == 1
}

/// The character reference at the start of `s` (an `&`), and how many bytes it takes.
fn reference(s: &str) -> Option<(char, usize)> {
    let end = s.bytes().take(12).position(|b| b == b';')?;
    let name = s.get(1..end)?;
    let c = match name {
        "amp" => '&',
        "lt" => '<',
        "gt" => '>',
        "quot" => '"',
        "apos" => '\'',
        "nbsp" => '\u{A0}',
        _ => {
            let digits = name.strip_prefix('#')?;
            let (digits, radix, most) = match digits.strip_prefix(['x', 'X']) {
                Some(h) => (h, 16, 6),
                None => (digits, 10, 7),
            };
            if digits.is_empty() || digits.len() > most || !digits.chars().all(|c| c.is_digit(radix)) {
                return None;
            }
            char::from_u32(u32::from_str_radix(digits, radix).ok()?).filter(|c| *c != '\0')?
        }
    };
    Some((c, end + 1))
}

/// Where the `]` of a `[` is.
enum Bracket {
    /// At this byte.
    At(usize),
    /// The text ends without one.
    Open,
    /// The limit of rule 9 is reached first.
    TooLong,
}

/// The `]` matching the `[` at the start of `s` (escapes and nesting honoured).
fn closing_bracket(s: &str) -> Bracket {
    let (mut depth, mut units) = (0usize, 0);
    let mut skip = false;
    for (i, c) in s.char_indices() {
        if units >= MAX_BRACKET {
            return Bracket::TooLong;
        }
        units += c.len_utf16();
        if std::mem::take(&mut skip) {
            continue;
        }
        match c {
            '\\' => skip = true,
            '[' => depth += 1,
            ']' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return Bracket::At(i);
                }
            }
            _ => {}
        }
    }
    if units > MAX_BRACKET {
        Bracket::TooLong
    } else {
        Bracket::Open
    }
}

/// Appends the next character of a destination (an escape or a character reference counts as one)
/// and returns the bytes read.
fn take(s: &str, out: &mut String) -> usize {
    let mut chars = s.chars();
    let Some(c) = chars.next() else { return 0 };
    if c == '\\' {
        if let Some(p) = chars.next().filter(char::is_ascii_punctuation) {
            out.push(p);
            return 2;
        }
    }
    if c == '&' {
        if let Some((decoded, used)) = reference(s) {
            out.push(decoded);
            return used;
        }
    }
    out.push(c);
    c.len_utf8()
}

/// A link destination (and optional title) starting at the `(` at the start of `s`: the address as
/// written out and the bytes read up to and including the `)`.
fn destination(s: &str) -> Option<(String, usize)> {
    let bytes = s.as_bytes();
    let blank = |i: &mut usize| {
        while matches!(bytes.get(*i), Some(b' ' | b'\t')) {
            *i += 1;
        }
    };
    if bytes.first() != Some(&b'(') {
        return None;
    }
    let mut i = 1;
    blank(&mut i);
    let mut url = String::new();
    if bytes.get(i) == Some(&b'<') {
        i += 1;
        while i < s.len() && bytes[i] != b'>' {
            i += take(&s[i..], &mut url);
        }
        if bytes.get(i) != Some(&b'>') {
            return None;
        }
        i += 1;
    } else {
        let mut depth = 0usize;
        while i < s.len() {
            match bytes[i] {
                b' ' | b'\t' => break,
                b'(' => depth += 1,
                b')' if depth == 0 => break,
                b')' => depth -= 1,
                _ => {}
            }
            i += take(&s[i..], &mut url);
        }
    }
    blank(&mut i);
    if let Some(&q @ (b'"' | b'\'')) = bytes.get(i) {
        i += 1;
        while i < s.len() && bytes[i] != q {
            i += if bytes[i] == b'\\' { 2 } else { 1 };
        }
        i += 1;
        blank(&mut i);
    }
    (bytes.get(i) == Some(&b')')).then(|| (url, i + 1))
}

/// Inline Markdown as plain text: escapes, character references, autolinks and links. `None`: rule 9.
fn unescape(s: &str) -> Option<String> {
    unescape_nested(s, 0)
}

fn unescape_nested(s: &str, nesting: usize) -> Option<String> {
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while let Some(c) = s[i..].chars().next() {
        let here = &s[i..];
        match c {
            '\\' => {
                if let Some(p) = here[1..].chars().next().filter(char::is_ascii_punctuation) {
                    out.push(p);
                    i += 2;
                    continue;
                }
            }
            '<' => {
                if let Some(m) = autolink().captures(here) {
                    out.push_str(&m[1]);
                    i += m[0].len();
                    continue;
                }
            }
            '[' if nesting < MAX_NESTING => match closing_bracket(here) {
                Bracket::At(close) => {
                    if let Some((_, used)) = destination(&here[close + 1..]) {
                        out.push_str(&unescape_nested(&here[1..close], nesting + 1)?);
                        i += close + 1 + used;
                        continue;
                    }
                }
                Bracket::Open => {}
                Bracket::TooLong => return None,
            },
            '&' => {
                if let Some((decoded, used)) = reference(here) {
                    out.push(decoded);
                    i += used;
                    continue;
                }
            }
            _ => {}
        }
        out.push(c);
        i += c.len_utf8();
    }
    Some(out)
}

/// One line: every run of white space (as the editor's JavaScript counts it) is one space.
fn collapse(s: &str) -> String {
    s.split(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{FEFF}').filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ")
}

// ---- one definition ----

/// The `source` of an `amark-cite` comment; `None` when `comment` is not one.
fn cited_source(comment: &str) -> Option<String> {
    let m = cite_comment().captures(comment)?;
    let json: serde_json::Value = serde_json::from_str(&m[1]).ok()?;
    json.get("source")?.as_str().filter(|s| valid_source_id(s)).map(str::to_owned)
}

/// The text in front of the first `amark-cite` comment (other comments as spaces) and its source.
fn up_to_citation(body: &str, in_code: &dyn Fn(usize) -> bool) -> Option<(String, String)> {
    let mut text = String::new();
    let (mut copied, mut from) = (0, 0);
    while let Some(at) = body[from..].find("<!--").map(|i| from + i) {
        if in_code(at) || escaped_at(body, at) {
            from = at + 4;
            continue;
        }
        let end = at + 4 + body[at + 4..].find("-->")? + 3;
        text.push_str(&body[copied..at]);
        if let Some(source) = cited_source(&body[at..end]) {
            return Some((text, source));
        }
        text.push(' ');
        copied = end;
        from = end;
    }
    None
}

/// Rules 4 to 9: the fields of a definition whose continuation lines are joined. `in_code` says
/// whether a byte position of `body` is code in the document.
fn parse_definition(label: &str, body: &str, in_code: &dyn Fn(usize) -> bool) -> Option<Citation> {
    let (read, source_id) = up_to_citation(body, in_code)?;
    let mut rest = read.trim();
    let (mut title, mut url) = (String::new(), String::new());
    if rest.starts_with('[') {
        match closing_bracket(rest) {
            Bracket::At(close) => {
                if let Some((address, used)) = destination(&rest[close + 1..]) {
                    title = collapse(&unescape(&rest[1..close])?);
                    url = address;
                    rest = &rest[close + 1 + used..];
                }
            }
            Bracket::Open => {}
            Bracket::TooLong => return None,
        }
    } else if let Some(m) = autolink().captures(rest) {
        url = m[1].to_owned();
        rest = &rest[m[0].len()..];
    }
    let opening = |c: char| matches!(c, '\u{201C}' | '\u{201E}' | '"' | '\u{AB}');
    let mut accessed = String::new();
    if let Some(m) = access_date().captures(rest) {
        let all = m.get(0)?;
        if rest.find(opening).map_or(true, |mark| all.start() < mark) {
            accessed = m[1].to_owned();
            rest = &rest[all.end()..];
        }
    }
    let open = rest.find(opening)?;
    let first = open + rest[open..].chars().next()?.len_utf8();
    let closing = |(_, c): &(usize, char)| matches!(c, '\u{201D}' | '\u{201C}' | '"' | '\u{BB}');
    let mut marks = rest[first..].char_indices().rev().filter(closing).map(|(i, _)| first + i).peekable();
    // An escaped mark closes only when no other does (an editor that escaped the straight quotes).
    let last_escaped = marks.peek().copied();
    let close = marks.find(|i| !escaped_at(rest, *i)).or(last_escaped)?;
    let mut inner = &rest[first..close];
    if escaped_at(rest, close) {
        inner = inner.strip_suffix('\\').unwrap_or(inner);
    }
    let quote = collapse(&unescape(inner)?);
    if quote.is_empty() {
        return None;
    }
    Some(Citation { label: label.to_owned(), source_id, quote, url, title, accessed })
}

// ---- where citations may be ----

/// Byte ranges, sorted and apart, with a lookup by position.
#[derive(Default)]
struct Ranges(Vec<Range<usize>>);

impl Ranges {
    fn of(mut list: Vec<Range<usize>>) -> Ranges {
        list.sort_by_key(|r| r.start);
        let mut out: Vec<Range<usize>> = Vec::with_capacity(list.len());
        for r in list {
            match out.last_mut() {
                Some(last) if r.start < last.end => last.end = last.end.max(r.end),
                _ => out.push(r),
            }
        }
        Ranges(out)
    }

    fn holds(&self, pos: usize) -> bool {
        let n = self.0.partition_point(|r| r.start <= pos);
        n > 0 && pos < self.0[n - 1].end
    }
}

/// A footnote label as GFM matches labels.
fn label_key(label: &str) -> String {
    label.split([' ', '\t', '\r', '\n']).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ").to_lowercase().to_uppercase().to_lowercase()
}

/// What the Markdown parser reads in a document.
struct Mask {
    code: Ranges,
    /// No Markdown text at all: code, raw HTML, formulas.
    opaque: Ranges,
    /// By [`label_key`]: where the first footnote definition of a label starts, wherever it is.
    owners: HashMap<String, usize>,
}

fn mask(body: &str, lines: &[(usize, &str)]) -> Mask {
    let options = Options::ENABLE_FOOTNOTES | Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS | Options::ENABLE_MATH;
    let (mut code, mut html, mut definitions) = (Vec::new(), Vec::new(), Vec::new());
    // This parser also takes `[^ x]:` for a footnote definition and reads the lines below as its
    // content; GFM and the editor do not. Without the `^` (same length) it reads them as the editor.
    let read = padded_label().replace_all(body, |m: &regex::Captures| m[0].replacen('^', "_", 1));
    for (event, range) in Parser::new_ext(&read, options).into_offset_iter() {
        match event {
            Event::Start(Tag::FootnoteDefinition(_)) => definitions.extend(read[range.clone()].find("[^").map(|i| range.start + i)),
            Event::Code(_) | Event::Start(Tag::CodeBlock(_)) => code.push(range),
            Event::Start(Tag::HtmlBlock) | Event::Html(_) | Event::InlineHtml(_) => html.push(range),
            _ => {}
        }
    }
    let (code, html) = (Ranges::of(code), Ranges::of(html));
    let mut opaque: Vec<Range<usize>> = code.0.iter().chain(&html.0).cloned().collect();
    // A `$$` block is a block for the editor's parser (a footnote definition cannot interrupt it);
    // this one reads formulas inside paragraphs only.
    let mut block: Option<(usize, usize)> = None;
    for &(from, line) in lines {
        let t = line.trim_start_matches(' ');
        let dollars = t.len() - t.trim_start_matches('$').len();
        if line.len() - t.len() > 3 || dollars < 2 {
            continue;
        }
        match block {
            Some((start, n)) if dollars >= n && t[dollars..].trim().is_empty() => {
                opaque.push(start..from + line.len());
                block = None;
            }
            None if !t[dollars..].contains('$') && !code.holds(from) && !html.holds(from) => block = Some((from, dollars)),
            _ => {}
        }
    }
    if let Some((start, _)) = block {
        opaque.push(start..body.len());
    }
    let opaque = Ranges::of(opaque);
    let mut owners = HashMap::new();
    for at in definitions.into_iter().filter(|at| !opaque.holds(*at)) {
        if let Some(m) = footnote_label().captures(&body[at..]) {
            let first = owners.entry(label_key(&m[1])).or_insert(at);
            *first = (*first).min(at);
        }
    }
    Mask { code, opaque, owners }
}

/// The lines of `body` with where they start, line breaks taken off.
fn lines_of(body: &str) -> Vec<(usize, &str)> {
    let mut at = 0;
    body.split_inclusive('\n')
        .map(|l| {
            let from = at;
            at += l.len();
            let l = l.strip_suffix('\n').unwrap_or(l);
            (from, l.strip_suffix('\r').unwrap_or(l))
        })
        .collect()
}

/// A definition's lines joined, remembering where each piece came from.
#[derive(Default)]
struct Joined {
    text: String,
    units: usize,
    /// `(start in text, start in the document body)`.
    segments: Vec<(usize, usize)>,
}

impl Joined {
    /// Adds `piece`, the end of the line `line` that starts at `from`, trimmed.
    fn add(&mut self, from: usize, line: &str, piece: &str) {
        if self.units > MAX_DEFINITION {
            return;
        }
        if !self.segments.is_empty() {
            self.text.push(' ');
            self.units += 1;
        }
        self.segments.push((self.text.len(), from + line.len() - piece.trim_start().len()));
        self.units += piece.trim().chars().map(char::len_utf16).sum::<usize>();
        self.text.push_str(piece.trim());
    }

    fn source_position(&self, pos: usize) -> usize {
        let n = self.segments.partition_point(|s| s.0 <= pos);
        self.segments.get(n.saturating_sub(1)).map_or(0, |s| s.1 + pos - s.0)
    }
}

/// Rule 2: the definition that starts on line `i` with the text `first`.
fn join(lines: &[(usize, &str)], i: usize, quoted: bool, first: &str) -> Joined {
    let mut out = Joined::default();
    out.add(lines[i].0, lines[i].1, first);
    let mut blank = false;
    for &(from, line) in &lines[i + 1..] {
        let mut t = line;
        if quoted {
            match quote_prefix().find(t) {
                Some(p) => t = &t[p.end()..],
                None if blank || t.trim().is_empty() => break,
                None => {}
            }
        }
        if t.trim().is_empty() {
            blank = true;
            continue;
        }
        let indented = t.starts_with("    ") || t.starts_with('\t');
        let ends = if blank { !indented } else { !indented && block_start().is_match(t) };
        if ends || out.units > MAX_DEFINITION {
            break;
        }
        blank = false;
        out.add(from, line, t);
    }
    out
}

/// Every citation of a document, in the order of the definitions.
pub fn parse(markdown: &str) -> Vec<Citation> {
    if !markdown.contains(MARKER) {
        return Vec::new();
    }
    let front = front_matter().find(markdown).map_or_else(|| if markdown.starts_with('\u{FEFF}') { '\u{FEFF}'.len_utf8() } else { 0 }, |m| m.end());
    let body = &markdown[front..];
    let lines = lines_of(body);
    let Mask { code, opaque, owners } = mask(body, &lines);
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for (i, &(from, line)) in lines.iter().enumerate() {
        if !line.contains("[^") {
            continue;
        }
        let Some(m) = definition_line().captures(line) else { continue };
        let (Some(quote), Some(token), Some(label), Some(first)) = (m.get(1), m.get(2), m.get(3), m.get(4)) else { continue };
        if opaque.holds(from + token.start()) {
            continue;
        }
        let label = label.as_str();
        // Rule 3: the first definition of a label is the footnote, whatever it holds and however it
        // is spelled; one the parser reads in front of this line takes the label too.
        let key = label_key(label);
        let taken = owners.get(&key).is_some_and(|at| *at < from + token.start());
        if !seen.insert(key.clone()) || taken || label != key {
            continue;
        }
        let joined = join(&lines, i, !quote.as_str().is_empty(), first.as_str());
        if joined.units > MAX_DEFINITION {
            continue;
        }
        out.extend(parse_definition(label, &joined.text, &|pos| code.holds(joined.source_position(pos))));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    const FIXTURES: &str = include_str!("../fixtures/citations.json");

    #[derive(Deserialize)]
    struct Case {
        name: String,
        markdown: String,
        citations: Vec<Citation>,
    }

    #[test]
    fn the_shared_fixtures_parse_as_written() {
        let cases: Vec<Case> = serde_json::from_str(FIXTURES).unwrap();
        assert!(cases.len() >= 50);
        for c in cases {
            assert_eq!(parse(&c.markdown), c.citations, "{}", c.name);
        }
    }

    #[test]
    fn source_ids() {
        assert!(valid_source_id("src_0123456789abcdef"));
        for bad in ["src_0123456789abcde", "src_0123456789abcdeff", "src_0123456789ABCDEF", "SRC_0123456789abcdef", "src_../../../../etc", "0123456789abcdef", ""] {
            assert!(!valid_source_id(bad), "{bad}");
        }
    }

    #[test]
    fn character_references_and_escapes() {
        assert_eq!(unescape(r"a \* b \\ c \d &amp; &#x41;&#66; &unknown; & &#0; &#xD800; &#x; \").unwrap(), "a * b \\ c \\d & AB &unknown; & &#0; &#xD800; &#x; \\");
        assert_eq!(unescape("[a [b](u) c](<v w> \"t\") <https://x.test/> [d] \u{E9}&\u{E9};").unwrap(), "a b c https://x.test/ [d] \u{E9}&\u{E9};");
    }

    #[test]
    fn hostile_input_stays_cheap() {
        let cite = "<!-- amark-cite {\"source\":\"src_0123456789abcdef\"} -->";
        for filler in ["[", "[a](", "[[a](b)](", "<!-- amark-cite {", "\\", "&", "\u{201C}"] {
            let doc = format!("[^amark-00000000]: {} \u{201C}q\u{201D} {cite}\n", filler.repeat(60_000 / filler.len()));
            let _ = parse(&doc);
        }
        let nested = format!("[^amark-00000000]: \u{201C}{}x{}\u{201D} {cite}\n", "[".repeat(1_000), "](u)".repeat(1_000));
        assert_eq!(parse(&nested).len(), 1);
        // Past the limit of rule 9.
        let nested = format!("[^amark-00000000]: \u{201C}{}x{}\u{201D} {cite}\n", "[".repeat(3_000), "](u)".repeat(3_000));
        assert!(parse(&nested).is_empty());
        let long = format!("[^amark-00000000]: \u{201C}{}\u{201D} {cite}\n", "x".repeat(MAX_DEFINITION));
        assert!(parse(&long).is_empty());
    }

    /// Writes a citation the way the plan shows it, escaping what Markdown would read otherwise.
    fn write(c: &Citation) -> String {
        let esc = |s: &str| s.chars().flat_map(|ch| if ch.is_ascii_punctuation() { vec!['\\', ch] } else { vec![ch] }).collect::<String>();
        format!("[^{}]: [{}](<{}>), accessed {}: \u{201C}{}\u{201D} <!-- amark-cite {{\"source\":\"{}\"}} -->", c.label, esc(&c.title), c.url, c.accessed, esc(&c.quote), c.source_id)
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(500))]

        #[test]
        fn a_written_citation_is_read_back(label in "amark-[0-9a-f]{8}", id in "src_[0-9a-f]{16}", title in "[^\\r\\n]{0,40}", quote in "[^\\s\\\\]([^\\r\\n]{0,60}[^\\s\\\\])?", path in "[a-z0-9/._-]{0,20}") {
            let c = Citation { label, source_id: id, quote: collapse(&quote), url: format!("https://example.org/{path}"), title: collapse(&title), accessed: "2026-12-02".into() };
            prop_assume!(!c.quote.is_empty() && !c.title.contains("amark-cite") && !c.quote.contains("amark-cite"));
            let doc = format!("Text.[^{0}]\n\n{1}\n", c.label, write(&c));
            prop_assert_eq!(parse(&doc), vec![c]);
        }

        #[test]
        fn never_panics(s in "(\\[\\^amark-0000000[0-9]\\]: |```|~~~|    |\\[t\\]\\(u\\)|, accessed 2026-01-01: |\u{201C}|\u{201D}|<!-- amark-cite |\\{\"source\":\"src_0000000000000000\"\\}| -->|\n|\\\\|&|;|#){0,30}") {
            let _ = parse(&s);
        }
    }
}
