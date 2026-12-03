//! Prepares the Markdown for pandoc so an export can only contain what the user may share:
//!
//! * Every image the document refers to (Markdown images, reference-style images, `<img>` tags) is
//!   resolved here. A local image must resolve (canonical path, symlinks followed) inside the
//!   document's folder or the open folder and be an image file; a remote image must be on a host the
//!   user approved for this document and is downloaded through the SSRF-safe fetcher
//!   (`images::remote`). Permitted images are copied into the staging folder and the reference is
//!   rewritten to the copy; everything else is replaced by its alt text and reported in `skipped`.
//! * AMark's comment / track-change markers (HTML comments) are turned into plain alphanumeric
//!   tokens, because pandoc is run without `raw_html` (a document must not smuggle raw HTML into
//!   the output) and then no longer parses comments. `lua/amark_markers.lua` turns the tokens back
//!   into the markers (and into marker blocks when a marker stands alone), so comments and tracked
//!   changes behave exactly as before.

use crate::images::{remote, sniff, MAX_REMOTE_BYTES, MAX_SAVE_BYTES};
use crate::marker_grammar;
use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

pub struct StageCtx<'a> {
    /// The document's folder (`None` for an unsaved draft: relative images cannot be resolved).
    pub doc_dir: Option<&'a Path>,
    /// The open folder.
    pub folder: Option<&'a Path>,
    /// Hosts the user allowed for this document.
    pub approved_hosts: &'a [String],
    pub staging: &'a Path,
    /// Bare file names already placed in `staging` (rendered diagrams); left as they are.
    pub bare_names: &'a HashSet<String>,
    pub nonce: &'a str,
}

#[derive(Debug, Default)]
pub struct Staged {
    pub markdown: String,
    /// One readable line per image that was left out.
    pub skipped: Vec<String>,
}

fn hex(s: &str) -> String {
    s.bytes().map(|b| format!("{b:02x}")).collect()
}

/// Replaces every AMark marker comment with `amark<nonce>m<hex of the marker>x`.
pub fn tokenize_markers(md: &str, nonce: &str) -> String {
    marker_grammar::any().replace_all(md, |c: &regex::Captures| format!("amark{nonce}m{}x", hex(&c[0]))).into_owned()
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let h = |c: u8| (c as char).to_digit(16);
            if let (Some(a), Some(l)) = (h(b[i + 1]), h(b[i + 2])) {
                out.push((a * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Escapes text so it reads literally in Markdown.
fn escape_md(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if matches!(c, '\\' | '`' | '*' | '_' | '[' | ']' | '<' | '>' | '#' | '!' | '|' | '~' | '$' | '@' | '{' | '}') {
            out.push('\\');
        }
        out.push(if c == '\n' { ' ' } else { c });
    }
    out
}

struct Stager<'a> {
    ctx: &'a StageCtx<'a>,
    counter: usize,
    done: HashMap<String, Result<String, String>>,
    skipped: Vec<String>,
}

impl Stager<'_> {
    /// `Ok(name)` = the reference now points at `staging/name`; `Err(reason)` = left out.
    async fn stage(&mut self, dest: &str) -> Result<String, String> {
        let dest = dest.trim().trim_start_matches('<').trim_end_matches('>').trim().to_owned();
        if dest.is_empty() {
            return Err("empty image address".into());
        }
        if self.ctx.bare_names.contains(&dest) {
            return Ok(dest);
        }
        if let Some(r) = self.done.get(&dest) {
            return r.clone();
        }
        let r = self.stage_uncached(&dest).await;
        if let Err(why) = &r {
            let shown: String = dest.chars().take(120).collect();
            self.skipped.push(format!("{shown}: {why}"));
        }
        self.done.insert(dest, r.clone());
        r
    }

    fn next_name(&mut self, ext: &str) -> String {
        self.counter += 1;
        format!("img-{}.{ext}", self.counter)
    }

    async fn stage_uncached(&mut self, dest: &str) -> Result<String, String> {
        let lower = dest.to_ascii_lowercase();
        if lower.starts_with("http://") || lower.starts_with("https://") {
            let f = remote::fetch(dest, self.ctx.approved_hosts, remote::Policy { max_bytes: MAX_REMOTE_BYTES, allow_private: false }).await.map_err(|e| e.to_string())?;
            let name = self.next_name(f.ext);
            std::fs::write(self.ctx.staging.join(&name), &f.bytes).map_err(|e| e.to_string())?;
            return Ok(name);
        }
        if lower.starts_with("data:") {
            return Err("embedded (data:) images are not exported".into());
        }
        let path_part = if lower.starts_with("file://") {
            percent_decode(&dest[7..])
        } else if Regex::new(r"^[A-Za-z][A-Za-z0-9+.-]*:").unwrap().is_match(dest) {
            return Err("this kind of address is not exported".into());
        } else {
            percent_decode(dest.split('#').next().unwrap_or(dest))
        };
        let candidate = if path_part.starts_with('/') {
            PathBuf::from(&path_part)
        } else {
            match self.ctx.doc_dir {
                Some(d) => d.join(&path_part),
                None => return Err("the document is not saved, so a relative image path cannot be resolved".into()),
            }
        };
        let canon = std::fs::canonicalize(&candidate).map_err(|_| "file not found".to_string())?;
        // Captured pages and the rest of AMark's own data are in no export, whatever folder is open.
        if crate::private_data::Boundary::current().covers_path(&canon) {
            return Err("AMark's own private data is never exported".into());
        }
        let allowed = self.ctx.doc_dir.into_iter().chain(self.ctx.folder).filter_map(|r| std::fs::canonicalize(r).ok()).any(|r| canon.starts_with(&r));
        if !allowed {
            return Err("outside the document's folder and the open folder".into());
        }
        let meta = std::fs::metadata(&canon).map_err(|e| e.to_string())?;
        if !meta.is_file() {
            return Err("not a file".into());
        }
        if meta.len() as usize > MAX_SAVE_BYTES {
            return Err("the image is too large".into());
        }
        let bytes = std::fs::read(&canon).map_err(|e| e.to_string())?;
        let (ext, _) = sniff(&bytes).ok_or_else(|| "not an image file".to_string())?;
        let name = self.next_name(ext);
        std::fs::write(self.ctx.staging.join(&name), &bytes).map_err(|e| e.to_string())?;
        Ok(name)
    }
}

fn img_tag_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?is)<img\b[^>]*>").unwrap())
}

fn attr(tag: &str, name: &str) -> Option<String> {
    let re = Regex::new(&format!(r#"(?is)\b{name}\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))"#)).unwrap();
    let c = re.captures(tag)?;
    let v = c.get(1).or_else(|| c.get(2)).or_else(|| c.get(3))?.as_str();
    Some(v.replace("&amp;", "&").replace("&quot;", "\"").replace("&#39;", "'").replace("&lt;", "<").replace("&gt;", ">"))
}

fn image_md(alt: &str, name: &str) -> String {
    let alt = alt.replace('\\', "\\\\").replace(']', "\\]").replace('[', "\\[").replace('\n', " ");
    format!("![{alt}]({name})")
}

/// Rewrites the document's image references; see the module docs.
pub async fn prepare(md: &str, ctx: &StageCtx<'_>) -> Staged {
    let tokenized = tokenize_markers(md, ctx.nonce);
    let mut st = Stager { ctx, counter: 0, done: HashMap::new(), skipped: Vec::new() };
    let opts = Options::ENABLE_YAML_STYLE_METADATA_BLOCKS | Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH;
    let mut edits: Vec<(std::ops::Range<usize>, String)> = Vec::new();
    // Collect first (the parser borrows the text), resolve afterwards (async).
    enum Found {
        Image { range: std::ops::Range<usize>, dest: String, alt: String },
        Html { range: std::ops::Range<usize> },
    }
    let mut found: Vec<Found> = Vec::new();
    {
        let mut iter = Parser::new_ext(&tokenized, opts).into_offset_iter();
        while let Some((ev, range)) = iter.next() {
            match ev {
                Event::Start(Tag::Image { dest_url, .. }) => {
                    let mut alt = String::new();
                    let mut depth = 1;
                    for (inner, _) in iter.by_ref() {
                        match inner {
                            Event::Start(Tag::Image { .. }) => depth += 1,
                            Event::End(TagEnd::Image) => {
                                depth -= 1;
                                if depth == 0 {
                                    break;
                                }
                            }
                            Event::Text(t) | Event::Code(t) => alt.push_str(&t),
                            Event::SoftBreak | Event::HardBreak => alt.push(' '),
                            _ => {}
                        }
                    }
                    found.push(Found::Image { range, dest: dest_url.to_string(), alt });
                }
                Event::Html(h) | Event::InlineHtml(h) if img_tag_re().is_match(&h) => found.push(Found::Html { range }),
                _ => {}
            }
        }
    }
    for f in found {
        match f {
            Found::Image { range, dest, alt } => {
                let text = match st.stage(&dest).await {
                    Ok(name) => image_md(&alt, &name),
                    Err(_) => escape_md(&alt),
                };
                edits.push((range, text));
            }
            Found::Html { range } => {
                let original = &tokenized[range.clone()];
                let mut out = String::new();
                let mut last = 0;
                for m in img_tag_re().find_iter(original) {
                    out.push_str(&original[last..m.start()]);
                    last = m.end();
                    let tag = m.as_str();
                    let alt = attr(tag, "alt").unwrap_or_default();
                    match attr(tag, "src") {
                        Some(src) => match st.stage(&src).await {
                            Ok(name) => out.push_str(&image_md(&alt, &name)),
                            Err(_) => out.push_str(&escape_md(&alt)),
                        },
                        None => out.push_str(&escape_md(&alt)),
                    }
                }
                out.push_str(&original[last..]);
                edits.push((range, out));
            }
        }
    }
    // Apply from the back so offsets stay valid; nested ranges (an image inside an HTML link) are skipped.
    edits.sort_by_key(|(r, _)| std::cmp::Reverse(r.start));
    let mut text = tokenized;
    let mut limit = usize::MAX;
    for (r, new) in edits {
        if r.end > limit {
            continue;
        }
        text.replace_range(r.clone(), &new);
        limit = r.start;
    }
    Staged { markdown: text, skipped: st.skipped }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01\x08\x06\0\0\0\x1f\x15\xc4\x89";

    struct Fx {
        _t: tempfile::TempDir,
        root: PathBuf,
        staging: PathBuf,
    }

    fn fx() -> Fx {
        let t = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(t.path()).unwrap();
        std::fs::create_dir_all(root.join("ws/docs/pics")).unwrap();
        std::fs::create_dir_all(root.join("outside")).unwrap();
        std::fs::create_dir_all(root.join("staging")).unwrap();
        std::fs::write(root.join("ws/docs/pics/a.png"), PNG).unwrap();
        std::fs::write(root.join("ws/top.png"), PNG).unwrap();
        std::fs::write(root.join("outside/b.png"), PNG).unwrap();
        std::fs::write(root.join("outside/hosts"), "127.0.0.1 localhost").unwrap();
        std::fs::write(root.join("ws/docs/notimage.png"), "plain text").unwrap();
        std::os::unix::fs::symlink(root.join("outside/b.png"), root.join("ws/docs/link.png")).unwrap();
        let staging = root.join("staging");
        Fx { _t: t, root, staging }
    }

    async fn run(fx: &Fx, md: &str, approved: &[&str]) -> Staged {
        let approved: Vec<String> = approved.iter().map(|s| s.to_string()).collect();
        let bare: HashSet<String> = ["amark-diagram-1.png".to_string()].into();
        let ws = fx.root.join("ws");
        let docs = fx.root.join("ws/docs");
        prepare(md, &StageCtx { doc_dir: Some(&docs), folder: Some(&ws), approved_hosts: &approved, staging: &fx.staging, bare_names: &bare, nonce: "N0" }).await
    }

    #[tokio::test]
    async fn stages_permitted_and_skips_the_rest() {
        let f = fx();
        let md = format!(
            "![ok](pics/a.png)\n\n![top](../top.png)\n\n![ab](/{}/outside/b.png \"t\")\n\n![etc](/etc/hosts)\n\n![up](../../outside/b.png)\n\n![link](link.png)\n\n![txt](notimage.png)\n\n![d](amark-diagram-1.png)\n\n![gone](missing.png)\n\n![s](file:///etc/hosts)\n\n![dd](data:image/png;base64,AAAA)\n\n![r](https://example.com/x.png)",
            f.root.display().to_string().trim_start_matches('/')
        );
        let r = run(&f, &md, &[]).await;
        assert!(r.markdown.contains("![ok](img-1.png)"), "{}", r.markdown);
        assert!(r.markdown.contains("![top](img-2.png)"));
        assert!(r.markdown.contains("![d](amark-diagram-1.png)"), "rendered diagrams are kept");
        for gone in ["a.png", "b.png", "/etc/hosts", "link.png", "notimage", "missing", "example.com", "data:image"] {
            assert!(!r.markdown.contains(gone), "{gone} must not survive:\n{}", r.markdown);
        }
        // Skipped images become their alt text.
        for alt in ["ab", "etc", "up", "link", "txt", "gone", "s", "dd", "r"] {
            assert!(r.markdown.lines().any(|l| l == alt), "{alt}:\n{}", r.markdown);
        }
        assert_eq!(r.skipped.len(), 9, "{:?}", r.skipped);
        assert!(r.skipped.iter().any(|s| s.contains("outside")));
        assert!(r.skipped.iter().any(|s| s.contains("example.com") && s.contains("allowed")));
        assert_eq!(std::fs::read(f.staging.join("img-1.png")).unwrap(), PNG);
        assert_eq!(std::fs::read_dir(&f.staging).unwrap().count(), 2, "only the two permitted images were copied");
    }

    #[tokio::test]
    async fn html_images_reference_style_and_code() {
        let f = fx();
        let md = "<img src=\"pics/a.png\" alt=\"html ok\" width=\"20\">\n\n<img src='/etc/hosts' alt='html bad'>\n\n![ref][r1]\n\n[r1]: ../../outside/b.png\n\n`![code](/etc/hosts)`\n\n```\n![fenced](/etc/hosts)\n```\n\n<p align=\"center\"><img src=\"pics/a.png\"></p>\n";
        let r = run(&f, md, &[]).await;
        assert!(r.markdown.contains("![html ok](img-1.png)"), "{}", r.markdown);
        assert!(r.markdown.contains("html bad") && !r.markdown.contains("<img"), "{}", r.markdown);
        assert!(r.markdown.contains("`![code](/etc/hosts)`") && r.markdown.contains("![fenced](/etc/hosts)"), "code is left alone");
        assert!(r.skipped.iter().any(|s| s.contains("/etc/hosts")));
        assert!(r.skipped.iter().any(|s| s.contains("b.png")), "reference-style image outside the folders: {:?}", r.skipped);
        assert!(r.markdown.contains("![](img-1.png)"), "<img> inside other html: {}", r.markdown);
    }

    /// The markers behind the tokens of `text`.
    fn untokenize(text: &str) -> Vec<String> {
        let tok = Regex::new(r"amarkN0m([0-9a-f]+)x").unwrap();
        tok.captures_iter(text).map(|c| String::from_utf8((0..c[1].len()).step_by(2).map(|i| u8::from_str_radix(&c[1][i..i + 2], 16).unwrap()).collect()).unwrap()).collect()
    }

    #[test]
    fn markers_become_tokens() {
        let md = "a <!--amark: {\"author\":\"A\"}@@hi-->x<!--amark-end--> <!--amark-ins-->y<!--amark-end-ins-->\n<!--not ours--> <!-- amark-cite {} --> <!--amark-cite {}-->";
        let t = tokenize_markers(md, "N0");
        assert!(!t.contains("<!--amark:") && !t.contains("<!--amark-end") && t.ends_with("<!--not ours--> <!-- amark-cite {} --> <!--amark-cite {}-->"), "{t}");
        assert_eq!(untokenize(&t), ["<!--amark: {\"author\":\"A\"}@@hi-->", "<!--amark-end-->", "<!--amark-ins-->", "<!--amark-end-ins-->"]);
    }

    #[test]
    fn the_shared_fixtures_tokenize_as_written() {
        for c in marker_grammar::tests::cases() {
            assert_eq!(untokenize(&tokenize_markers(&c.markdown, "N0")), c.markers, "{}", c.name);
        }
    }
}
