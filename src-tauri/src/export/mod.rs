//! Export through `pandoc` (Word, HTML) and `pandoc` + `typst` (PDF).
//!
//! The frontend sends the Markdown to export (with `<!--amark...-->` comment and track-change
//! markers in it). `lua/amark_markers.lua`, our own pandoc filter, turns the markers into Word
//! comments / tracked changes (or notes / ins / del for HTML and PDF). After pandoc has written a
//! .docx, `docx::finish_comments` adds `commentsExtended.xml` so replies show up as threads (and the
//! relationships of links inside comments).
//! Nothing here is copied from another product; pandoc and typst are found on `PATH` or in the
//! usual install locations and are never bundled.

mod docx;
pub mod sanitize;
pub mod stage;

use crate::error::{AppError, AppResult};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

const FILTER: &str = include_str!("lua/amark_markers.lua");
pub const INSTALL_HINT: &str = "Install them with: brew install pandoc typst";

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Docx,
    Pdf,
    Html,
}

impl Format {
    pub fn extension(self) -> &'static str {
        match self {
            Format::Docx => "docx",
            Format::Pdf => "pdf",
            Format::Html => "html",
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportRequest {
    pub markdown: String,
    pub format: Format,
    pub output: String,
    #[serde(default)]
    pub include_comments: bool,
    #[serde(default)]
    pub include_track_changes: bool,
    /// Used as the document title when the Markdown has no front matter title.
    pub title: Option<String>,
    /// Folder relative image links are resolved against (the document's folder).
    pub resource_dir: Option<String>,
    /// The open folder: local images inside it (besides the document's folder) may be exported.
    #[serde(default)]
    pub folder: Option<String>,
    /// Hosts the user allowed for this document: only their remote images are downloaded and exported.
    #[serde(default)]
    pub approved_hosts: Vec<String>,
    /// The document being exported (its file, when it has one): the output may never be this file.
    #[serde(default)]
    pub source: Option<String>,
    /// Pictures the Markdown refers to by bare file name (diagrams the webview rendered to PNG).
    #[serde(default)]
    pub images: Vec<ExportImage>,
}

#[derive(Debug, Deserialize)]
pub struct ExportImage {
    /// File name only (letters, digits, `.`, `_`, `-`).
    pub name: String,
    /// Base64 of the file's bytes.
    pub data: String,
}

/// Writes the staged pictures into `dir`; returns how many. Names with a path or odd characters are refused.
fn stage_images(images: &[ExportImage], dir: &Path) -> AppResult<usize> {
    use base64::Engine;
    if images.is_empty() {
        return Ok(0);
    }
    std::fs::create_dir_all(dir)?;
    for img in images {
        let ok = !img.name.is_empty() && !img.name.starts_with('.') && img.name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
        if !ok {
            return Err(AppError::Invalid(format!("bad picture name {:?}", img.name)));
        }
        let bytes = base64::engine::general_purpose::STANDARD.decode(img.data.as_bytes()).map_err(|e| AppError::Invalid(format!("bad picture data for {}: {e}", img.name)))?;
        std::fs::write(dir.join(&img.name), bytes)?;
    }
    Ok(images.len())
}

/// Refuses outputs that would destroy the source: the source file itself (compared canonically, so
/// symlinks and `..` do not hide it) and Markdown/text extensions, which no export format produces.
pub fn check_output(output: &Path, source: Option<&Path>) -> AppResult<()> {
    let ext = output.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    if matches!(ext.as_str(), "md" | "markdown" | "mdown" | "mkd" | "mdx" | "txt") {
        return Err(AppError::Invalid(format!("{} looks like a Markdown/text file; an export would overwrite a source document. Choose a .docx, .pdf or .html name.", output.display())));
    }
    if let Some(src) = source {
        let canon = |p: &Path| crate::fs::canonical_path(p);
        if canon(output) == canon(src) {
            return Err(AppError::Invalid(format!("{} is the document being exported; choose another file name.", output.display())));
        }
    }
    Ok(())
}

/// Copies `from` next to `output` (same directory, so the rename is atomic), fsyncs, then renames over it:
/// a failure leaves the old output untouched and never a truncated file.
fn publish(from: &Path, output: &Path) -> AppResult<()> {
    use std::io::Write;
    let dir = output.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let mut tmp = tempfile::Builder::new().prefix(".amark-export-").suffix(".tmp").tempfile_in(dir)?;
    let mut src = std::fs::File::open(from)?;
    std::io::copy(&mut src, tmp.as_file_mut())?;
    tmp.as_file_mut().flush()?;
    tmp.as_file().sync_all()?;
    tmp.persist(output).map_err(|e| AppError::Io(e.error))?;
    Ok(())
}

#[derive(Debug, Serialize)]
pub struct ExportResult {
    pub path: String,
    pub format: Format,
    pub warnings: Vec<String>,
    /// Images (and other resources) the export left out because they are not permitted: outside the
    /// document's folder and the open folder, from a host the user did not allow, not images, ...
    pub skipped: Vec<String>,
    pub bytes: u64,
}

#[derive(Debug, Serialize, Clone)]
pub struct ToolStatus {
    pub path: Option<String>,
    pub version: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ExportStatus {
    pub pandoc: ToolStatus,
    pub typst: ToolStatus,
    pub install_hint: &'static str,
}

// ---- finding the tools ----

/// A tool that is found and runs (an inactive version-manager shim is found but does not run; the
/// search then continues with the next place).
async fn usable_tool(name: &str) -> Option<PathBuf> {
    crate::tools::find_working(name).await.map(|(c, _)| c.path)
}

#[tauri::command]
pub async fn export_status() -> ExportStatus {
    // A tool that is found but does not run (for example an inactive version-manager shim) counts as missing.
    let usable = |w: Option<(crate::tools::Candidate, String)>| match w {
        Some((c, v)) => ToolStatus { path: Some(c.path.display().to_string()), version: Some(v) },
        None => ToolStatus { path: None, version: None },
    };
    let (p, t) = (crate::tools::find_working("pandoc").await, crate::tools::find_working("typst").await);
    ExportStatus { pandoc: usable(p), typst: usable(t), install_hint: INSTALL_HINT }
}

#[tauri::command]
pub async fn export_pick_path(app: tauri::AppHandle, default_name: String, dir: Option<String>, format: Format) -> AppResult<Option<String>> {
    use tauri_plugin_dialog::DialogExt;
    let label = match format {
        Format::Docx => "Word document",
        Format::Pdf => "PDF",
        Format::Html => "HTML",
    };
    let mut b = app.dialog().file().set_title("Export").set_file_name(default_name).add_filter(label, &[format.extension()]);
    if let Some(d) = dir {
        b = b.set_directory(d);
    }
    Ok(b.blocking_save_file().and_then(|p| p.into_path().ok()).map(|p| p.display().to_string()))
}

// ---- running pandoc ----

fn author_name() -> String {
    for var in ["AMARK_AUTHOR", "PANDOC_COMMENT_AUTHOR"] {
        if let Ok(v) = std::env::var(var) {
            if !v.trim().is_empty() {
                return v;
            }
        }
    }
    if let Ok(out) = std::process::Command::new("id").arg("-F").output() {
        let s = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        if out.status.success() && !s.is_empty() {
            return s;
        }
    }
    std::env::var("USER").ok().filter(|u| !u.is_empty()).unwrap_or_else(|| "AMark".into())
}

/// Pandoc command line (without the program) for a request; pure so it can be tested. `staging`
/// is the only place pandoc may look for images (and typst's root): every permitted image was copied
/// there by [`stage::prepare`] and the Markdown refers to the copies.
pub fn pandoc_args(req: &ExportRequest, input: &Path, filter: &Path, output: &Path, staging: &Path) -> Vec<String> {
    let mut a: Vec<String> = vec![
        "-f".into(),
        // `-raw_attribute`: a document must not smuggle raw typst / OpenXML into the output. Raw HTML
        // stays readable (`<p align="center">` is formatting, not text): the docx and typst writers drop
        // it, and the HTML export is sanitised in Rust (`sanitize`). AMark's comment markers are HTML
        // comments; `stage::tokenize_markers` hides them from the reader and the Lua filter restores them.
        "markdown-smart-raw_attribute+lists_without_preceding_blankline+task_lists".into(),
        "--lua-filter".into(),
        filter.display().to_string(),
        "-o".into(),
        output.display().to_string(),
        format!("--resource-path={}", staging.display()),
    ];
    if let Some(title) = req.title.as_deref().filter(|t| !t.is_empty()) {
        a.push("-M".into());
        a.push(format!("pagetitle={title}"));
    }
    match req.format {
        Format::Docx => {
            a.extend(["-t".into(), "docx".into()]);
        }
        Format::Html => {
            // MathML needs no script and no stylesheet, so the standalone file stays self-contained.
            a.extend(["-t".into(), "html5".into(), "-s".into(), "--embed-resources".into(), "--math-method=mathml".into()]);
        }
        Format::Pdf => {
            // Typst source only; AMark runs typst itself (see `typst_args`) so its root can be the
            // staging folder, with the images referred to by relative name.
            a.extend(["-t".into(), "typst".into(), "-s".into()]);
        }
    }
    a.push(input.display().to_string());
    a
}

/// `typst compile` command line: the root is the staging folder, the only place it may read from.
pub fn typst_args(source: &Path, output: &Path, staging: &Path) -> Vec<String> {
    vec!["compile".into(), "--root".into(), staging.display().to_string(), source.display().to_string(), output.display().to_string()]
}

async fn run_with_timeout(mut cmd: Command, limit: Duration) -> AppResult<(bool, String)> {
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    let mut child = cmd.spawn()?;
    let mut stderr = child.stderr.take().ok_or_else(|| AppError::Other("no stderr".into()))?;
    let reader = tokio::spawn(async move {
        let mut s = String::new();
        let _ = stderr.read_to_string(&mut s).await;
        s
    });
    match tokio::time::timeout(limit, child.wait()).await {
        Ok(status) => {
            let status = status?;
            Ok((status.success(), reader.await.unwrap_or_default()))
        }
        Err(_) => {
            let _ = child.kill().await;
            Err(AppError::Other(format!("pandoc did not finish within {} s and was stopped", limit.as_secs())))
        }
    }
}

/// Last useful lines of pandoc's stderr.
fn tidy(stderr: &str) -> String {
    let lines: Vec<&str> = stderr.lines().filter(|l| !l.trim().is_empty()).collect();
    let tail = if lines.len() > 12 { &lines[lines.len() - 12..] } else { &lines[..] };
    tail.join("\n")
}

#[tauri::command]
pub async fn export_document(req: ExportRequest) -> AppResult<ExportResult> {
    let Some(pandoc) = usable_tool("pandoc").await else {
        return Err(AppError::Other(format!("pandoc was not found. {INSTALL_HINT}")));
    };
    let typst = if req.format == Format::Pdf {
        match usable_tool("typst").await {
            Some(t) => Some(t),
            None => return Err(AppError::Other(format!("typst was not found (PDF export needs it). {INSTALL_HINT}"))),
        }
    } else {
        None
    };
    let output = PathBuf::from(&req.output);
    check_output(&output, req.source.as_deref().map(Path::new))?;
    if output.is_dir() {
        return Err(AppError::Invalid(format!("{} is a folder; give a file path ending in .{}", req.output, req.format.extension())));
    }
    if let Some(parent) = output.parent().filter(|p| !p.as_os_str().is_empty()) {
        if !parent.is_dir() {
            return Err(AppError::Invalid(format!("the folder {} does not exist", parent.display())));
        }
    }
    let work = tempfile::tempdir()?;
    let input = work.path().join("input.md");
    let filter = work.path().join("amark_markers.lua");
    let manifest = work.path().join("threads.json");
    // Pandoc writes next to the destination first, so a failed export never clobbers an old file.
    let tmp_out = work.path().join(format!("out.{}", req.format.extension()));
    std::fs::write(&filter, FILTER)?;
    let staged_dir = work.path().join("staged");
    // Pandoc extracts media into $TMPDIR and typst reads it from there; keep that inside the
    // staging folder so typst's root can be the staging folder alone.
    let scratch = staged_dir.join("tmp");
    std::fs::create_dir_all(&scratch)?;
    stage_images(&req.images, &staged_dir)?;
    // Only permitted images reach pandoc; the Markdown it reads refers to copies in `staged_dir`.
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let bare_names: std::collections::HashSet<String> = req.images.iter().map(|i| i.name.clone()).collect();
    let doc_dir = req.resource_dir.as_deref().map(Path::new);
    let folder = req.folder.as_deref().map(Path::new);
    let prepared = stage::prepare(&req.markdown, &stage::StageCtx { doc_dir, folder, approved_hosts: &req.approved_hosts, staging: &staged_dir, bare_names: &bare_names, nonce: &nonce }).await;
    std::fs::write(&input, &prepared.markdown)?;

    // PDF: pandoc writes typst source into the staging folder, typst compiles it into `tmp_out`.
    let typ_source = staged_dir.join("document.typ");
    let pandoc_out = if req.format == Format::Pdf { typ_source.clone() } else { tmp_out.clone() };
    let args = pandoc_args(&req, &input, &filter, &pandoc_out, &staged_dir);
    let mut cmd = Command::new(&pandoc);
    cmd.args(&args)
        .current_dir(&staged_dir)
        .env("TMPDIR", &scratch)
        .env("AMARK_MARKER_NONCE", &nonce)
        .env("AMARK_EXPORT_FORMAT", req.format.extension())
        .env("AMARK_EXPORT_COMMENTS", if req.include_comments { "1" } else { "0" })
        .env("AMARK_EXPORT_TC", if req.include_track_changes { "1" } else { "0" })
        .env("AMARK_AUTHOR", author_name())
        .env("AMARK_THREAD_MANIFEST", &manifest);
    // typst may live beside pandoc, and the filters may call other tools: give pandoc the login-shell PATH.
    cmd.env("PATH", crate::tools::child_path(typst.as_deref().or(Some(pandoc.as_path()))));
    let (ok, stderr) = run_with_timeout(cmd, Duration::from_secs(120)).await?;
    if !ok || !pandoc_out.exists() {
        return Err(AppError::Other(format!("pandoc failed:\n{}", tidy(&stderr))));
    }
    if req.format == Format::Pdf {
        let typst = typst.as_deref().ok_or_else(|| AppError::Other("typst was not found".into()))?;
        let mut tc = Command::new(typst);
        tc.args(typst_args(&typ_source, &tmp_out, &staged_dir)).current_dir(&staged_dir).env("PATH", crate::tools::child_path(Some(typst)));
        let (tok, terr) = run_with_timeout(tc, Duration::from_secs(120)).await?;
        if !tok || !tmp_out.exists() {
            return Err(AppError::Other(format!("typst failed:\n{}", tidy(&terr))));
        }
    }
    let skipped = prepared.skipped;
    let mut warnings: Vec<String> = skipped.iter().map(|s| format!("image left out: {s}")).collect();
    warnings.extend(stderr.lines().filter(|l| l.contains("[WARNING]")).map(|l| l.trim().to_owned()));
    if req.format == Format::Docx && req.include_comments {
        // No manifest (no comments) is fine: there is then nothing to thread.
        let threads = std::fs::read_to_string(&manifest).unwrap_or_default();
        if let Err(e) = docx::finish_comments(&tmp_out, &threads) {
            warnings.push(format!("comments could not be finished (reply threads, links): {e}"));
        }
    }
    if req.format == Format::Html {
        // Raw HTML from the document went through pandoc untouched: clean the page before it is saved.
        let page = std::fs::read_to_string(&tmp_out)?;
        std::fs::write(&tmp_out, sanitize::clean_document(&page))?;
    }
    publish(&tmp_out, &output)?;
    let bytes = std::fs::metadata(&output).map(|m| m.len()).unwrap_or(0);
    Ok(ExportResult { path: output.display().to_string(), format: req.format, warnings, skipped, bytes })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn req(format: Format) -> ExportRequest {
        ExportRequest {
            markdown: String::new(),
            format,
            output: "out".into(),
            include_comments: true,
            include_track_changes: true,
            title: Some("Doc".into()),
            resource_dir: Some("/tmp/res".into()),
            folder: None,
            approved_hosts: vec![],
            source: None,
            images: vec![],
        }
    }

    #[test]
    fn args_per_format() {
        let (i, f, o, st) = (Path::new("/w/in.md"), Path::new("/w/f.lua"), Path::new("/w/out"), Path::new("/w/staged"));
        let docx = pandoc_args(&req(Format::Docx), i, f, o, st);
        assert!(docx.windows(2).any(|w| w == ["-t", "docx"]));
        assert!(docx.contains(&"--lua-filter".to_string()));
        assert!(docx.contains(&"--resource-path=/w/staged".to_string()), "images come from the staging folder only");
        assert!(!docx.iter().any(|a| a.contains("/tmp/res")), "the document's own folder is not searched");
        assert_eq!(docx.last().unwrap(), "/w/in.md");
        let pdf = pandoc_args(&req(Format::Pdf), i, f, o, st);
        assert!(pdf.windows(2).any(|w| w == ["-t", "typst"]) && !pdf.iter().any(|a| a.starts_with("--pdf-engine")));
        assert_eq!(typst_args(Path::new("/w/staged/document.typ"), Path::new("/w/o.pdf"), st), ["compile", "--root", "/w/staged", "/w/staged/document.typ", "/w/o.pdf"]);
        for a in [&docx, &pdf] {
            assert!(a.contains(&"markdown-smart-raw_attribute+lists_without_preceding_blankline+task_lists".to_string()));
        }
        let html = pandoc_args(&req(Format::Html), i, f, o, st);
        assert!(html.contains(&"--embed-resources".to_string()) && html.contains(&"--math-method=mathml".to_string()));
    }

    #[test]
    fn staged_pictures_are_written_by_bare_name_only() {
        use base64::Engine;
        let d = tempfile::tempdir().unwrap();
        let data = base64::engine::general_purpose::STANDARD.encode(b"png-bytes");
        let ok = vec![ExportImage { name: "amark-diagram-1.png".into(), data: data.clone() }];
        assert_eq!(stage_images(&ok, d.path()).unwrap(), 1);
        assert_eq!(fs::read(d.path().join("amark-diagram-1.png")).unwrap(), b"png-bytes");
        for bad in ["../x.png", "a/b.png", ".hidden", "", "sp ace.png"] {
            assert!(stage_images(&[ExportImage { name: bad.into(), data: data.clone() }], d.path()).is_err(), "{bad}");
        }
        assert!(stage_images(&[ExportImage { name: "x.png".into(), data: "!!!".into() }], d.path()).is_err());
    }

    #[test]
    fn output_may_not_be_the_source_or_a_markdown_file() {
        let d = tempfile::tempdir().unwrap();
        let src = d.path().join("note.md");
        fs::write(&src, "# keep me").unwrap();
        assert!(check_output(&src, Some(&src)).is_err(), "markdown extension");
        let odd = d.path().join("note.docx");
        fs::write(&odd, "x").unwrap();
        assert!(check_output(&odd, Some(&odd)).is_err(), "same file");
        let link = d.path().join("link.docx");
        std::os::unix::fs::symlink(&odd, &link).unwrap();
        assert!(check_output(&link, Some(&odd)).is_err(), "symlink to the source");
        assert!(check_output(&d.path().join("out.docx"), Some(&src)).is_ok());
        assert!(check_output(&d.path().join("out.pdf"), None).is_ok());
    }

    #[test]
    fn publish_replaces_atomically_and_leaves_no_temp() {
        let d = tempfile::tempdir().unwrap();
        let from = d.path().join("built.bin");
        let out = d.path().join("out.docx");
        fs::write(&from, "new").unwrap();
        fs::write(&out, "old").unwrap();
        publish(&from, &out).unwrap();
        assert_eq!(fs::read_to_string(&out).unwrap(), "new");
        assert_eq!(fs::read_dir(d.path()).unwrap().count(), 2);
        assert!(publish(&d.path().join("missing"), &out).is_err());
        assert_eq!(fs::read_to_string(&out).unwrap(), "new", "a failed publish leaves the old output");
    }

    #[test]
    fn missing_tool_message_names_brew() {
        assert!(INSTALL_HINT.contains("brew install pandoc typst"));
    }

    #[test]
    fn filter_is_embedded() {
        let prefix = format!("local PREFIX = \"{}\"", crate::marker_grammar::PREFIX);
        assert!(FILTER.contains(&prefix) && FILTER.contains("comment-start"));
    }

    /// Runs only where pandoc is installed (set AMARK_PANDOC or put it on PATH).
    #[tokio::test]
    async fn docx_export_end_to_end() {
        let works = crate::tools::find("pandoc").is_some_and(|p| std::process::Command::new(p).arg("--version").output().is_ok_and(|o| o.status.success()));
        if !works {
            eprintln!("pandoc not installed; skipping");
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("o.docx");
        let md = "# Title\n\nHello <!--amark: {\"author\":\"Ann\",\"time\":\"2026-01-01T00:00:00Z\"}@@First\\nline-->anchored<!--amark-end--><!--amark-reply: {\"author\":\"Bob\",\"time\":\"2026-01-02T00:00:00Z\"}@@Agreed--> and <!--amark-ins-->added<!--amark-end-ins--> and <!--amark-del-->removed<!--amark-end-del-->. Also <!--amark: mail me @@ here-->anon<!--amark-end-->.\n";
        let r = ExportRequest { markdown: md.to_string(), format: Format::Docx, output: out.display().to_string(), include_comments: true, include_track_changes: true, title: None, resource_dir: None, folder: None, approved_hosts: vec![], source: None, images: vec![] };
        let res = export_document(r).await.unwrap();
        assert!(res.bytes > 0);
        let z = fs::File::open(&out).unwrap();
        let mut zip = zip::ZipArchive::new(z).unwrap();
        let mut read = |n: &str| {
            let mut s = String::new();
            std::io::Read::read_to_string(&mut zip.by_name(n).unwrap(), &mut s).unwrap();
            s
        };
        let doc = read("word/document.xml");
        assert!(doc.contains("<w:ins ") && doc.contains("<w:del "), "{doc}");
        let comments = read("word/comments.xml");
        assert!(comments.contains("Ann") && comments.contains("Bob") && comments.contains("Agreed"));
        assert!(comments.contains("mail me @@ here"), "an anonymous body containing @@ stays whole: {comments}");
        let ext = read("word/commentsExtended.xml");
        assert!(ext.contains("paraIdParent"));
    }

    /// A comment around a block of its own becomes a Word comment too, and a citation comment
    /// written without the space is no marker.
    #[tokio::test]
    async fn docx_export_reads_block_comments_and_leaves_citations_out() {
        if !tool_works("pandoc") {
            eprintln!("pandoc not installed; skipping");
            return;
        }
        let md = "Hello <!--amark: {\"author\":\"Ann\"}@@one-->anchored<!--amark-end--> here.\n\n\
                  <!--amark: {\"author\":\"Eve\"}@@block-->\n\nOwn line.\n\n<!--amark-end-->\n\n\
                  Cited.<!--amark-cite {\"source\":\"src_0123456789abcdef\"}--> Done.\n";
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("o.docx");
        let r = ExportRequest { markdown: md.to_string(), format: Format::Docx, output: out.display().to_string(), include_comments: true, include_track_changes: true, title: None, resource_dir: None, folder: None, approved_hosts: vec![], source: None, images: vec![] };
        export_document(r).await.unwrap();
        let mut zip = zip::ZipArchive::new(fs::File::open(&out).unwrap()).unwrap();
        let mut read = |n: &str| {
            let mut s = String::new();
            std::io::Read::read_to_string(&mut zip.by_name(n).unwrap(), &mut s).unwrap();
            s
        };
        let comments = read("word/comments.xml");
        for text in ["Ann", "one", "Eve", "block"] {
            assert!(comments.contains(text), "{text}: {comments}");
        }
        assert_eq!(comments.matches("<w:comment ").count(), 2, "{comments}");
        let doc = read("word/document.xml");
        assert!(!doc.contains("amark-cite") && !doc.contains("src_0123456789abcdef"), "{doc}");
        assert!(doc.contains("Own line.") && doc.contains("Done."), "{doc}");
    }

    /// Comment bodies become formatted runs (bold, italic, code, link, line break), nothing in them
    /// can fetch or inject; tracked changes carry the author and time their markers name.
    #[tokio::test]
    async fn docx_comment_formatting_and_tracked_change_authorship() {
        if !tool_works("pandoc") {
            eprintln!("pandoc not installed; skipping");
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("o.docx");
        std::fs::write(dir.path().join("secret.png"), png()).unwrap();
        let body = "**bold** and *italic* with `co<de>` and [the site](https://example.org/a?x=1&y=2)\\n- not a list, 1. nor this\\n![pic](secret.png) [evil](javascript:alert(1)) <b>raw</b> snake_case_name C:\\\\temp";
        let md = format!(
            "Text <!--amark: {{\"author\":\"Ann\",\"time\":\"2026-01-01T10:00:00Z\"}}@@{body}-->anchored<!--amark-end--><!--amark-reply: {{\"author\":\"Bob\",\"time\":\"yesterday\"}}@@see [docs](https://example.org/docs)--> end.\n\n\
             <!--amark-ins: {{\"author\":\"Carol \\u003cc\\u0040x\\u003e\",\"time\":\"2026-02-03T04:05:06+01:00\"}}-->by carol<!--amark-end-ins--> and <!--amark-del: {{\"author\":\"Dan\",\"time\":\"2025-12-31T23:00:00Z\"}}-->gone<!--amark-end-del--> and <!--amark-ins-->plain<!--amark-end-ins-->.\n\n\
             <!--amark-ins: {{\"author\":\"Eve\",\"time\":\"2026-03-01T00:00:00Z\"}}-->\n\nfirst paragraph\n\nsecond paragraph\n\n<!--amark-end-ins-->\n"
        );
        let r = ExportRequest { markdown: md, format: Format::Docx, output: out.display().to_string(), include_comments: true, include_track_changes: true, title: None, resource_dir: Some(dir.path().display().to_string()), folder: None, approved_hosts: vec![], source: None, images: vec![] };
        let res = export_document(r).await.unwrap();
        assert!(res.warnings.iter().all(|w| !w.contains("could not be finished")), "{:?}", res.warnings);
        let mut zip = zip::ZipArchive::new(fs::File::open(&out).unwrap()).unwrap();
        let media = (0..zip.len()).filter(|i| zip.by_index(*i).map(|f| f.name().is_ok_and(|n| n.starts_with("word/media/"))).unwrap_or(false)).count();
        assert_eq!(media, 0, "a picture named in a comment is never embedded");
        let mut read = |n: &str| {
            let mut s = String::new();
            std::io::Read::read_to_string(&mut zip.by_name(n).unwrap(), &mut s).unwrap();
            s
        };
        let comments = read("word/comments.xml");
        let run_of = |text: &str| {
            let at = comments.find(&format!(">{text}</w:t>")).unwrap_or_else(|| panic!("no run {text}:\n{comments}"));
            comments[comments[..at].rfind("<w:r>").unwrap()..at].to_owned()
        };
        assert!(run_of("bold").contains("<w:b />"));
        assert!(run_of("italic").contains("<w:i />"));
        assert!(run_of("co&lt;de&gt;").contains("VerbatimChar"));
        assert!(comments.contains("<w:br />") && comments.contains("<w:hyperlink r:id="), "{comments}");
        assert!(comments.contains(">- not a list, 1. nor this</w:t>") && !comments.contains("<w:numPr"), "a line starting with a dash stays text:\n{comments}");
        assert!(comments.contains("snake_case_name") && comments.contains("pic") && comments.contains("evil") && comments.contains("&lt;b&gt;") && comments.contains("C:\\temp"), "{comments}");
        assert!(!comments.contains("javascript:") && !comments.contains("secret.png") && !comments.contains("**"), "{comments}");
        assert!(comments.contains("w:date=\"2026-01-01T10:00:00Z\"") && !comments.contains("yesterday"), "{comments}");
        // every id the comments refer to is declared for the comments part itself
        let rels = read("word/_rels/comments.xml.rels");
        let ids: Vec<&str> = comments.split("r:id=\"").skip(1).filter_map(|s| s.split('"').next()).collect();
        assert_eq!(ids.len(), 2, "{comments}");
        for id in ids {
            assert!(rels.contains(&format!("Id=\"{id}\"")), "{id}: {rels}");
        }
        assert!(rels.contains("https://example.org/docs") && !rels.contains("javascript"));
        assert!(read("word/commentsExtended.xml").contains("paraIdParent"));

        let doc = read("word/document.xml");
        let change = |tag: &str, text: &str| {
            let at = doc.find(&format!(">{text}</w:")).unwrap_or_else(|| panic!("no text {text}:\n{doc}"));
            let start = doc[..at].rfind(&format!("<w:{tag} ")).unwrap_or_else(|| panic!("{text} is not in w:{tag}:\n{doc}"));
            doc[start..start + doc[start..].find('>').unwrap()].to_owned()
        };
        let carol = change("ins", "by carol");
        assert!(carol.contains("w:author=\"Carol &lt;c@x&gt;\"") && carol.contains("w:date=\"2026-02-03T04:05:06+01:00\""), "{carol}");
        let dan = change("del", "gone");
        assert!(dan.contains("w:author=\"Dan\"") && dan.contains("2025-12-31T23:00:00Z"), "{dan}");
        let plain = change("ins", "plain");
        assert!(!plain.contains("Carol") && !plain.contains("Dan") && plain.contains("w:date=\"20"), "the exporting user and time: {plain}");
        let eve = doc.matches("w:author=\"Eve\"").count();
        assert!(eve >= 2, "a change over several paragraphs keeps its author in each: {eve}\n{doc}");
    }

    fn tool_works(name: &str) -> bool {
        crate::tools::find(name).is_some_and(|p| std::process::Command::new(p).arg("--version").output().is_ok_and(|o| o.status.success()))
    }

    fn png() -> Vec<u8> {
        use base64::Engine;
        base64::engine::general_purpose::STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==").unwrap()
    }

    /// Images: permitted ones are embedded, others are left out and reported, raw HTML never reaches the output.
    #[tokio::test]
    async fn export_only_embeds_permitted_images() {
        if !tool_works("pandoc") {
            eprintln!("pandoc not installed; skipping");
            return;
        }
        let t = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(t.path()).unwrap();
        std::fs::create_dir_all(root.join("ws")).unwrap();
        std::fs::create_dir_all(root.join("outside")).unwrap();
        std::fs::write(root.join("ws/in.png"), png()).unwrap();
        std::fs::write(root.join("outside/out.png"), png()).unwrap();
        let md = String::from(
            "# T\n\n![inside](in.png)\n\n![secret](../outside/out.png)\n\n![hosts](/etc/hosts)\n\n![remote](https://example.invalid/x.png)\n\n<script>alert(1)</script>\n\nText <!--amark: {\"author\":\"A\"}@@c-->anchored<!--amark-end--> end.\n"
        );
        let mut formats = vec![Format::Docx, Format::Html];
        if tool_works("typst") {
            formats.push(Format::Pdf);
        }
        for format in formats {
            let out = root.join(format!("o.{}", format.extension()));
            let r = ExportRequest {
                markdown: md.clone(),
                format,
                output: out.display().to_string(),
                include_comments: true,
                include_track_changes: true,
                title: None,
                resource_dir: Some(root.join("ws").display().to_string()),
                folder: Some(root.join("ws").display().to_string()),
                approved_hosts: vec![],
                source: None,
                images: vec![],
            };
            let res = export_document(r).await.unwrap_or_else(|e| panic!("{format:?}: {e}"));
            assert_eq!(res.skipped.len(), 3, "{format:?}: {:?}", res.skipped);
            assert!(res.skipped.iter().any(|s| s.contains("../outside/out.png")) && res.skipped.iter().any(|s| s.contains("/etc/hosts")) && res.skipped.iter().any(|s| s.contains("example.invalid")));
            match format {
                Format::Docx => {
                    let mut zip = zip::ZipArchive::new(fs::File::open(&out).unwrap()).unwrap();
                    let media = (0..zip.len()).filter(|i| zip.by_index(*i).map(|f| f.name().is_ok_and(|n| n.starts_with("word/media/"))).unwrap_or(false)).count();
                    assert_eq!(media, 1, "only the permitted image is embedded");
                    let mut doc = String::new();
                    std::io::Read::read_to_string(&mut zip.by_name("word/document.xml").unwrap(), &mut doc).unwrap();
                    assert!(doc.contains("commentRangeStart"), "comments still work");
                }
                Format::Html => {
                    let html = fs::read_to_string(&out).unwrap();
                    assert!(!html.contains("<script>alert"), "raw HTML is not passed through");
                    assert_eq!(html.matches("data:image/png").count(), 1, "one embedded image");
                    assert!(!html.contains("/etc/hosts") && !html.contains("example.invalid"));
                }
                Format::Pdf => {
                    let bytes = fs::read(&out).unwrap();
                    assert!(bytes.starts_with(b"%PDF"));
                }
            }
        }
    }

    /// The Markdown parser AMark resolves images with and pandoc's own do not agree on everything
    /// (pandoc reads Markdown inside `<div>` / `<span>`, the other treats the block as HTML). Whatever
    /// the first one misses, pandoc must still not open a path or a URL the document chose: the
    /// filter drops every image that is not a staged file, and every raw tag that loads something.
    #[tokio::test]
    async fn pandoc_reads_nothing_the_document_names_itself() {
        if !tool_works("pandoc") {
            eprintln!("pandoc not installed; skipping");
            return;
        }
        let t = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(t.path()).unwrap();
        fs::create_dir_all(root.join("ws")).unwrap();
        fs::create_dir_all(root.join("outside")).unwrap();
        fs::write(root.join("ws/in.png"), png()).unwrap();
        // Outside the document's folder: a picture and a text file with a recognisable content.
        let secret_png = root.join("outside/private.png");
        fs::write(&secret_png, png()).unwrap();
        let secret_txt = root.join("outside/secret.txt");
        fs::write(&secret_txt, "TOPSECRET-0123456789").unwrap();
        // "VE9QU0VDUkVU" is base64 of "TOPSECRET".
        let leaked = |s: &str| s.contains("TOPSECRET") || s.contains("VE9QU0VDUkVU");
        let (p, x) = (secret_png.display(), secret_txt.display());
        let md = format!(
            "---\ntitle: \"T ![m]({p})\"\n---\n\nOk ![good](in.png)\n\n<div>\n![in div]({p})\n</div>\n\n<div>\n![txt]({x})\n</div>\n\n<span>![in span]({p})</span>\n\n\
             <div>\n![remote](http://127.0.0.1:9/x.png)\n</div>\n\n<video src=\"{x}\" poster=\"{p}\"></video>\n\n<audio><source src=\"{x}\"></audio>\n\n\
             <input type=\"image\" src=\"{p}\">\n\n<link rel=\"stylesheet\" href=\"{x}\">\n\n<style>@import url(\"{x}\");</style>\n\n<p style=\"background:url({p})\">styled</p>\n\n\
             <svg><image href=\"{p}\" xlink:href=\"{p}\"/></svg>\n\n<object data=\"{x}\"></object>\n\nEnd.\n"
        );
        let mut formats = vec![Format::Html, Format::Docx];
        if tool_works("typst") {
            formats.push(Format::Pdf);
        }
        for format in formats {
            let out = root.join(format!("o.{}", format.extension()));
            let r = ExportRequest {
                markdown: md.clone(),
                format,
                output: out.display().to_string(),
                include_comments: true,
                include_track_changes: true,
                title: None,
                resource_dir: Some(root.join("ws").display().to_string()),
                folder: Some(root.join("ws").display().to_string()),
                approved_hosts: vec![],
                source: None,
                images: vec![],
            };
            let res = export_document(r).await.unwrap_or_else(|e| panic!("{format:?}: {e}"));
            assert!(!res.warnings.iter().any(|w| w.contains("127.0.0.1") || w.contains("Could not fetch")), "pandoc tried to fetch: {:?}", res.warnings);
            match format {
                Format::Html => {
                    let html = fs::read_to_string(&out).unwrap();
                    assert!(!leaked(&html), "a file outside the folder was embedded:\n{html}");
                    assert_eq!(html.matches("data:image/png").count(), 1, "only the staged picture is embedded:\n{html}");
                    assert!(!html.contains("outside/"), "{html}");
                    assert!(html.contains("in div") && html.contains("in span") && html.contains("End."), "alt text stays:\n{html}");
                }
                Format::Docx => {
                    let mut zip = zip::ZipArchive::new(fs::File::open(&out).unwrap()).unwrap();
                    let names: Vec<String> = (0..zip.len()).filter_map(|i| zip.by_index(i).ok().and_then(|f| f.name().ok().map(|n| n.into_owned()))).collect();
                    let media: Vec<&String> = names.iter().filter(|n| n.starts_with("word/media/")).collect();
                    assert_eq!(media.len(), 1, "only the staged picture is in the file: {media:?}");
                    let mut doc = String::new();
                    std::io::Read::read_to_string(&mut zip.by_name("word/document.xml").unwrap(), &mut doc).unwrap();
                    assert!(!leaked(&doc) && !doc.contains("outside/"), "{doc}");
                    assert!(doc.contains("in div") && doc.contains("End."));
                }
                Format::Pdf => assert!(fs::metadata(&out).unwrap().len() > 500),
            }
        }
    }

    /// A citation footnote (M5c) exports as an ordinary footnote: the link, the date and the quote,
    /// without the `amark-cite` comment or anything else that names the capture.
    #[tokio::test]
    async fn citation_footnotes_export_as_clean_footnotes() {
        if !tool_works("pandoc") {
            eprintln!("pandoc not installed; skipping");
            return;
        }
        let t = tempfile::tempdir().unwrap();
        let fixtures: serde_json::Value = serde_json::from_str(include_str!("../sources/fixtures/citations.json")).unwrap();
        // The plan's example, a second citation continued over several lines, and the grammar shown in a code block.
        let example = fixtures[0]["markdown"].as_str().unwrap();
        let md = format!(
            "{example}\nAnother.[^amark-0000000b]\n\n[^amark-0000000b]: [Second](https://example.org/second), accessed 2026-12-02:\n    \u{201C}A second quoted sentence.\u{201D}\n    <!-- amark-cite {{\"source\":\"src_ffffffffffffffff\"}} -->\n\n```\n<!-- amark-cite {{\"source\":\"src_1111111111111111\"}} -->\n```\n"
        );
        let mut formats = vec![Format::Html, Format::Docx];
        if tool_works("typst") {
            formats.push(Format::Pdf);
        }
        for format in formats {
            let out = t.path().join(format!("o.{}", format.extension()));
            let r = ExportRequest { markdown: md.clone(), format, output: out.display().to_string(), include_comments: true, include_track_changes: true, title: Some("T".into()), resource_dir: None, folder: None, approved_hosts: vec![], source: None, images: vec![] };
            export_document(r).await.unwrap_or_else(|e| panic!("{format:?}: {e}"));
            let text = match format {
                Format::Html => fs::read_to_string(&out).unwrap(),
                Format::Docx => {
                    let mut zip = zip::ZipArchive::new(fs::File::open(&out).unwrap()).unwrap();
                    let mut all = String::new();
                    for part in ["word/document.xml", "word/footnotes.xml", "word/_rels/footnotes.xml.rels"] {
                        std::io::Read::read_to_string(&mut zip.by_name(part).unwrap(), &mut all).unwrap();
                    }
                    assert!(all.matches("w:footnoteReference ").count() >= 2, "real Word footnotes:\n{all}");
                    all
                }
                Format::Pdf => {
                    assert!(fs::metadata(&out).unwrap().len() > 500);
                    continue;
                }
            };
            for want in ["https://example.org/notes", "Release notes", "accessed 2026-12-02", "Version 1.0 shipped in March 2019.", "https://example.org/second", "A second quoted sentence."] {
                assert!(text.contains(want), "{format:?}: {want} is missing:\n{text}");
            }
            assert!(!text.contains("src_0123456789abcdef") && !text.contains("src_ffffffffffffffff"), "{format:?}: the capture is not named:\n{text}");
            assert_eq!(text.matches("amark-cite").count(), 1, "{format:?}: only the one shown as code stays:\n{text}");
        }
    }

    /// Raw HTML: formatting survives in the HTML export, everything dangerous is stripped there, and the docx / typst
    /// writers keep only its text (no tags, no raw markup of any kind). Comment and track-change rendering stays intact.
    #[tokio::test]
    async fn raw_html_is_sanitised_for_html_and_dropped_for_docx_and_pdf() {
        if !tool_works("pandoc") {
            eprintln!("pandoc not installed; skipping");
            return;
        }
        let t = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(t.path()).unwrap();
        std::fs::write(root.join("in.png"), png()).unwrap();
        let md = "---\ntitle: Raw\nheader-includes: <script>alert('head')</script>\ncss: http://e.invalid/x.css\n---\n\n<p align=\"center\">centered <b>bold</b></p>\n\n<script>alert(1)</script>\n\n<div onclick=\"evil()\"><span style=\"background:url(http://e.invalid/x)\">styled</span> <iframe src=\"http://e.invalid\"></iframe></div>\n\n<img src=\"in.png\" alt=\"pic\" width=\"20\"> <img src=\"http://e.invalid/y.png\">\n\nText <!--amark: {\"author\":\"A\"}@@note-->anchored<!--amark-end--> and <!--amark-ins-->added<!--amark-end-ins--> $x^2$ [link](javascript:alert(2)) [ok](https://example.org).\n\n<!-- plain comment -->\n";
        let mut formats = vec![Format::Html, Format::Docx];
        if tool_works("typst") {
            formats.push(Format::Pdf);
        }
        for format in formats {
            let out = root.join(format!("o.{}", format.extension()));
            let r = ExportRequest {
                markdown: md.to_string(),
                format,
                output: out.display().to_string(),
                include_comments: true,
                include_track_changes: true,
                title: None,
                resource_dir: Some(root.display().to_string()),
                folder: Some(root.display().to_string()),
                approved_hosts: vec![],
                source: None,
                images: vec![],
            };
            export_document(r).await.unwrap_or_else(|e| panic!("{format:?}: {e}"));
            match format {
                Format::Html => {
                    let html = fs::read_to_string(&out).unwrap();
                    for bad in ["<script", "alert(", "onclick", "<iframe", "e.invalid", "url(", "javascript:"] {
                        assert!(!html.contains(bad), "{bad} survived:\n{html}");
                    }
                    assert!(html.contains("align=\"center\"") && html.contains("<b>bold</b>"), "{html}");
                    assert!(html.contains("styled"), "text of stripped elements stays");
                    assert_eq!(html.matches("data:image/png").count(), 1, "the staged image is embedded, the remote one is gone");
                    assert!(html.contains("<ins>added</ins>") && html.contains("<sup>[1]</sup>") && html.contains("note"), "comments and tracked changes still render:\n{html}");
                    assert!(html.contains("<math") && html.contains("https://example.org"), "{html}");
                    assert!(!html.contains("plain comment"));
                }
                Format::Docx => {
                    let mut zip = zip::ZipArchive::new(fs::File::open(&out).unwrap()).unwrap();
                    let mut doc = String::new();
                    std::io::Read::read_to_string(&mut zip.by_name("word/document.xml").unwrap(), &mut doc).unwrap();
                    assert!(doc.contains("centered") && doc.contains("bold") && doc.contains("commentRangeStart"), "{doc}");
                    for bad in ["alert", "onclick", "&lt;p", "&lt;b&gt;", "<script", "e.invalid"] {
                        assert!(!doc.contains(bad), "{bad} in docx:\n{doc}");
                    }
                }
                Format::Pdf => assert!(fs::read(&out).unwrap().starts_with(b"%PDF")),
            }
        }
    }
}
