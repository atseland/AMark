//! The quote check: is this text, quoted exactly, in the captured page? Deterministic, no model.
//!
//! Both sides go through the same normalisation, so differences that do not change what was said
//! do not matter:
//! * invisible characters (soft hyphen, zero-width characters, direction marks) are dropped;
//! * quotation marks, apostrophes, dashes and the ellipsis are unified;
//! * Unicode NFKC (ligatures, full-width forms, composed and decomposed accents);
//! * case is folded as Unicode's default full case folding says (`ß` is `ss`, `ς` is `σ`; the
//!   dotless `ı` stays a letter of its own);
//! * every run of white space (line breaks included) is one space, and the ends are trimmed.
//!
//! A match is reported as a range of the **original** text in UTF-16 code units (what the webview
//! indexes strings by). It starts and ends where the original can be cut: never inside what one
//! original character (or a character with its accents) turned into, so that the range, normalised,
//! is the quote and nothing more.

use caseless::Caseless;
use serde::{Deserialize, Serialize};
use unicode_normalization::char::canonical_combining_class;
use unicode_normalization::{is_nfc_quick, IsNormalized, UnicodeNormalization};

/// A quote with fewer normalised characters than this proves nothing.
pub const MIN_QUOTE_CHARS: usize = 12;
/// Longest quote that is checked (in bytes): a quote, not a copy of the page.
pub const MAX_QUOTE_BYTES: usize = 20_000;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum QuoteStatus {
    Found,
    Missing,
    TooShort,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct QuoteCheck {
    pub status: QuoteStatus,
    /// UTF-16 offsets of the match in the original text (end exclusive) when `found`.
    pub start: Option<u32>,
    pub end: Option<u32>,
}

impl QuoteCheck {
    fn without_range(status: QuoteStatus) -> QuoteCheck {
        QuoteCheck { status, start: None, end: None }
    }

    pub fn found(&self) -> bool {
        self.status == QuoteStatus::Found
    }
}

/// A normalised text, with for each of its characters the range of the original it came from.
#[derive(Debug, Default)]
pub struct Normalized {
    pub text: String,
    /// Parallel to `text.chars()`: UTF-16 `(start, end)` in the original.
    spans: Vec<(u32, u32)>,
}

impl Normalized {
    /// Length in characters.
    pub fn len(&self) -> usize {
        self.spans.len()
    }

    /// The original range of the first occurrence of the (normalised) `needle` that starts and
    /// ends where the original can be cut.
    fn find(&self, needle: &Normalized) -> Option<(u32, u32)> {
        if needle.spans.is_empty() {
            return None;
        }
        let bytes = self.text.as_bytes();
        let first = self.text.find(&needle.text)?;
        // Characters in front of byte `counted`; the candidates only move forward.
        let (mut counted, mut chars) = (0, 0);
        let mut whole = |at: usize| -> Option<(u32, u32)> {
            chars += self.text.get(counted..at)?.chars().count();
            counted = at;
            let (from, to) = (chars, chars + needle.len() - 1);
            let (start, end) = (self.spans.get(from)?.0, self.spans.get(to)?.1);
            // The neighbour on each side, a collapsed space aside (it is trimmed off a quote), must
            // come from other characters of the original.
            let before = from.checked_sub(if at > 0 && bytes[at - 1] == b' ' { 2 } else { 1 });
            let after = to + if bytes.get(at + needle.text.len()) == Some(&b' ') { 2 } else { 1 };
            let cut_before = before.and_then(|i| self.spans.get(i)).map_or(true, |s| s.1 <= start);
            let cut_after = self.spans.get(after).map_or(true, |s| s.0 >= end);
            (cut_before && cut_after).then_some((start, end))
        };
        whole(first).or_else(|| occurrences(&bytes[first + 1..], needle.text.as_bytes()).find_map(|at| whole(first + 1 + at)))
    }
}

/// Every position of `needle` (not empty) in `text`, overlapping ones included, in linear time
/// (Knuth-Morris-Pratt): a page can hold very many places that almost count.
fn occurrences<'a>(text: &'a [u8], needle: &'a [u8]) -> impl Iterator<Item = usize> + 'a {
    let mut back = vec![0usize; needle.len()];
    let mut k = 0;
    for i in 1..needle.len() {
        while k > 0 && needle[i] != needle[k] {
            k = back[k - 1];
        }
        k += usize::from(needle[i] == needle[k]);
        back[i] = k;
    }
    let mut matched = 0;
    text.iter().enumerate().filter_map(move |(i, &b)| {
        while matched > 0 && b != needle[matched] {
            matched = back[matched - 1];
        }
        matched += usize::from(b == needle[matched]);
        if matched < needle.len() {
            return None;
        }
        matched = back[matched - 1];
        Some(i + 1 - needle.len())
    })
}

/// Characters that are not seen and must not keep two equal texts apart.
fn is_invisible(c: char) -> bool {
    matches!(c,
        '\u{00AD}' | '\u{034F}' | '\u{061C}' | '\u{180E}' | '\u{FEFF}'
        | '\u{200B}'..='\u{200F}'
        | '\u{202A}'..='\u{202E}'
        | '\u{2060}'..='\u{2064}'
        | '\u{2066}'..='\u{206F}'
        | '\u{FE00}'..='\u{FE0F}')
}

/// Quotation marks, apostrophes, dashes and ellipses in their one spelling. Applied before NFKC
/// (which would take `´` apart into a space and an accent) and again after it (full-width forms).
fn unify(c: char) -> char {
    match c {
        '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}' | '\u{2032}' | '\u{2035}' | '\u{2039}' | '\u{203A}' | '\u{00B4}' | '`' | '\u{02B9}' | '\u{02BB}' | '\u{02BC}' | '\u{02C8}' | '\u{FF07}' | '\u{A78C}' => '\'',
        '\u{201C}' | '\u{201D}' | '\u{201E}' | '\u{201F}' | '\u{2033}' | '\u{2036}' | '\u{00AB}' | '\u{00BB}' | '\u{FF02}' | '\u{301D}' | '\u{301E}' | '\u{02BA}' => '"',
        '\u{2010}'..='\u{2015}' | '\u{2212}' | '\u{2043}' | '\u{FE58}' | '\u{FE63}' | '\u{FF0D}' | '\u{2E3A}' | '\u{2E3B}' | '\u{058A}' => '-',
        '\u{22EF}' => '\u{2026}',
        other => other,
    }
}

/// May the text be cut before `c` without changing what NFKC makes of the two halves? True when
/// `c`'s decomposition starts with a character that never combines with the one before it.
fn starts_segment(c: char) -> bool {
    let first = std::iter::once(c).nfkd().next().unwrap_or(c);
    canonical_combining_class(first) == 0 && is_nfc_quick(std::iter::once(first)) == IsNormalized::Yes
}

#[derive(Default)]
struct Builder {
    out: Normalized,
    /// White space seen since the last character written: its original range.
    space: Option<(u32, u32)>,
}

impl Builder {
    fn push(&mut self, c: char, span: (u32, u32)) {
        if c.is_whitespace() {
            self.space = Some(self.space.map_or(span, |s| (s.0, span.1)));
            return;
        }
        if let Some(s) = self.space.take() {
            if !self.out.spans.is_empty() {
                self.out.text.push(' ');
                self.out.spans.push(s);
            }
        }
        self.out.text.push(c);
        self.out.spans.push(span);
    }

    /// Normalises one segment (a base character with what combines with it).
    fn segment(&mut self, seg: &str, span: (u32, u32)) {
        if let (true, Some(b)) = (seg.len() == 1, seg.bytes().next()) {
            // Plain ASCII (nearly all of most pages): nothing to compose.
            self.push(unify(b.to_ascii_lowercase() as char), span);
            return;
        }
        // Full case folding looks at one character at a time: it never depends on the neighbours.
        let folded: String = seg.nfkc().map(unify).default_case_fold().collect();
        for c in folded.nfc() {
            self.push(unify(c), span);
        }
    }
}

/// The normalised form of `text`.
pub fn normalize(text: &str) -> Normalized {
    let mut b = Builder::default();
    let mut seg = String::new();
    let mut span = (0u32, 0u32);
    let mut at = 0u32;
    for c in text.chars() {
        let start = at;
        at = at.saturating_add(c.len_utf16() as u32);
        if is_invisible(c) {
            continue;
        }
        let c = unify(c);
        if !seg.is_empty() && (c.is_ascii() || starts_segment(c)) {
            b.segment(&seg, span);
            seg.clear();
        }
        if seg.is_empty() {
            span.0 = start;
        }
        seg.push(c);
        span.1 = at;
    }
    if !seg.is_empty() {
        b.segment(&seg, span);
    }
    b.out
}

/// Checks `quote` against an already normalised page text (for several quotes of one page).
pub fn check_in(page: &Normalized, quote: &str) -> QuoteCheck {
    if quote.len() > MAX_QUOTE_BYTES {
        return QuoteCheck::without_range(QuoteStatus::Missing);
    }
    let q = normalize(quote);
    if q.len() < MIN_QUOTE_CHARS {
        return QuoteCheck::without_range(QuoteStatus::TooShort);
    }
    match page.find(&q) {
        Some((start, end)) => QuoteCheck { status: QuoteStatus::Found, start: Some(start), end: Some(end) },
        None => QuoteCheck::without_range(QuoteStatus::Missing),
    }
}

pub fn check_quote(text: &str, quote: &str) -> QuoteCheck {
    check_in(&normalize(text), quote)
}

/// For an agent that wants to cite `quote` from source `id`: `Ok` when the quote was found, else
/// why it may not be cited, and what to do instead.
pub fn refusal(check: &QuoteCheck, quote: &str, id: &str, title: &str) -> Result<(), String> {
    let mut shown: String = quote.chars().take(120).collect();
    if shown.len() < quote.len() {
        shown.push('\u{2026}');
    }
    match check.status {
        QuoteStatus::Found => Ok(()),
        QuoteStatus::Missing => Err(format!(
            "the quote \u{201C}{shown}\u{201D} is not in the captured text of {id} ({title}). Quote exactly what the page says: copy a passage from get_source, without added quotation marks, ellipses or corrections. If the page now says something else, capture it again with capture_source."
        )),
        QuoteStatus::TooShort => Err(format!(
            "the quote \u{201C}{shown}\u{201D} is too short to check: quote at least {MIN_QUOTE_CHARS} characters, a whole sentence or clause, exactly as the page says it."
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    /// The original text of a match, cut by the reported UTF-16 range.
    fn slice(text: &str, c: &QuoteCheck) -> String {
        let u: Vec<u16> = text.encode_utf16().collect();
        String::from_utf16(&u[c.start.unwrap() as usize..c.end.unwrap() as usize]).unwrap()
    }

    fn found(text: &str, quote: &str) -> String {
        let c = check_quote(text, quote);
        assert_eq!(c.status, QuoteStatus::Found, "{quote:?} in {text:?}: {:?} vs {:?}", normalize(text).text, normalize(quote).text);
        slice(text, &c)
    }

    fn status(text: &str, quote: &str) -> QuoteStatus {
        check_quote(text, quote).status
    }

    #[test]
    fn an_exact_quote_is_found_where_it_stands() {
        let t = "Intro.\nVersion 1.0 shipped in March 2019. The end.";
        let c = check_quote(t, "Version 1.0 shipped in March 2019.");
        assert_eq!((c.status, c.start, c.end), (QuoteStatus::Found, Some(7), Some(41)));
        assert_eq!(slice(t, &c), "Version 1.0 shipped in March 2019.");
    }

    #[test]
    fn short_quotes_prove_nothing() {
        assert_eq!(status("a long enough page with words", "long enoug"), QuoteStatus::TooShort);
        assert_eq!(status("a long enough page with words", "long enough "), QuoteStatus::TooShort, "11 once trimmed");
        assert_eq!(status("a long enough page with words", "long enough p"), QuoteStatus::Found);
        assert_eq!(status("abcdefghijklmnop", "abcdefghijkl"), QuoteStatus::Found, "12 is enough");
        assert_eq!(status("abc", ""), QuoteStatus::TooShort);
        assert_eq!(status("abc", "\u{200B}\u{200B}   \n\t"), QuoteStatus::TooShort);
        // Padding with white space or invisible characters does not make a quote longer.
        assert_eq!(status("hello world", "h e\u{AD}l\u{200B}l      o"), QuoteStatus::TooShort);
    }

    #[test]
    fn what_is_not_there_is_missing() {
        let t = "Version 1.0 shipped in March 2019.";
        assert_eq!(status(t, "Version 2.0 shipped in March 2019."), QuoteStatus::Missing);
        assert_eq!(status(t, "Version 1.0 shipped in May 2019."), QuoteStatus::Missing);
        assert_eq!(status(t, "\u{201C}Version 1.0 shipped in March 2019.\u{201D}"), QuoteStatus::Missing, "added quotation marks are not on the page");
        assert_eq!(status("", "something long enough"), QuoteStatus::Missing);
        assert_eq!(status(t, &"x".repeat(MAX_QUOTE_BYTES + 1)), QuoteStatus::Missing);
    }

    #[test]
    fn case_white_space_and_line_breaks_do_not_matter() {
        let t = "  The  Tool\n\twas\u{A0}released\r\nin 2019.  ";
        assert_eq!(found(t, "the tool was released in 2019."), "The  Tool\n\twas\u{A0}released\r\nin 2019.");
        assert_eq!(found("one two three four", "  ONE\n\nTWO   THREE  "), "one two three");
        // Words are not glued together or pulled apart.
        assert_eq!(status("the tool was released", "thetool was released"), QuoteStatus::Missing);
        assert_eq!(status("thetool was released", "the tool was released"), QuoteStatus::Missing);
    }

    #[test]
    fn quotes_apostrophes_dashes_and_ellipses_are_unified() {
        assert_eq!(found("He said \u{201C}don\u{2019}t stop\u{201D} \u{2014} twice\u{2026}", "said \"don't stop\" - twice..."), "said \u{201C}don\u{2019}t stop\u{201D} \u{2014} twice\u{2026}");
        for q in ["\u{AB}", "\u{BB}", "\u{201E}", "\u{201F}", "\u{FF02}", "\u{2033}"] {
            assert_eq!(status(&format!("the word {q}freedom{q} is here"), "the word \"freedom\" is"), QuoteStatus::Found, "{q}");
        }
        for a in ["\u{2018}", "\u{2019}", "\u{201A}", "\u{201B}", "\u{2032}", "\u{B4}", "`", "\u{2BC}", "\u{FF07}", "\u{2039}"] {
            assert_eq!(status(&format!("it was the dog{a}s breakfast"), "the dog's breakfast"), QuoteStatus::Found, "{a}");
        }
        for d in ["\u{2010}", "\u{2011}", "\u{2012}", "\u{2013}", "\u{2014}", "\u{2015}", "\u{2212}", "\u{FF0D}", "\u{FE63}"] {
            assert_eq!(status(&format!("from 1990{d}2000 and later"), "from 1990-2000 and"), QuoteStatus::Found, "{d}");
        }
        assert_eq!(found("wait\u{2026} what now then", "wait... what now"), "wait\u{2026} what now");
        assert_eq!(found("wait... what now then", "wait\u{2026} what now"), "wait... what now");
        // A double quote is not an apostrophe.
        assert_eq!(status("the word \"freedom\" is here", "the word 'freedom' is"), QuoteStatus::Missing);
    }

    #[test]
    fn soft_hyphens_and_zero_width_characters_are_ignored() {
        let t = "Docu\u{AD}menta\u{200B}tion is\u{FEFF} essen\u{2060}tial for users";
        assert_eq!(found(t, "documentation is essential"), "Docu\u{AD}menta\u{200B}tion is\u{FEFF} essen\u{2060}tial");
        assert_eq!(found("plain documentation text", "docu\u{AD}men\u{200D}tation text"), "documentation text");
        // At the edges they are not part of the range.
        assert_eq!(found("\u{FEFF}documentation text\u{200B} end", "documentation text"), "documentation text");
    }

    #[test]
    fn nfkc_ligatures_full_width_and_decomposed_accents() {
        assert_eq!(found("an e\u{FB03}cient \u{FB01}le system", "an efficient file system"), "an e\u{FB03}cient \u{FB01}le system");
        assert_eq!(found("\u{FF21}\u{FF2D}\u{FF41}\u{FF52}\u{FF4B} version \u{FF11}\u{FF10}", "amark version 10"), "\u{FF21}\u{FF2D}\u{FF41}\u{FF52}\u{FF4B} version \u{FF11}\u{FF10}");
        // Composed in the page, decomposed in the quote, and the other way round.
        assert_eq!(found("Le caf\u{E9} est ferm\u{E9} lundi", "le cafe\u{301} est ferme\u{301}"), "Le caf\u{E9} est ferm\u{E9}");
        assert_eq!(found("Le cafe\u{301} est ferme\u{301} lundi", "le caf\u{E9} est ferm\u{E9} lundi"), "Le cafe\u{301} est ferme\u{301} lundi");
        // An accent is not ignored.
        assert_eq!(status("Le caf\u{E9} est ferme lundi", "le cafe est ferme"), QuoteStatus::Missing);
        // A soft hyphen between a letter and its accent does not keep them apart.
        assert_eq!(found("the cafe\u{AD}\u{301} is closed", "the caf\u{E9} is closed"), "the cafe\u{AD}\u{301} is closed");
        // Hangul jamo compose across what are separate characters in the original.
        assert_eq!(status("\u{1112}\u{1161}\u{11AB}\u{1100}\u{1173}\u{11AF} is the script name", "\u{D55C}\u{AE00} is the script"), QuoteStatus::Found);
        // Half-width katakana with a separate voiced mark.
        assert_eq!(status("\u{FF76}\u{FF9E}\u{FF77}\u{FF9E} are two syllables here", "\u{30AC}\u{30AE} are two syllables"), QuoteStatus::Found);
    }

    #[test]
    fn case_is_folded() {
        assert_eq!(found("Die STRASSE ist lang genug", "die stra\u{DF}e ist lang"), "Die STRASSE ist lang");
        assert_eq!(found("die Stra\u{DF}e ist lang genug", "DIE STRASSE IST LANG"), "die Stra\u{DF}e ist lang");
        assert_eq!(status("GRO\u{1E9E}E TAT HEUTE", "gro\u{DF}e tat heute"), QuoteStatus::Found);
        assert_eq!(status("\u{39F}\u{394}\u{39F}\u{3A3} \u{39A}\u{391}\u{399} \u{3A0}\u{39B}\u{391}\u{3A4}\u{395}\u{399}\u{391}", "\u{3BF}\u{3B4}\u{3BF}\u{3C2} \u{3BA}\u{3B1}\u{3B9} \u{3C0}\u{3BB}\u{3B1}\u{3C4}\u{3B5}\u{3B9}\u{3B1}"), QuoteStatus::Found);
        assert_eq!(status("Blåbærsyltetøy ER GODT", "BLÅBÆRSYLTETØY er godt"), QuoteStatus::Found);
    }

    #[test]
    fn a_match_starts_and_ends_where_the_original_can_be_cut() {
        // "\u{FB03}" is f f i: a quote that stops (or starts) inside it is not a copy of the page.
        let t = "The printed ligature is \u{FB03}";
        assert_eq!(status(t, "The printed ligature is f"), QuoteStatus::Missing);
        assert_eq!(status(t, "The printed ligature is ff"), QuoteStatus::Missing);
        assert_eq!(status("\u{FB01}nal answer to the question", "inal answer to the"), QuoteStatus::Missing);
        assert_eq!(found(t, "The printed ligature is ffi"), t);
        // The same inside an expanded sharp s and a vulgar fraction.
        assert_eq!(status("wir gehen auf der Stra\u{DF}e", "gehen auf der Stras"), QuoteStatus::Missing);
        assert_eq!(status("she poured in \u{BD} cup of milk", "poured in 1"), QuoteStatus::TooShort);
        assert_eq!(status("she poured in \u{BD} cup of milk", "she poured in 1"), QuoteStatus::Missing);
        // A later occurrence that does line up is still found.
        assert_eq!(found("e\u{FB03}cient, then efficient ways", "ficient ways"), "ficient ways");
        // The dot that folding takes out of a capital dotted I belongs to it.
        assert_eq!(status("the city is called \u{130}zmir", "the city is called i"), QuoteStatus::Missing);
    }

    #[test]
    fn folding_is_the_unicode_default_full_folding() {
        // Dotless i is a letter of its own: "k\u{131}r\u{131}m" and "kirim" are different words.
        assert_eq!(status("bu k\u{131}r\u{131}m \u{e7}ok b\u{fc}y\u{fc}k", "bu kirim \u{e7}ok b\u{fc}y\u{fc}k"), QuoteStatus::Missing);
        assert_eq!(status("bu kirim \u{e7}ok b\u{fc}y\u{fc}k", "bu k\u{131}r\u{131}m \u{e7}ok b\u{fc}y\u{fc}k"), QuoteStatus::Missing);
        assert_eq!(status("BU K\u{131}R\u{131}M \u{c7}OK B\u{dc}Y\u{dc}K", "bu k\u{131}r\u{131}m \u{e7}ok b\u{fc}y\u{fc}k"), QuoteStatus::Found);
        // I folds to i, and the capital dotted I to i with a combining dot above (not to a plain i).
        assert_eq!(status("ISTANBUL is a large city", "istanbul is a large"), QuoteStatus::Found);
        assert_eq!(status("\u{130}STANBUL is a large city", "i\u{307}stanbul is a large"), QuoteStatus::Found);
        assert_eq!(status("\u{130}STANBUL is a large city", "istanbul is a large"), QuoteStatus::Missing);
        assert_eq!(status("istanbul is a large city", "\u{130}stanbul is a large"), QuoteStatus::Missing);
        // Unchanged: sharp s and final sigma.
        assert_eq!(status("MASSE UND GEWICHT", "ma\u{DF}e und gewicht"), QuoteStatus::Found);
        assert_eq!(status("\u{39F}\u{394}\u{39F}\u{3A3} \u{3BA}\u{3B1}\u{3B9} \u{3C0}\u{3BB}\u{3B1}\u{3C4}\u{3B5}\u{3B9}\u{3B1}", "\u{3BF}\u{3B4}\u{3BF}\u{3C3} \u{3BA}\u{3B1}\u{3B9} \u{3C0}\u{3BB}\u{3B1}\u{3C4}\u{3B5}\u{3B9}\u{3B1}"), QuoteStatus::Found);
    }

    #[test]
    fn offsets_are_utf16_of_the_original() {
        let t = "\u{1F600}\u{1F600} caf\u{E9} \u{1F680} launches at noon \u{1F600}";
        let c = check_quote(t, "caf\u{E9} \u{1F680} launches at noon");
        assert_eq!(c.start, Some(5), "two surrogate pairs and a space");
        assert_eq!(slice(t, &c), "caf\u{E9} \u{1F680} launches at noon");
        // A match that would begin inside an expanded character is none.
        assert_eq!(status("x\u{FB01}nal answer here", "inal answer here"), QuoteStatus::Missing);
        assert_eq!(found("x\u{FB01}nal answer here", "final answer here"), "\u{FB01}nal answer here");
    }

    #[test]
    fn the_first_of_two_occurrences_is_reported() {
        let t = "repeat this phrase, repeat this phrase";
        let c = check_quote(t, "repeat this phrase");
        assert_eq!((c.start, c.end), (Some(0), Some(18)));
    }

    #[test]
    fn a_large_page_is_checked_quickly() {
        let page = "Lorem ipsum d\u{F8}lor sit amet, consectetur adipiscing elit.\n".repeat(30_000) + "The needle is at the very end.";
        let start = std::time::Instant::now();
        assert_eq!(check_quote(&page, "the needle is at the very end.").status, QuoteStatus::Found);
        assert!(start.elapsed() < std::time::Duration::from_secs(5), "{:?}", start.elapsed());
    }

    #[test]
    fn very_many_places_that_almost_count_are_passed_over_quickly() {
        // Every "f" here sits inside a ligature: thousands of candidates, none of them a copy.
        let page = "\u{FB03}".repeat(200_000);
        let start = std::time::Instant::now();
        assert_eq!(status(&page, &format!("f{}", "fif".repeat(3_000))), QuoteStatus::Missing);
        assert!(start.elapsed() < std::time::Duration::from_secs(5), "{:?}", start.elapsed());
    }

    #[test]
    fn quote_check_serialises_as_the_contract_says() {
        let v = serde_json::to_value(check_quote("abcdefghijklmnop", "abcdefghijklm")).unwrap();
        assert_eq!(v, serde_json::json!({"status": "found", "start": 0, "end": 13}));
        let v = serde_json::to_value(check_quote("x", "y")).unwrap();
        assert_eq!(v, serde_json::json!({"status": "too_short", "start": null, "end": null}));
    }

    /// Characters that exercise every rule of the normalisation.
    fn tricky() -> impl Strategy<Value = String> {
        let alphabet: Vec<char> = "abcXYZ \n\t.,'\"-019\u{E9}\u{C9}e\u{301}\u{308}\u{DF}\u{1E9E}\u{130}\u{3A3}\u{3C2}\u{FB01}\u{FF21}\u{2018}\u{201D}\u{2014}\u{2026}\u{B4}\u{AD}\u{200B}\u{FEFF}\u{A0}\u{3000}\u{1F600}\u{1112}\u{1161}\u{11AB}\u{AC00}\u{FF76}\u{FF9E}\u{345}\u{3B1}\u{2126}\u{212B}\u{BD}".chars().collect();
        prop::collection::vec(prop::sample::select(alphabet), 0..60).prop_map(|v| v.into_iter().collect())
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(1500))]

        /// Cutting the text into segments gives what normalising it in one piece gives.
        #[test]
        fn segmentation_agrees_with_whole_text_nfkc(s in tricky()) {
            let visible: String = s.chars().filter(|c| !is_invisible(*c)).map(unify).collect();
            let whole: String = visible.nfkc().map(unify).default_case_fold().collect::<String>().nfc().map(unify).collect();
            let collapsed = whole.split_whitespace().collect::<Vec<_>>().join(" ");
            prop_assert_eq!(normalize(&s).text, collapsed);
        }

        #[test]
        fn segmentation_agrees_for_any_text(s in "\\PC{0,40}") {
            let visible: String = s.chars().filter(|c| !is_invisible(*c)).map(unify).collect();
            let whole: String = visible.nfkc().map(unify).default_case_fold().collect::<String>().nfc().map(unify).collect();
            let collapsed = whole.split_whitespace().collect::<Vec<_>>().join(" ");
            prop_assert_eq!(normalize(&s).text, collapsed);
        }

        /// Spans never go backwards, stay inside the original and fall on character boundaries.
        #[test]
        fn spans_are_ordered_and_on_boundaries(s in tricky()) {
            let n = normalize(&s);
            prop_assert_eq!(n.text.chars().count(), n.len());
            let mut boundaries = std::collections::HashSet::from([0u32]);
            let mut at = 0u32;
            for c in s.chars() { at += c.len_utf16() as u32; boundaries.insert(at); }
            let mut last = 0u32;
            for (a, b) in &n.spans {
                prop_assert!(a < b && *b <= at && *a >= last);
                prop_assert!(boundaries.contains(a) && boundaries.contains(b));
                last = *a;
            }
        }

        /// A piece of the page, copied as it is, is found (unless too short to count), and the
        /// range reported holds a text that normalises to the same.
        #[test]
        fn a_copied_piece_of_the_page_is_found(s in tricky(), a in 0usize..60, len in 0usize..60) {
            let chars: Vec<char> = s.chars().collect();
            // Cut only where no character combines across the cut.
            let cuts: Vec<usize> = (0..=chars.len()).filter(|&i| i == 0 || i == chars.len() || (starts_segment(unify(chars[i])) && !is_invisible(chars[i]))).collect();
            let from = cuts[a % cuts.len()];
            let to = cuts[(a % cuts.len() + len) % cuts.len()].max(from);
            let quote: String = chars[from..to].iter().collect();
            let c = check_quote(&s, &quote);
            if normalize(&quote).len() < MIN_QUOTE_CHARS {
                prop_assert_eq!(c.status, QuoteStatus::TooShort);
            } else {
                prop_assert_eq!(c.status, QuoteStatus::Found, "{:?} in {:?}", quote, s);
                prop_assert_eq!(normalize(&slice(&s, &c)).text, normalize(&quote).text);
            }
        }

        /// Whatever is reported as found really is in the range reported.
        #[test]
        fn a_reported_range_contains_the_quote(s in tricky(), q in tricky()) {
            let c = check_quote(&s, &q);
            if c.status == QuoteStatus::Found {
                prop_assert!(normalize(&slice(&s, &c)).text.contains(&normalize(&q).text));
            }
        }

        /// For every Found, the original text in the reported range normalises to the quote.
        #[test]
        fn a_found_range_reproduces_the_quote(s in tricky(), a in 0usize..60, len in 0usize..60) {
            // A quote cut anywhere out of the *normalised* page: also inside what one original
            // character turned into.
            let n: Vec<char> = normalize(&s).text.chars().collect();
            let from = if n.is_empty() { 0 } else { a % n.len() };
            let to = (from + MIN_QUOTE_CHARS + len % 20).min(n.len());
            let quote: String = n[from..to].iter().collect();
            let c = check_quote(&s, &quote);
            if c.status == QuoteStatus::Found {
                prop_assert_eq!(normalize(&slice(&s, &c)).text, normalize(&quote).text, "{:?} in {:?}", quote, s);
            }
        }

        #[test]
        fn normalising_twice_changes_nothing(s in tricky()) {
            let once = normalize(&s).text;
            prop_assert_eq!(&normalize(&once).text, &once);
        }

        #[test]
        fn never_panics(s in "\\PC{0,60}", q in "\\PC{0,60}") {
            let _ = check_quote(&s, &q);
        }
    }
}
