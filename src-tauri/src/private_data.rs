//! What agents never read or write through AMark's tools: AMark's own data. Captured pages (signed-in
//! ones included), the approval store, the database (versions, chats, trust flags), logs, the files
//! holding access tokens, and the browser panel's cookies and caches. A captured page is read through
//! the source tools, which ask the user per site; a document tool that takes any path would walk
//! round that.
//!
//! The question is asked of the file, not of the spelling: symlinks are followed (also dangling ones,
//! which a write would create the target of) and folders are compared by device and inode, so another
//! case, another Unicode form or a firmlink (`/System/Volumes/Data/...`) is the same folder. A path
//! that cannot be judged counts as private. Hard links are not seen: making one takes a shell.

use crate::fsutil::lexical_clean;
use std::collections::VecDeque;
use std::ffi::OsString;
use std::os::unix::fs::MetadataExt;
use std::path::{Component, Path, PathBuf};

/// Marks a folder of MCP configs (they hold a chat's token) in the temp directory.
pub const MCP_MARKER: &str = ".amark-mcp";
/// Most symlinks followed for one path.
const MAX_LINKS: u32 = 40;

type Identity = (u64, u64);

fn identity(p: &Path) -> Option<Identity> {
    std::fs::metadata(p).ok().map(|m| (m.dev(), m.ino()))
}

/// `path` (absolute) as the system would walk it: every symlink followed, `..` taken after the
/// links in front of it, a part that does not exist kept as it is. `None`: a loop of links.
pub(crate) fn walk(path: &Path) -> Option<PathBuf> {
    let parts = |p: &Path| p.components().filter(|c| !matches!(c, Component::RootDir | Component::Prefix(_))).map(|c| c.as_os_str().to_owned()).collect::<Vec<OsString>>();
    let mut todo: VecDeque<OsString> = parts(path).into();
    let mut out = PathBuf::from("/");
    let mut links = 0;
    while let Some(part) = todo.pop_front() {
        if part == "." {
            continue;
        }
        if part == ".." {
            out.pop();
            continue;
        }
        let next = out.join(&part);
        match std::fs::read_link(&next) {
            Ok(target) => {
                links += 1;
                if links > MAX_LINKS {
                    return None;
                }
                if target.is_absolute() {
                    out = PathBuf::from("/");
                }
                for p in parts(&target).into_iter().rev() {
                    todo.push_front(p);
                }
            }
            // Not a link (or not there).
            Err(_) => out = next,
        }
    }
    Some(out)
}

/// The private places, looked up once per question or per walk of a folder.
pub struct Boundary {
    /// Folders and single files that are private, as walked.
    places: Vec<PathBuf>,
    ids: Vec<Identity>,
    /// The temp directory, whose marked `amark-<pid>` folders hold tokens.
    temp: Option<Identity>,
}

impl Boundary {
    pub fn new(places: &[PathBuf], temp: &Path) -> Boundary {
        let places: Vec<PathBuf> = places.iter().filter(|p| p.is_absolute()).filter_map(|p| walk(p)).collect();
        Boundary { ids: places.iter().filter_map(|p| identity(p)).collect(), places, temp: identity(temp) }
    }

    /// What is private on this machine for this run of AMark.
    pub fn current() -> Boundary {
        Boundary::new(&places(), &std::env::temp_dir())
    }

    fn token_folder(&self, p: &Path) -> bool {
        let named = p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.to_ascii_lowercase().starts_with("amark-"));
        named && self.temp.is_some() && p.parent().and_then(identity) == self.temp && p.join(MCP_MARKER).exists()
    }

    /// Is the walked path `p` a private place or inside one?
    fn inside(&self, p: &Path) -> bool {
        let spelled = |p: &Path| p.to_string_lossy().to_lowercase();
        let own = spelled(p);
        // By name too: a place that does not exist yet has no inode.
        let by_name = self.places.iter().any(|place| {
            let place = spelled(place);
            own == place || own.strip_prefix(&place).is_some_and(|rest| rest.starts_with('/'))
        });
        by_name || p.ancestors().any(|a| identity(a).is_some_and(|id| self.ids.contains(&id)) || self.token_folder(a))
    }

    /// Is `path` (absolute, or a `file://` address) private? Anything that cannot be judged is.
    pub fn covers(&self, path: &str) -> bool {
        if !path.get(..7).is_some_and(|s| s.eq_ignore_ascii_case("file://")) {
            return self.covers_path(Path::new(path));
        }
        let Some(read_as_address) = tauri::Url::parse(path).ok().and_then(|u| u.to_file_path().ok()) else { return true };
        // Image import and export read what follows `file://` as a path, `?` and `#` included.
        let read_as_path = PathBuf::from(percent_decode(&path[7..]));
        self.covers_path(&read_as_address) || (read_as_path.is_absolute() && self.covers_path(&read_as_path))
    }

    pub fn covers_path(&self, path: &Path) -> bool {
        // `/dev/fd` and `/.vol/<dev>/<inode>` reach files without naming where they are.
        if !path.is_absolute() || path.starts_with("/dev") || path.starts_with("/.vol") {
            return true;
        }
        // As the system walks it, and with `..` taken first (as parts of AMark tidy a path).
        [path.to_path_buf(), lexical_clean(path)].iter().any(|p| match walk(p) {
            Some(p) => p.starts_with("/dev") || p.starts_with("/.vol") || self.inside(&p),
            None => true,
        })
    }

    /// For a walk of a folder tree that follows no links: is this entry itself a private place (so
    /// that it and everything under it is left out)?
    pub fn is_place(&self, entry: &Path) -> bool {
        let named = entry.file_name().is_some_and(|n| self.places.iter().any(|p| p.file_name().is_some_and(|m| m.eq_ignore_ascii_case(n))));
        (named && std::fs::symlink_metadata(entry).is_ok_and(|m| self.ids.contains(&(m.dev(), m.ino())))) || self.token_folder(entry)
    }
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = |at: usize| b.get(at).and_then(|c| (*c as char).to_digit(16));
        match (b[i], hex(i + 1), hex(i + 2)) {
            (b'%', Some(high), Some(low)) => {
                out.push((high * 16 + low) as u8);
                i += 3;
            }
            (c, ..) => {
                out.push(c);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Is the page at `url` a file of AMark's own data?
pub fn is_private_page(url: &str) -> bool {
    url.get(..5).is_some_and(|s| s.eq_ignore_ascii_case("file:")) && tauri::Url::parse(url).map_or(true, |u| Boundary::current().covers(u.as_str()))
}

/// Every private place of this machine and this run.
pub fn places() -> Vec<PathBuf> {
    let mut places = vec![crate::guard::data_dir(), crate::agent::process::config_dir()];
    let library = crate::tools::home_dir().join("Library");
    // The browser panel's cookies, storage and caches (by bundle id, and by name when unbundled).
    for name in [crate::APP_DIR_NAME, env!("CARGO_PKG_NAME")] {
        for folder in ["WebKit", "Caches", "HTTPStorages"] {
            places.push(library.join(folder).join(name));
        }
        places.push(library.join("HTTPStorages").join(format!("{name}.binarycookies")));
    }
    // The CLI endpoint's token (and the debug builds' MCP token) wherever they were put.
    let mut vars = vec!["AMARK_ENDPOINT_FILE"];
    if cfg!(debug_assertions) {
        vars.push("AMARK_MCP_INFO");
    }
    places.extend(vars.into_iter().filter_map(std::env::var_os).map(PathBuf::from));
    places
}

/// For the agent's tools in the frontend (`bridge/scope.ts`): which of these paths are private.
#[tauri::command]
pub async fn private_paths(paths: Vec<String>) -> Vec<bool> {
    let boundary = Boundary::current();
    paths.iter().map(|p| boundary.covers(p)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn tree() -> (tempfile::TempDir, PathBuf, Boundary) {
        let d = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(d.path()).unwrap();
        let data = root.join("Library/Application Support/com.example.app");
        std::fs::create_dir_all(data.join("sources/src_1")).unwrap();
        std::fs::write(data.join("sources/src_1/text.txt"), "signed-in text").unwrap();
        std::fs::create_dir_all(root.join("project")).unwrap();
        std::fs::write(root.join("project/a.md"), "x").unwrap();
        std::fs::create_dir_all(root.join("tmp")).unwrap();
        let b = Boundary::new(&[data.clone(), root.join("elsewhere/endpoint.json")], &root.join("tmp"));
        (d, root, b)
    }

    fn s(p: &Path) -> String {
        p.to_str().unwrap().to_owned()
    }

    #[test]
    fn the_data_folder_and_everything_in_it_is_private() {
        let (_d, root, b) = tree();
        let data = root.join("Library/Application Support/com.example.app");
        for p in [data.clone(), data.join("sources/src_1/text.txt"), data.join("amark.db"), data.join("new/file.md"), root.join("elsewhere/endpoint.json")] {
            assert!(b.covers(&s(&p)), "{p:?}");
        }
        for p in [root.join("project/a.md"), root.join("project/new.md"), root.clone(), root.join("Library/Application Support"), root.join("Library/Application Support/com.example.apple/x"), root.join("elsewhere/other.json")] {
            assert!(!b.covers(&s(&p)), "{p:?}");
        }
    }

    #[test]
    fn no_other_spelling_gets_in() {
        let (_d, root, b) = tree();
        let data = root.join("Library/Application Support/com.example.app");
        let text = data.join("sources/src_1/text.txt");
        symlink(&text, root.join("project/notes.md")).unwrap();
        symlink(data.join("sources"), root.join("project/cache")).unwrap();
        symlink("../Library/Application Support/com.example.app/sources", root.join("project/relative")).unwrap();
        // Dangling: writing through it would create a file inside.
        symlink(data.join("policy.json"), root.join("project/out.html")).unwrap();
        symlink(root.join("project/chain2"), root.join("project/chain1")).unwrap();
        symlink(data.join("sources/src_1"), root.join("project/chain2")).unwrap();
        for p in ["project/notes.md", "project/cache/src_1/text.txt", "project/relative/src_1/text.txt", "project/out.html", "project/chain1/text.txt", "project/cache/../amark.db", "project/../Library/Application Support/com.example.app/amark.db"] {
            assert!(b.covers(&s(&root.join(p))), "{p}");
        }
        // The disk does not tell cases apart (the default on macOS), and neither does the check.
        assert!(b.covers(&s(&root.join("library/application support/COM.EXAMPLE.APP/sources/src_1/text.txt"))));
        assert!(b.covers(&format!("file://{}", s(&text).replace(' ', "%20"))));
        assert!(b.covers(&format!("FILE://{}", s(&text).replace(' ', "%20"))));
        std::fs::create_dir_all(root.join("project/decoy?")).unwrap();
        assert!(b.covers(&format!("file://{}/project/decoy?/../../Library/Application Support/com.example.app/amark.db", s(&root))), "read as a path, as image import does");
        // Nothing that cannot be judged passes.
        symlink(root.join("project/loop"), root.join("project/loop")).unwrap();
        for p in ["project/loop/x", "relative/path", "", "/dev/fd/3", "/.vol/16777234/2"] {
            let p = if p.starts_with("project") { s(&root.join(p)) } else { p.to_owned() };
            assert!(b.covers(&p), "{p}");
        }
    }

    #[test]
    fn token_folders_in_the_temp_directory_are_private() {
        let (_d, root, b) = tree();
        std::fs::create_dir_all(root.join("tmp/amark-41")).unwrap();
        std::fs::write(root.join("tmp/amark-41").join(MCP_MARKER), "").unwrap();
        std::fs::create_dir_all(root.join("tmp/amark-notes")).unwrap();
        assert!(b.covers(&s(&root.join("tmp/amark-41/mcp.json"))));
        assert!(!b.covers(&s(&root.join("tmp/amark-notes/a.md"))), "without the marker it is somebody's folder");
        assert!(b.is_place(&root.join("tmp/amark-41")));
    }

    #[test]
    fn a_walk_knows_the_places_it_meets() {
        let (_d, root, b) = tree();
        assert!(b.is_place(&root.join("Library/Application Support/com.example.app")));
        assert!(b.is_place(&root.join("library/application support/Com.Example.App")));
        assert!(!b.is_place(&root.join("Library/Application Support")));
        assert!(!b.is_place(&root.join("project")));
    }

    #[test]
    fn the_real_places_include_the_data_folder_and_the_token_files() {
        let all = places();
        assert!(all.contains(&crate::guard::data_dir()));
        assert!(all.contains(&crate::agent::process::config_dir()));
        let real = Boundary::current();
        assert!(real.covers(&s(&crate::guard::data_dir().join("sources/src_0000000000000000/text.txt"))));
        assert!(real.covers(&s(&crate::guard::data_dir().join("logs/amark.log"))));
        let page = tauri::Url::from_file_path(crate::guard::data_dir().join("sources/x/text.txt")).unwrap();
        assert!(is_private_page(page.as_str()) && is_private_page(&format!("{page}#top")));
        assert!(!is_private_page("https://example.org/") && !is_private_page("file:///etc/hosts"));
    }
}
