//! Translating the agent's keys and text into what real keyboard events carry. Pure; the events
//! themselves are made and delivered in `native.rs`.

/// One key as an `NSEvent` describes it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeKey {
    pub characters: String,
    /// The characters without Shift applied.
    pub unshifted: String,
    /// macOS virtual key code (US layout); WebKit derives `event.code` from it.
    pub key_code: u16,
    pub shift: bool,
    /// Arrow, Home/End, PageUp/Down and forward delete carry the function flag.
    pub function: bool,
}

/// A key code no key uses, for characters that are not on a US keyboard.
const NO_KEY: u16 = 0xFF;

/// Longest text typed key by key; longer text is inserted in one trusted input event.
pub const MAX_KEYED_CHARS: usize = 200;

fn plain(characters: &str, key_code: u16) -> NativeKey {
    NativeKey { characters: characters.into(), unshifted: characters.into(), key_code, shift: false, function: false }
}

fn function(characters: &str, key_code: u16) -> NativeKey {
    NativeKey { function: true, ..plain(characters, key_code) }
}

fn named(key: &str) -> Option<NativeKey> {
    Some(match key.to_ascii_lowercase().as_str() {
        "enter" | "return" => plain("\r", 36),
        "tab" => plain("\t", 48),
        "escape" | "esc" => plain("\u{1b}", 53),
        "backspace" => plain("\u{7f}", 51),
        "delete" | "del" => function("\u{f728}", 117),
        "arrowup" | "up" => function("\u{f700}", 126),
        "arrowdown" | "down" => function("\u{f701}", 125),
        "arrowleft" | "left" => function("\u{f702}", 123),
        "arrowright" | "right" => function("\u{f703}", 124),
        "home" => function("\u{f729}", 115),
        "end" => function("\u{f72b}", 119),
        "pageup" => function("\u{f72c}", 116),
        "pagedown" => function("\u{f72d}", 121),
        "space" | "spacebar" => plain(" ", 49),
        _ => return None,
    })
}

/// `(unshifted, shifted, key code)` of the US layout.
const US: &[(char, char, u16)] = &[
    ('a', 'A', 0), ('s', 'S', 1), ('d', 'D', 2), ('f', 'F', 3), ('h', 'H', 4), ('g', 'G', 5), ('z', 'Z', 6), ('x', 'X', 7),
    ('c', 'C', 8), ('v', 'V', 9), ('b', 'B', 11), ('q', 'Q', 12), ('w', 'W', 13), ('e', 'E', 14), ('r', 'R', 15), ('y', 'Y', 16),
    ('t', 'T', 17), ('1', '!', 18), ('2', '@', 19), ('3', '#', 20), ('4', '$', 21), ('6', '^', 22), ('5', '%', 23), ('=', '+', 24),
    ('9', '(', 25), ('7', '&', 26), ('-', '_', 27), ('8', '*', 28), ('0', ')', 29), (']', '}', 30), ('o', 'O', 31), ('u', 'U', 32),
    ('[', '{', 33), ('i', 'I', 34), ('p', 'P', 35), ('l', 'L', 37), ('j', 'J', 38), ('\'', '"', 39), ('k', 'K', 40), (';', ':', 41),
    ('\\', '|', 42), (',', '<', 43), ('/', '?', 44), ('n', 'N', 45), ('m', 'M', 46), ('.', '>', 47), ('`', '~', 50), (' ', ' ', 49),
];

/// The key that types `c`.
pub fn char_key(c: char) -> NativeKey {
    if c == '\n' || c == '\r' {
        return plain("\r", 36);
    }
    if c == '\t' {
        return plain("\t", 48);
    }
    for (lo, hi, code) in US {
        if c == *lo {
            return plain(&c.to_string(), *code);
        }
        if c == *hi {
            return NativeKey { characters: c.to_string(), unshifted: lo.to_string(), key_code: *code, shift: true, function: false };
        }
    }
    plain(&c.to_string(), NO_KEY)
}

/// Parses a `browser_press` key such as `Enter`, `a`, `Shift+Tab`. `None` when the key is not
/// delivered as a real event: unknown names, and anything with Control, Option or Command, because
/// real shortcuts would reach WebKit's editing commands (paste the user's clipboard, for example).
pub fn native_key(spec: &str) -> Option<NativeKey> {
    let mut parts: Vec<&str> = spec.split('+').collect();
    let mut key = parts.pop()?;
    if key.is_empty() && !parts.is_empty() {
        key = "+";
    }
    let mut shift = false;
    for m in parts.iter().filter(|m| !m.is_empty()) {
        if m.eq_ignore_ascii_case("shift") {
            shift = true;
        } else {
            return None;
        }
    }
    let mut chars = key.chars();
    let mut k = match (chars.next(), chars.next()) {
        (Some(c), None) if !c.is_control() => char_key(c),
        (Some(_), Some(_)) => named(key)?,
        _ => return None,
    };
    if shift && !k.shift {
        k.shift = true;
        if let Some((_, hi, _)) = US.iter().find(|(lo, _, _)| k.characters == lo.to_string()) {
            k.characters = hi.to_string();
        }
    }
    Some(k)
}

/// How text is delivered as trusted input.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TypePlan {
    /// A key down and up per character: the page sees `keydown`, `input` and `keyup`.
    Keys(Vec<NativeKey>),
    /// One text insertion (like a paste or an input method): the page sees `input`, no key events.
    Insert(String),
}

/// `single_line`: an `<input>`, which drops line breaks. Text with line breaks or tabs, long text
/// and text typed while an input method is active is inserted in one piece, so that it cannot
/// submit a form or move the focus half way through.
pub fn type_plan(text: &str, single_line: bool, input_method: bool) -> TypePlan {
    let text: String = if single_line { text.chars().filter(|c| !matches!(c, '\n' | '\r')).collect() } else { text.replace("\r\n", "\n") };
    let insert = input_method || text.chars().count() > MAX_KEYED_CHARS || text.chars().any(|c| c.is_control() || c.len_utf16() > 1);
    if insert {
        TypePlan::Insert(text)
    } else {
        TypePlan::Keys(text.chars().map(char_key).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn named_and_printable_keys() {
        assert_eq!(native_key("Enter").unwrap().key_code, 36);
        assert_eq!(native_key("return").unwrap().characters, "\r");
        let down = native_key("ArrowDown").unwrap();
        assert!(down.function && down.key_code == 125);
        assert_eq!(native_key("a").unwrap(), char_key('a'));
        let up = native_key("A").unwrap();
        assert!(up.shift && up.characters == "A" && up.unshifted == "a" && up.key_code == 0);
        assert_eq!(native_key("Shift+a").unwrap().characters, "A");
        assert!(native_key("Shift+Tab").unwrap().shift);
        assert_eq!(native_key("+").unwrap().characters, "+");
        assert_eq!(native_key("Shift++").unwrap().characters, "+");
        assert_eq!(native_key("space").unwrap().characters, " ");
        assert_eq!(native_key("å").unwrap().key_code, NO_KEY);
    }

    #[test]
    fn shortcuts_and_unknown_keys_are_not_real_events() {
        for k in ["Meta+v", "cmd+c", "Control+a", "ctrl+Enter", "Alt+x", "Shift+Meta+z", "F5", "Hyper", ""] {
            assert!(native_key(k).is_none(), "{k}");
        }
    }

    #[test]
    fn text_plans() {
        assert!(matches!(type_plan("hello", true, false), TypePlan::Keys(k) if k.len() == 5));
        assert!(matches!(type_plan("a\r\nb", true, false), TypePlan::Keys(k) if k.len() == 2), "an input drops line breaks");
        assert_eq!(type_plan("a\nb", false, false), TypePlan::Insert("a\nb".into()));
        assert_eq!(type_plan("a\tb", true, false), TypePlan::Insert("a\tb".into()));
        assert_eq!(type_plan("hi 😀", false, false), TypePlan::Insert("hi 😀".into()));
        assert_eq!(type_plan("ab", false, true), TypePlan::Insert("ab".into()));
        let long = "x".repeat(MAX_KEYED_CHARS + 1);
        assert_eq!(type_plan(&long, true, false), TypePlan::Insert(long.clone()));
        assert!(matches!(type_plan("", true, false), TypePlan::Keys(k) if k.is_empty()));
    }
}
