//! What a user message is made of: typed text, images and attached text; their limits, the
//! stream-json content blocks the `claude` CLI takes, and the automatic chat title.

use super::items::Attachment;
use crate::error::{AppError, AppResult};
use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};

/// Raw bytes per image. The API refuses an image over 5 MB once base64 encoded (4/3 of this).
pub const MAX_IMAGE_BYTES: usize = 3_750_000;
pub const MAX_IMAGES: usize = 8;
/// All images of one message together (a request has a size limit of its own).
pub const MAX_TOTAL_IMAGE_BYTES: usize = 18_000_000;
pub const MAX_ATTACHMENTS: usize = 8;
pub const MAX_ATTACHMENT_CHARS: usize = 100_000;
const TITLE_CHARS: usize = 48;

/// An image as the composer sends it.
#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ImageInput {
    pub mime: String,
    /// Base64 without a `data:` prefix.
    pub data: String,
    #[serde(default)]
    pub name: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Image {
    pub mime: &'static str,
    pub bytes: Vec<u8>,
    pub name: Option<String>,
}

/// The image type by content (never by what the caller claims); only the four the API accepts.
pub fn sniff(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

fn megabytes(n: usize) -> String {
    format!("{:.1} MB", n as f64 / 1_000_000.0)
}

/// Decodes and checks the images of one message. A bad image must be refused here: once it is in
/// the CLI's conversation, every later turn of that chat would fail on it.
pub fn decode_images(inputs: &[ImageInput]) -> AppResult<Vec<Image>> {
    if inputs.len() > MAX_IMAGES {
        return Err(AppError::Invalid(format!("at most {MAX_IMAGES} images per message")));
    }
    let mut total = 0;
    let mut out = Vec::with_capacity(inputs.len());
    for i in inputs {
        if i.data.len() > MAX_IMAGE_BYTES / 3 * 4 + 8 {
            return Err(AppError::Invalid(format!("an image is larger than {}", megabytes(MAX_IMAGE_BYTES))));
        }
        let bytes = base64::engine::general_purpose::STANDARD.decode(&i.data).map_err(|_| AppError::Invalid("an image is not valid base64".into()))?;
        if bytes.len() > MAX_IMAGE_BYTES {
            return Err(AppError::Invalid(format!("an image is larger than {}", megabytes(MAX_IMAGE_BYTES))));
        }
        let mime = sniff(&bytes).ok_or_else(|| AppError::Invalid("only PNG, JPEG, GIF and WebP images can be sent".into()))?;
        if mime != i.mime {
            return Err(AppError::Invalid(format!("an image says it is {} but is {mime}", i.mime)));
        }
        total += bytes.len();
        out.push(Image { mime, bytes, name: i.name.clone() });
    }
    if total > MAX_TOTAL_IMAGE_BYTES {
        return Err(AppError::Invalid(format!("the images are together larger than {}", megabytes(MAX_TOTAL_IMAGE_BYTES))));
    }
    Ok(out)
}

/// The largest image file read for the composer.
pub const MAX_FILE_BYTES: u64 = 30_000_000;

#[derive(serde::Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ImageFile {
    pub mime: &'static str,
    pub data: String,
    pub name: String,
}

pub fn read_image_file(path: &std::path::Path) -> AppResult<ImageFile> {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let meta = std::fs::metadata(path)?;
    if !meta.is_file() {
        return Err(AppError::Invalid(format!("{name} is not a file")));
    }
    if meta.len() > MAX_FILE_BYTES {
        return Err(AppError::Invalid(format!("{name} is larger than {}", megabytes(MAX_FILE_BYTES as usize))));
    }
    let bytes = std::fs::read(path)?;
    let mime = sniff(&bytes).ok_or_else(|| AppError::Invalid(format!("{name}: only PNG, JPEG, GIF and WebP images can be sent")))?;
    Ok(ImageFile { mime, data: base64::engine::general_purpose::STANDARD.encode(bytes), name })
}

pub fn check_attachments(list: &[Attachment]) -> AppResult<()> {
    if list.len() > MAX_ATTACHMENTS {
        return Err(AppError::Invalid(format!("at most {MAX_ATTACHMENTS} attachments per message")));
    }
    if list.iter().map(|a| a.text.chars().count()).sum::<usize>() > MAX_ATTACHMENT_CHARS {
        return Err(AppError::Invalid(format!("the attached text is longer than {MAX_ATTACHMENT_CHARS} characters")));
    }
    Ok(())
}

/// A Markdown fence longer than any backtick run inside `text`.
fn fence_for(text: &str) -> String {
    let mut longest = 0;
    let mut run = 0;
    for c in text.chars() {
        run = if c == '`' { run + 1 } else { 0 };
        longest = longest.max(run);
    }
    "`".repeat(longest.max(2) + 1)
}

/// An attached text as the part of a message that carries it.
pub fn attachment_block(a: &Attachment) -> String {
    let f = fence_for(&a.text);
    format!("The user attached this text from AMark ({}):\n\n{f}\n{}\n{f}", a.label.replace(['\n', '\r'], " "), a.text)
}

/// `message.content` of a stream-json user turn: a plain string when there is only typed text, else
/// content blocks (images first, then attached text, then what the user typed).
pub fn user_content(text: &str, images: &[Image], attachments: &[Attachment]) -> Value {
    if images.is_empty() && attachments.is_empty() {
        return Value::String(text.to_owned());
    }
    let mut blocks: Vec<Value> = images
        .iter()
        .map(|i| json!({"type": "image", "source": {"type": "base64", "media_type": i.mime, "data": base64::engine::general_purpose::STANDARD.encode(&i.bytes)}}))
        .collect();
    blocks.extend(attachments.iter().map(|a| json!({"type": "text", "text": attachment_block(a)})));
    if !text.trim().is_empty() {
        blocks.push(json!({"type": "text", "text": text}));
    }
    Value::Array(blocks)
}

/// Drops Markdown line markers and inline syntax so a title reads as plain words.
fn plain_line(line: &str) -> String {
    let mut l = line.trim();
    loop {
        let before = l;
        l = l.trim_start_matches(['#', '>']).trim_start();
        for bullet in ["- [ ] ", "- [x] ", "- ", "* ", "+ "] {
            l = l.strip_prefix(bullet).unwrap_or(l);
        }
        let digits = l.len() - l.trim_start_matches(|c: char| c.is_ascii_digit()).len();
        if digits > 0 {
            l = l[digits..].strip_prefix(". ").unwrap_or(l);
        }
        if l == before {
            break;
        }
    }
    // [label](target) -> label, ![alt](src) -> alt
    let mut out = String::new();
    let mut rest = l;
    while let Some(open) = rest.find('[') {
        let Some(mid) = rest[open..].find("](").map(|i| open + i) else { break };
        let Some(close) = rest[mid..].find(')').map(|i| mid + i) else { break };
        out.push_str(rest[..open].trim_end_matches('!'));
        out.push_str(&rest[open + 1..mid]);
        rest = &rest[close + 1..];
    }
    out.push_str(rest);
    out.replace("**", "").replace("__", "").replace('`', "").split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Cut at a word boundary to at most `TITLE_CHARS` characters.
fn shorten(s: &str) -> String {
    if s.chars().count() <= TITLE_CHARS {
        return s.to_owned();
    }
    let head: String = s.chars().take(TITLE_CHARS).collect();
    let cut = match head.rfind(' ') {
        Some(i) if i >= head.len() / 2 => &head[..i],
        _ => head.as_str(),
    };
    format!("{}…", cut.trim_end_matches([' ', ',', ';', ':', '.', '-']))
}

/// The title a chat gets from its first message: the first sentence of the first line with words in
/// it. Cheap and local (no model call). Empty when there is nothing to name it after.
pub fn auto_title(text: &str, images: usize, attachments: &[Attachment]) -> String {
    let mut in_fence = false;
    let mut from_code = None;
    let mut line = None;
    for raw in text.lines() {
        let t = raw.trim();
        if t.starts_with("```") || t.starts_with("~~~") {
            in_fence = !in_fence;
            continue;
        }
        let p = plain_line(t);
        if !p.chars().any(char::is_alphanumeric) {
            continue;
        }
        if in_fence {
            from_code.get_or_insert(p);
        } else {
            line = Some(p);
            break;
        }
    }
    if let Some(l) = line.or(from_code) {
        // The first sentence, unless it is too short to say anything ("Hi.").
        let end = l.char_indices().zip(l.chars().skip(1)).find(|((i, c), next)| matches!(c, '.' | '?' | '!') && *next == ' ' && *i >= 12).map(|((i, _), _)| i);
        let s = match end {
            Some(i) => l[..=i].trim_end_matches('.'),
            None => l.trim_end_matches('.'),
        };
        return shorten(s);
    }
    match (images, attachments.first()) {
        (_, Some(a)) => shorten(&a.label),
        (0, None) => String::new(),
        (1, None) => "Image".to_owned(),
        (n, None) => format!("{n} images"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n0000";

    fn input(mime: &str, bytes: &[u8]) -> ImageInput {
        ImageInput { mime: mime.into(), data: base64::engine::general_purpose::STANDARD.encode(bytes), name: None }
    }

    fn att(label: &str, text: &str) -> Attachment {
        Attachment { label: label.into(), text: text.into() }
    }

    #[test]
    fn sniffs_the_four_accepted_types() {
        assert_eq!(sniff(PNG), Some("image/png"));
        assert_eq!(sniff(&[0xff, 0xd8, 0xff, 0xe0]), Some("image/jpeg"));
        assert_eq!(sniff(b"GIF89a..."), Some("image/gif"));
        assert_eq!(sniff(b"RIFF1234WEBPVP8 "), Some("image/webp"));
        assert_eq!(sniff(b"<svg/>"), None);
        assert_eq!(sniff(b"RIFF"), None);
    }

    #[test]
    fn images_are_checked_by_content_size_and_count() {
        assert_eq!(decode_images(&[input("image/png", PNG)]).unwrap()[0].mime, "image/png");
        assert!(decode_images(&[input("image/jpeg", PNG)]).is_err(), "claimed type must match");
        assert!(decode_images(&[input("image/svg+xml", b"<svg/>")]).is_err());
        assert!(decode_images(&[ImageInput { mime: "image/png".into(), data: "!!!".into(), name: None }]).is_err());
        let mut big = PNG.to_vec();
        big.resize(MAX_IMAGE_BYTES + 1, 0);
        assert!(decode_images(&[input("image/png", &big)]).unwrap_err().to_string().contains("larger"));
        big.truncate(MAX_IMAGE_BYTES);
        assert!(decode_images(&[input("image/png", &big)]).is_ok());
        let five: Vec<ImageInput> = (0..5).map(|_| input("image/png", &big)).collect();
        assert!(decode_images(&five).unwrap_err().to_string().contains("together"));
        let nine: Vec<ImageInput> = (0..9).map(|_| input("image/png", PNG)).collect();
        assert!(decode_images(&nine).is_err());
    }

    #[test]
    fn plain_text_stays_a_string_and_the_rest_becomes_blocks() {
        assert_eq!(user_content("hi", &[], &[]), json!("hi"));
        let img = Image { mime: "image/png", bytes: PNG.to_vec(), name: None };
        let c = user_content("what is this?", std::slice::from_ref(&img), &[att("notes.md, lines 2-3", "a\n```\nb")]);
        let b = c.as_array().unwrap();
        assert_eq!(b.len(), 3);
        assert_eq!(b[0]["type"], "image");
        assert_eq!(b[0]["source"]["type"], "base64");
        assert_eq!(b[0]["source"]["media_type"], "image/png");
        assert_eq!(b[0]["source"]["data"], base64::engine::general_purpose::STANDARD.encode(PNG));
        let a = b[1]["text"].as_str().unwrap();
        assert!(a.contains("notes.md, lines 2-3") && a.contains("\n````\na\n```\nb\n````"), "fence longer than the content's: {a}");
        assert_eq!(b[2], json!({"type":"text","text":"what is this?"}));
        // an image alone: no empty text block (the API rejects those)
        assert_eq!(user_content("  ", &[img], &[]).as_array().unwrap().len(), 1);
    }

    #[test]
    fn only_image_files_are_read() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join("a.png"), PNG).unwrap();
        std::fs::write(d.path().join("secret.txt"), "token").unwrap();
        std::fs::write(d.path().join("fake.png"), "token").unwrap();
        let f = read_image_file(&d.path().join("a.png")).unwrap();
        assert_eq!((f.mime, f.name.as_str()), ("image/png", "a.png"));
        assert!(read_image_file(&d.path().join("secret.txt")).is_err());
        assert!(read_image_file(&d.path().join("fake.png")).is_err());
        assert!(read_image_file(d.path()).is_err());
    }

    #[test]
    fn attachment_limits() {
        assert!(check_attachments(&[att("a", &"x".repeat(MAX_ATTACHMENT_CHARS))]).is_ok());
        assert!(check_attachments(&[att("a", &"x".repeat(MAX_ATTACHMENT_CHARS + 1))]).is_err());
        assert!(check_attachments(&vec![att("a", "x"); MAX_ATTACHMENTS + 1]).is_err());
    }

    #[test]
    fn titles() {
        let t = |s: &str| auto_title(s, 0, &[]);
        assert_eq!(t("\n\n  hello world \nmore"), "hello world");
        assert_eq!(t("## Fix the **login** bug in `auth.rs`."), "Fix the login bug in auth.rs");
        assert_eq!(t("- [ ] read [the docs](https://x.dev) now"), "read the docs now");
        assert_eq!(t("1. Update the changelog? Then tag it."), "Update the changelog?");
        assert_eq!(t("Please summarise this file. Then add a title."), "Please summarise this file");
        assert_eq!(t("Hi. Can you help"), "Hi. Can you help", "a very short first sentence is not a title");
        assert_eq!(t("```js\nconst a = 1\n```\nWhy does this fail"), "Why does this fail");
        assert_eq!(t("```\nonly code here\n```"), "only code here");
        let long = t("Rewrite the introduction so that it explains what the project does and why it matters");
        assert!(long.chars().count() <= 49 && long.ends_with('…') && !long.contains("  "), "{long}");
        assert_eq!(long, "Rewrite the introduction so that it explains…");
        assert!(t(&"é".repeat(100)).chars().count() == 49);
        assert_eq!(t("   "), "");
        assert_eq!(auto_title("", 1, &[]), "Image");
        assert_eq!(auto_title("", 3, &[]), "3 images");
        assert_eq!(auto_title("", 0, &[att("notes.md, lines 1-2", "x")]), "notes.md, lines 1-2");
    }
}
