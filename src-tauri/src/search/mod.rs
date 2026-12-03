//! Folder search: fuzzy file-name search and streaming full-text search.
//!
//! The walker is the same one the file tree uses (`ignore` crate: `.gitignore` respected, hidden
//! files, `.git` and `node_modules` skipped). Full-text search runs on its own thread, emits one
//! `search://batch` event per few files and a final `search://done`; `search_cancel` stops it.

pub mod fuzzy;

use crate::error::{AppError, AppResult};
use crate::sync::LockExt;
use ignore::overrides::OverrideBuilder;
use ignore::WalkBuilder;
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

pub const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
pub const DEFAULT_MAX_MATCHES: usize = 2_000;
const MAX_MATCHES_PER_FILE: usize = 200;
const PREVIEW_CHARS: usize = 240;
const MAX_INDEXED_FILES: usize = 100_000;

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct Flags {
    pub case_sensitive: bool,
    pub whole_word: bool,
    pub regex: bool,
}

pub fn build_regex(query: &str, flags: Flags) -> Result<Regex, String> {
    if query.is_empty() {
        return Err("empty query".into());
    }
    let mut pat = if flags.regex { query.to_owned() } else { regex::escape(query) };
    if flags.whole_word {
        pat = format!(r"\b(?:{pat})\b");
    }
    RegexBuilder::new(&pat)
        .case_insensitive(!flags.case_sensitive)
        .size_limit(10 * 1024 * 1024)
        .build()
        .map_err(|e| {
            let m = e.to_string();
            // The regex crate's messages are multi-line with a caret diagram; keep the last line.
            m.lines().rev().find(|l| l.trim_start().starts_with("error:")).map(|l| l.trim().trim_start_matches("error:").trim().to_owned()).unwrap_or(m)
        })
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct LineMatch {
    /// 1-based.
    pub line: usize,
    /// The line (shortened around the first match), without line break.
    pub text: String,
    /// Match ranges inside `text` in UTF-16 code units (what JS string offsets use).
    pub ranges: Vec<(usize, usize)>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct FileResult {
    pub path: String,
    pub rel: String,
    pub matches: Vec<LineMatch>,
    /// Total matches in the file (can exceed what `matches` lists).
    pub count: usize,
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// Matches of `re` in `text`, grouped per line.
#[cfg(test)]
pub fn match_lines(text: &str, re: &Regex, max_lines: usize) -> (Vec<LineMatch>, usize) {
    match_lines_limited(text, re, max_lines, usize::MAX, None)
}

/// Like [`match_lines`] but stops as soon as `max_total` matches were counted (the caller's remaining
/// budget) or `cancel` is set, instead of scanning the rest of the file. Returns the matches shown,
/// the number counted (never more than `max_total`) and whether the budget cut the scan short.
pub fn match_lines_limited(text: &str, re: &Regex, max_lines: usize, max_total: usize, cancel: Option<&AtomicBool>) -> (Vec<LineMatch>, usize) {
    let mut out = Vec::new();
    let mut total = 0;
    for (i, raw) in text.split('\n').enumerate() {
        if total >= max_total || (i % 256 == 0 && cancel.is_some_and(|c| c.load(Ordering::Relaxed))) {
            break;
        }
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        let found: Vec<(usize, usize)> =
            re.find_iter(line).filter(|m| !m.is_empty()).take(max_total - total).map(|m| (m.start(), m.end())).collect();
        if found.is_empty() {
            continue;
        }
        total += found.len();
        if out.len() >= max_lines {
            continue;
        }
        // Shorten long lines around the first match (on char boundaries).
        let chars: Vec<(usize, char)> = line.char_indices().collect();
        let (shown, offset_bytes, prefix) = if chars.len() > PREVIEW_CHARS {
            let first_char = chars.iter().position(|(b, _)| *b >= found[0].0).unwrap_or(0);
            let start_c = first_char.saturating_sub(60);
            let end_c = (start_c + PREVIEW_CHARS).min(chars.len());
            let sb = chars[start_c].0;
            let eb = if end_c == chars.len() { line.len() } else { chars[end_c].0 };
            let mut t = String::new();
            let pre = if start_c > 0 { "…" } else { "" };
            t.push_str(pre);
            t.push_str(&line[sb..eb]);
            if end_c < chars.len() {
                t.push('…');
            }
            (t, sb, utf16_len(pre))
        } else {
            (line.to_owned(), 0, 0)
        };
        let shown_end = offset_bytes + shown.len();
        let ranges = found
            .iter()
            .filter(|(s, e)| *s >= offset_bytes && *e <= shown_end)
            .map(|(s, e)| {
                let a = prefix + utf16_len(&line[offset_bytes..*s]);
                (a, a + utf16_len(&line[*s..*e]))
            })
            .collect();
        out.push(LineMatch { line: i + 1, text: shown, ranges });
    }
    (out, total)
}

fn is_binary(buf: &[u8]) -> bool {
    buf.iter().take(8000).any(|&b| b == 0)
}

/// Entries a search leaves out, with everything under them.
type Skip = Option<Arc<dyn Fn(&Path) -> bool + Send + Sync>>;

/// For the agent's searches (`agent`): the root may not be AMark's own data, and what of it lies
/// below the root is left out (`private_data`).
fn skip_for(root: &Path, agent: bool) -> AppResult<Skip> {
    if !agent {
        return Ok(None);
    }
    let boundary = crate::private_data::Boundary::for_agents();
    if boundary.covers_path(root) {
        return Err(AppError::Invalid(format!("{} is inside AMark's own private data or an agent's own folder, which is not searched", root.display())));
    }
    Ok(Some(Arc::new(move |p: &Path| boundary.is_place(p))))
}

fn walker(root: &Path, glob: Option<&str>, skip: Skip) -> AppResult<ignore::Walk> {
    let mut builder = WalkBuilder::new(root);
    builder
        .hidden(true)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(true)
        .ignore(true)
        .parents(true)
        .require_git(false)
        .follow_links(false)
        .sort_by_file_name(|a, b| a.to_ascii_lowercase().cmp(&b.to_ascii_lowercase()))
        .filter_entry(move |e| {
            let n = e.file_name();
            n != ".git" && n != "node_modules" && n != ".DS_Store" && !skip.as_ref().is_some_and(|s| s(e.path()))
        });
    if let Some(g) = glob.map(str::trim).filter(|g| !g.is_empty()) {
        let mut ob = OverrideBuilder::new(root);
        for part in g.split([',', ' ']).map(str::trim).filter(|p| !p.is_empty()) {
            ob.add(part).map_err(|e| AppError::Invalid(format!("bad glob '{part}': {e}")))?;
        }
        builder.overrides(ob.build().map_err(|e| AppError::Invalid(format!("bad glob: {e}")))?);
    }
    Ok(builder.build())
}

#[derive(Debug, Default, Clone, Serialize)]
pub struct Summary {
    pub files: usize,
    pub matches: usize,
    pub files_scanned: usize,
    pub truncated: bool,
    pub cancelled: bool,
}

/// Runs the search, calling `on_file` for each file with matches. Stops at `max_matches` matches in
/// total or when `cancel` is set.
pub fn run_text_search(
    root: &Path,
    re: &Regex,
    glob: Option<&str>,
    max_matches: usize,
    cancel: &AtomicBool,
    on_file: impl FnMut(FileResult),
) -> AppResult<Summary> {
    search_files_of(walker(root, glob, None)?, root, re, max_matches, cancel, on_file)
}

fn search_files_of(
    walk: ignore::Walk,
    root: &Path,
    re: &Regex,
    max_matches: usize,
    cancel: &AtomicBool,
    mut on_file: impl FnMut(FileResult),
) -> AppResult<Summary> {
    let mut sum = Summary::default();
    let mut buf = Vec::new();
    for entry in walk.flatten() {
        if cancel.load(Ordering::Relaxed) {
            sum.cancelled = true;
            break;
        }
        if !entry.file_type().is_some_and(|t| t.is_file()) {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if meta.len() > MAX_FILE_BYTES {
            continue;
        }
        buf.clear();
        let Ok(f) = std::fs::File::open(entry.path()) else { continue };
        // Bound the read itself: the file may have grown since `metadata`, or be a special file.
        if f.take(MAX_FILE_BYTES + 1).read_to_end(&mut buf).is_err() || buf.len() as u64 > MAX_FILE_BYTES || is_binary(&buf) {
            continue;
        }
        sum.files_scanned += 1;
        let text = String::from_utf8_lossy(&buf);
        let (matches, count) = match_lines_limited(&text, re, MAX_MATCHES_PER_FILE, max_matches.saturating_sub(sum.matches), Some(cancel));
        if count == 0 {
            continue;
        }
        let path = entry.path();
        let rel = path.strip_prefix(root).unwrap_or(path).display().to_string();
        sum.files += 1;
        sum.matches += count;
        on_file(FileResult { path: path.display().to_string(), rel, matches, count });
        if sum.matches >= max_matches {
            sum.truncated = true;
            break;
        }
    }
    if cancel.load(Ordering::Relaxed) {
        sum.cancelled = true;
    }
    Ok(sum)
}

// ---- file name index + fuzzy search ----

/// The latest listing: of which root, and whether for the agent.
type NameCache = Mutex<Option<((PathBuf, bool), Instant, Arc<Vec<String>>)>>;
static NAMES: OnceLock<NameCache> = OnceLock::new();

fn list_files(root: &Path, refresh: bool, agent: bool) -> AppResult<Arc<Vec<String>>> {
    // Asked before the cache: a root that has become private since is refused.
    let skip = skip_for(root, agent)?;
    let key = (root.to_path_buf(), agent);
    let cache = NAMES.get_or_init(|| Mutex::new(None));
    if !refresh {
        if let Some((r, at, files)) = cache.lock_safe().as_ref() {
            if *r == key && at.elapsed() < Duration::from_secs(10) {
                return Ok(files.clone());
            }
        }
    }
    let mut files = Vec::new();
    for entry in walker(root, None, skip)?.flatten() {
        if entry.file_type().is_some_and(|t| t.is_file()) {
            let p = entry.path();
            files.push(p.strip_prefix(root).unwrap_or(p).display().to_string());
            if files.len() >= MAX_INDEXED_FILES {
                break;
            }
        }
    }
    let files = Arc::new(files);
    *cache.lock_safe() = Some((key, Instant::now(), files.clone()));
    Ok(files)
}

#[derive(Debug, Serialize, PartialEq)]
pub struct NameHit {
    pub path: String,
    pub rel: String,
    pub score: f64,
    /// Matched char indexes in `rel`.
    pub positions: Vec<usize>,
}

#[cfg(test)]
pub fn search_names_in(root: &Path, query: &str, limit: usize, refresh: bool) -> AppResult<Vec<NameHit>> {
    names_in(root, query, limit, refresh, false)
}

fn names_in(root: &Path, query: &str, limit: usize, refresh: bool, agent: bool) -> AppResult<Vec<NameHit>> {
    let files = list_files(root, refresh, agent)?;
    let mut hits: Vec<NameHit> = Vec::new();
    for rel in files.iter() {
        if let Some(m) = fuzzy::fuzzy_match(query, rel) {
            hits.push(NameHit { path: root.join(rel).display().to_string(), rel: rel.clone(), score: m.score, positions: m.positions });
        }
    }
    hits.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal).then_with(|| a.rel.cmp(&b.rel)));
    hits.truncate(limit);
    Ok(hits)
}

// ---- jobs ----

static JOBS: OnceLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = OnceLock::new();

fn jobs() -> &'static Mutex<HashMap<String, Arc<AtomicBool>>> {
    JOBS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn check_root(root: &str) -> AppResult<PathBuf> {
    let p = PathBuf::from(root);
    if !p.is_dir() {
        return Err(AppError::Invalid(format!("not a folder: {root}")));
    }
    Ok(p)
}

#[tauri::command]
pub async fn search_names(root: String, query: String, limit: Option<usize>, refresh: Option<bool>, agent: Option<bool>) -> AppResult<Vec<NameHit>> {
    let root = check_root(&root)?;
    tokio::task::spawn_blocking(move || names_in(&root, &query, limit.unwrap_or(50).min(500), refresh.unwrap_or(false), agent.unwrap_or(false)))
        .await
        .map_err(|e| AppError::Other(e.to_string()))?
}

/// Starts a streaming full-text search under the caller-chosen `id` (so no event can arrive before
/// the caller knows it). Results arrive as `search://batch` `{id, files: FileResult[]}` events and
/// a final `search://done` `{id, summary, error?}`.
#[tauri::command]
pub fn search_text_start(
    app: AppHandle,
    id: String,
    root: String,
    query: String,
    flags: Option<Flags>,
    glob: Option<String>,
    max_matches: Option<usize>,
) -> AppResult<()> {
    let root = check_root(&root)?;
    let re = build_regex(&query, flags.unwrap_or_default()).map_err(AppError::Invalid)?;
    let cancel = Arc::new(AtomicBool::new(false));
    jobs().lock_safe().insert(id.clone(), cancel.clone());
    let job = id.clone();
    let max = max_matches.unwrap_or(DEFAULT_MAX_MATCHES).clamp(1, 20_000);
    std::thread::spawn(move || {
        let mut batch: Vec<FileResult> = Vec::new();
        let mut last = Instant::now();
        let flush = |batch: &mut Vec<FileResult>| {
            if !batch.is_empty() {
                let _ = app.emit("search://batch", serde_json::json!({"id": job, "files": std::mem::take(batch)}));
            }
        };
        // `done` is always sent, also after a panic, so the search panel never waits forever.
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            run_text_search(&root, &re, glob.as_deref(), max, &cancel, |f| {
                batch.push(f);
                if batch.len() >= 20 || last.elapsed() > Duration::from_millis(60) {
                    flush(&mut batch);
                    last = Instant::now();
                }
            })
        }));
        flush(&mut batch);
        jobs().lock_safe().remove(&job);
        let payload = match result {
            Ok(Ok(summary)) => serde_json::json!({"id": job, "summary": summary}),
            Ok(Err(e)) => serde_json::json!({"id": job, "error": e.to_string()}),
            Err(_) => {
                crate::diag::error("folder search panicked");
                serde_json::json!({"id": job, "error": "the search stopped because of an internal error"})
            }
        };
        let _ = app.emit("search://done", payload);
    });
    Ok(())
}

#[tauri::command]
pub fn search_cancel(id: String) {
    if let Some(flag) = jobs().lock_safe().get(&id) {
        flag.store(true, Ordering::Relaxed);
    }
}

#[derive(Serialize)]
pub struct TextSearchResult {
    pub files: Vec<FileResult>,
    pub summary: Summary,
}

/// Non-streaming variant (used by the `search_files` MCP tool, which sets `agent`).
#[tauri::command]
pub async fn search_text(root: String, query: String, flags: Option<Flags>, glob: Option<String>, max_matches: Option<usize>, agent: Option<bool>) -> AppResult<TextSearchResult> {
    let root = check_root(&root)?;
    let skip = skip_for(&root, agent.unwrap_or(false))?;
    let re = build_regex(&query, flags.unwrap_or_default()).map_err(AppError::Invalid)?;
    let max = max_matches.unwrap_or(200).clamp(1, 20_000);
    tokio::task::spawn_blocking(move || {
        let cancel = AtomicBool::new(false);
        let mut files = Vec::new();
        let summary = search_files_of(walker(&root, glob.as_deref(), skip)?, &root, &re, max, &cancel, |f| files.push(f))?;
        Ok(TextSearchResult { files, summary })
    })
    .await
    .map_err(|e| AppError::Other(e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn tree() -> tempfile::TempDir {
        let d = tempfile::tempdir().unwrap();
        let r = d.path();
        fs::create_dir_all(r.join("docs")).unwrap();
        fs::create_dir_all(r.join("build")).unwrap();
        fs::create_dir_all(r.join("node_modules/x")).unwrap();
        fs::write(r.join(".gitignore"), "build/\n").unwrap();
        fs::write(r.join("a.md"), "Hello World\nsecond hello line\nnothing\n").unwrap();
        fs::write(r.join("docs/b.md"), "# Title\nHELLO again, hello\r\nüñí hello ünï\n").unwrap();
        fs::write(r.join("docs/c.txt"), "no match here\n").unwrap();
        fs::write(r.join("build/ignored.md"), "hello ignored\n").unwrap();
        fs::write(r.join("node_modules/x/m.md"), "hello module\n").unwrap();
        fs::write(r.join(".hidden.md"), "hello hidden\n").unwrap();
        fs::write(r.join("bin.dat"), [b'h', b'e', b'l', b'l', b'o', 0, 1, 2]).unwrap();
        d
    }

    fn run(root: &Path, q: &str, flags: Flags, glob: Option<&str>, max: usize) -> (Vec<FileResult>, Summary) {
        let re = build_regex(q, flags).unwrap();
        let cancel = AtomicBool::new(false);
        let mut files = Vec::new();
        let s = run_text_search(root, &re, glob, max, &cancel, |f| files.push(f)).unwrap();
        (files, s)
    }

    #[test]
    fn respects_gitignore_hidden_node_modules_and_binary() {
        let d = tree();
        let (files, s) = run(d.path(), "hello", Flags::default(), None, 100);
        let rels: Vec<_> = files.iter().map(|f| f.rel.as_str()).collect();
        assert_eq!(rels, vec!["a.md", "docs/b.md"]);
        assert_eq!(s.matches, 5); // a.md: 2, b.md: 3
        assert!(!s.truncated);
    }

    #[test]
    fn flags_case_whole_word_regex() {
        let d = tree();
        let (f, _) = run(d.path(), "hello", Flags { case_sensitive: true, ..Default::default() }, None, 100);
        assert_eq!(f.iter().map(|x| x.count).sum::<usize>(), 3);
        let (f, _) = run(d.path(), "hell", Flags { whole_word: true, ..Default::default() }, None, 100);
        assert!(f.is_empty());
        let (f, _) = run(d.path(), r"h\w+o", Flags { regex: true, case_sensitive: true, ..Default::default() }, None, 100);
        assert_eq!(f.iter().map(|x| x.count).sum::<usize>(), 3);
        assert!(build_regex("(", Flags { regex: true, ..Default::default() }).is_err());
    }

    #[test]
    fn glob_filters_and_line_numbers() {
        let d = tree();
        let (f, _) = run(d.path(), "hello", Flags::default(), Some("docs/*.md"), 100);
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].rel, "docs/b.md");
        assert_eq!(f[0].matches.iter().map(|m| m.line).collect::<Vec<_>>(), vec![2, 3]);
        assert_eq!(f[0].matches[0].text, "HELLO again, hello"); // CR stripped
        assert_eq!(f[0].matches[0].ranges, vec![(0, 5), (13, 18)]);
    }

    #[test]
    fn ranges_are_utf16_offsets() {
        let d = tree();
        let (f, _) = run(d.path(), "hello", Flags::default(), Some("docs/b.md"), 100);
        let m = &f[0].matches[1];
        assert_eq!(m.text, "üñí hello ünï");
        assert_eq!(m.ranges, vec![(4, 9)]);
        // An astral char counts as two UTF-16 units.
        let re = build_regex("x", Flags::default()).unwrap();
        let (lines, _) = match_lines("😀x", &re, 10);
        assert_eq!(lines[0].ranges, vec![(2, 3)]);
    }

    #[test]
    fn caps_and_cancel() {
        let d = tree();
        let (f, s) = run(d.path(), "hello", Flags::default(), None, 2);
        assert!(s.truncated);
        assert_eq!(f.len(), 1);
        let re = build_regex("hello", Flags::default()).unwrap();
        let cancel = AtomicBool::new(true);
        let s = run_text_search(d.path(), &re, None, 100, &cancel, |_| panic!("cancelled")).unwrap();
        assert!(s.cancelled);
    }

    #[test]
    fn the_match_budget_is_applied_while_scanning_not_after() {
        let re = build_regex("a", Flags::default()).unwrap();
        // one line with 1,000,000 matches: with a budget of 5 only 5 are ever collected
        let text = "a".repeat(1_000_000);
        let (lines, count) = match_lines_limited(&text, &re, 200, 5, None);
        assert_eq!(count, 5);
        assert_eq!(lines[0].ranges.len(), 5);
        // many lines: stops at the budget
        let many = "a\n".repeat(10_000);
        let (_, count) = match_lines_limited(&many, &re, 200, 7, None);
        assert_eq!(count, 7);
        // cancellation stops the scan inside a file
        let cancel = AtomicBool::new(true);
        let (_, count) = match_lines_limited(&many, &re, 200, usize::MAX, Some(&cancel));
        assert_eq!(count, 0);
    }

    #[test]
    fn a_file_that_grew_past_the_cap_is_skipped_by_the_bounded_read() {
        let d = tempfile::tempdir().unwrap();
        fs::write(d.path().join("grown.md"), vec![b'a'; MAX_FILE_BYTES as usize]).unwrap();
        fs::write(d.path().join("exact.md"), b"a").unwrap();
        let (f, s) = run(d.path(), "a", Flags::default(), None, 100);
        assert!(f.iter().any(|x| x.rel == "exact.md"));
        assert_eq!(s.files_scanned, 2, "a file exactly at the cap is still read");
    }

    #[test]
    fn skips_big_files_and_shortens_long_lines() {
        let d = tempfile::tempdir().unwrap();
        fs::write(d.path().join("big.txt"), vec![b'a'; (MAX_FILE_BYTES + 1) as usize]).unwrap();
        let long = format!("{}needle{}", "x".repeat(500), "y".repeat(500));
        fs::write(d.path().join("long.md"), &long).unwrap();
        let (f, _) = run(d.path(), "a|needle", Flags { regex: true, ..Default::default() }, None, 100);
        assert_eq!(f.len(), 1);
        let m = &f[0].matches[0];
        assert!(m.text.chars().count() < 300 && m.text.starts_with('…') && m.text.ends_with('…'));
        let (s, e) = m.ranges[0];
        let u: Vec<u16> = m.text.encode_utf16().collect();
        assert_eq!(String::from_utf16(&u[s..e]).unwrap(), "needle");
    }

    #[test]
    fn name_search_ranks_and_ignores() {
        let d = tree();
        let hits = search_names_in(d.path(), "bmd", 10, true).unwrap();
        assert_eq!(hits[0].rel, "docs/b.md");
        assert!(search_names_in(d.path(), "ignored", 10, true).unwrap().is_empty());
        let all = search_names_in(d.path(), "", 100, true).unwrap();
        assert!(all.iter().all(|h| !h.rel.contains("node_modules") && !h.rel.starts_with("build")));
    }
}
