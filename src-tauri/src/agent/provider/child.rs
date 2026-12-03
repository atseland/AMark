//! The child process every provider runs: one program per chat that speaks lines on stdin and
//! stdout. Here: how it is started (own process group, a clean environment, owner-only files for
//! the MCP token), the stdin writer, the readers and the exit watcher. What the lines mean is the
//! provider's business ([`Lines`]).

use super::SessionLink;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, watch};

/// AMark's own environment variables that the agent child (and everything it starts) does not
/// get: the verification hooks, some of which name files with credentials (`AMARK_MCP_INFO`).
/// The three the `amark` command line tool reads stay, so `amark` run by the agent finds this app.
pub fn withheld_env(names: impl Iterator<Item = std::ffi::OsString>) -> Vec<std::ffi::OsString> {
    const KEPT: &[&str] = &["AMARK_ENDPOINT_FILE", "AMARK_APP", "AMARK_NO_LAUNCH"];
    names.filter(|n| n.to_str().is_some_and(|s| s.starts_with("AMARK_") && !KEPT.contains(&s))).collect()
}

/// The command of an agent process in `cwd`: PATH with the program's own folder first (so a
/// `node` shim next to it resolves) and the user's login-shell PATH (so the agent's own tools
/// work), pipes, a process group of its own. Add the arguments.
pub fn command(bin: &Path, cwd: &Path) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new(bin);
    cmd.current_dir(cwd)
        .env("PATH", crate::tools::child_path(Some(bin)))
        .env_remove("CLAUDECODE")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .process_group(0);
    for name in withheld_env(std::env::vars_os().map(|(k, _)| k)) {
        cmd.env_remove(name);
    }
    cmd
}

/// Output of a short question to a program (`--version`, a login state), 15 s at most.
pub async fn run_quick(bin: &Path, args: &[&str]) -> Option<String> {
    let mut cmd = tokio::process::Command::new(bin);
    cmd.args(args)
        .env("PATH", crate::tools::child_path(Some(bin)))
        .env_remove("CLAUDECODE")
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    let out = tokio::time::timeout(Duration::from_secs(15), cmd.output()).await.ok()?.ok()?;
    Some(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Queues lines for the process's stdin. Never blocks.
#[derive(Clone)]
pub struct Input(mpsc::UnboundedSender<String>);

impl Input {
    /// One line (without its newline). False: nothing reads it any more.
    pub fn line(&self, line: String) -> bool {
        self.0.send(line).is_ok()
    }
}

/// What the manager needs to stop a process.
#[derive(Clone)]
pub struct ProcessHandle {
    /// It leads its own process group.
    pub pid: u32,
    /// True once the process has ended and was reported.
    pub exited: watch::Receiver<bool>,
}

/// What a provider makes of its process's output.
pub trait Lines: Send + Sync + 'static {
    /// One line of stdout, of the current process. A panic here is logged and the next line read.
    fn stdout(&self, line: &str);
    /// One line of stderr (the link already keeps the last of them for the error message).
    fn stderr(&self, _line: &str) {}
}

/// A started process whose output is not read yet: attach it to the chat, then [`run`](Self::run).
pub struct ChildProcess {
    child: tokio::process::Child,
    input: mpsc::UnboundedReceiver<String>,
    tx: mpsc::UnboundedSender<String>,
    handle: ProcessHandle,
    exit: watch::Sender<bool>,
}

impl ChildProcess {
    /// `cmd` comes from [`command`].
    pub fn start(mut cmd: tokio::process::Command) -> std::io::Result<ChildProcess> {
        let child = cmd.spawn()?;
        let pid = child.id().unwrap_or(0);
        let (tx, input) = mpsc::unbounded_channel::<String>();
        let (exit, exited) = watch::channel(false);
        Ok(ChildProcess { child, input, tx, handle: ProcessHandle { pid, exited }, exit })
    }

    pub fn input(&self) -> Input {
        Input(self.tx.clone())
    }

    pub fn handle(&self) -> ProcessHandle {
        self.handle.clone()
    }

    /// Wires the pipes. `cleanup` runs once, when the process has ended, before the exit is
    /// reported to the chat.
    pub fn run(self, link: SessionLink, lines: Arc<dyn Lines>, cleanup: impl FnOnce() + Send + 'static) {
        let ChildProcess { mut child, input: mut rx, exit, handle, .. } = self;
        let pid = handle.pid;
        // `command` pipes all three.
        let (stdin, stdout, stderr) = (child.stdin.take(), child.stdout.take(), child.stderr.take());

        // stdin writer
        tauri::async_runtime::spawn(async move {
            let Some(mut stdin) = stdin else { return };
            while let Some(line) = rx.recv().await {
                if stdin.write_all(line.as_bytes()).await.is_err() || stdin.write_all(b"\n").await.is_err() || stdin.flush().await.is_err() {
                    break;
                }
            }
        });
        // stderr collector (only the current generation's output is kept)
        {
            let (link, lines) = (link.clone(), lines.clone());
            tauri::async_runtime::spawn(async move {
                let Some(stderr) = stderr else { return };
                let mut read = Frames::new(stderr, MAX_STDERR_LINE);
                // A line longer than that is cut, the rest of it skipped: stderr only explains.
                while let Ok(Some(frame)) = read.next().await {
                    let l = match frame {
                        Frame::Line(l) => l,
                        Frame::TooLong(head) => head + "…",
                    };
                    if link.stderr(&l) {
                        lines.stderr(&l);
                    }
                }
            });
        }
        // stdout reader
        let reader = {
            let link = link.clone();
            tauri::async_runtime::spawn(async move {
                let Some(stdout) = stdout else { return };
                let mut read = Frames::new(stdout, MAX_FRAME);
                while let Ok(Some(frame)) = read.next().await {
                    let l = match frame {
                        Frame::Line(l) => l,
                        // The protocol cannot go on without that message (it may be the answer
                        // or the end of the turn): the process is ended and the turn with it.
                        Frame::TooLong(_) => {
                            link.unreadable();
                            kill_group(pid, libc::SIGKILL);
                            return;
                        }
                    };
                    // Output of a process that was replaced or stopped on purpose must not touch the chat.
                    if !link.is_current() {
                        continue;
                    }
                    link.log(&l);
                    // One bad line (a parser bug) must not stop the rest of the turn from being shown.
                    if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| lines.stdout(&l))).is_err() {
                        crate::diag::error("the agent output handler panicked on one line; continuing");
                    }
                }
            })
        };
        // exit watcher: reaps the child even if a grandchild keeps the pipes open
        tauri::async_runtime::spawn(async move {
            let code = child.wait().await.ok().and_then(|s| s.code());
            // Let the reader drain what the process wrote before it ended.
            let _ = tokio::time::timeout(Duration::from_millis(1500), reader).await;
            cleanup();
            link.exited(code);
            let _ = exit.send(true);
        });
    }
}

/// The longest message AMark reads from an agent: 64 MiB. A message is one line of its protocol.
/// The largest real ones carry an image or a file: 3.0 MB was the longest line in a month of
/// Claude Code transcripts on the author's machine (a screenshot read back), 1.4 MB the whole
/// largest Codex conversation file (which `thread/resume` answers with); a request to the models
/// carries at most 32 MB (a PDF), about 43 MB as base64. Anything longer is not a message but a
/// broken or hostile program, and is not kept in memory.
pub const MAX_FRAME: usize = 64 << 20;

/// The longest stderr line kept (the rest of it is skipped): stderr only explains an error.
pub const MAX_STDERR_LINE: usize = 8 << 10;

/// What the chat says when an agent sent a longer message than [`MAX_FRAME`]: the same words
/// for every agent.
pub const TOO_LARGE: &str = "The agent sent a message too large for AMark to read (over 64 MB), so AMark ended it. Send your message again to continue the conversation.";

/// One line of a process's output, or the start of one longer than the limit.
#[derive(Debug, PartialEq, Eq)]
pub enum Frame {
    /// Without its line end (`\n` or `\r\n`); bytes that are not UTF-8 are replaced.
    Line(String),
    /// The first `limit` bytes of a longer line. Its rest is skipped by the next read, without
    /// keeping it.
    TooLong(String),
}

/// Reads lines of at most `limit` bytes. Unlike `AsyncBufReadExt::lines`, a line without an end
/// never grows the buffer past the limit, and bytes that are not UTF-8 do not end the reading.
pub struct Frames<R> {
    read: BufReader<R>,
    limit: usize,
    buf: Vec<u8>,
    /// The rest of a line that was too long is still to be skipped.
    skipping: bool,
}

impl<R: tokio::io::AsyncRead + Unpin> Frames<R> {
    pub fn new(read: R, limit: usize) -> Frames<R> {
        Frames { read: BufReader::new(read), limit, buf: Vec::new(), skipping: false }
    }

    /// The next frame; `None` at the end of the output.
    pub async fn next(&mut self) -> std::io::Result<Option<Frame>> {
        loop {
            let chunk = self.read.fill_buf().await?;
            if chunk.is_empty() {
                // The end: a last line without its line end still counts.
                let rest = std::mem::take(&mut self.buf);
                return Ok((!std::mem::take(&mut self.skipping) && !rest.is_empty()).then(|| Frame::Line(line_of(rest))));
            }
            let end = chunk.iter().position(|b| *b == b'\n');
            let part = end.unwrap_or(chunk.len());
            let used = end.map_or(chunk.len(), |at| at + 1);
            let mut over = false;
            if !self.skipping {
                let room = self.limit - self.buf.len();
                self.buf.extend_from_slice(&chunk[..part.min(room)]);
                over = part > room;
            }
            self.read.consume(used);
            if over {
                // Said now, not at a line end that may never come; the rest of the line is skipped.
                self.skipping = end.is_none();
                return Ok(Some(Frame::TooLong(String::from_utf8_lossy(&std::mem::take(&mut self.buf)).into_owned())));
            }
            if end.is_some() {
                if std::mem::take(&mut self.skipping) {
                    continue;
                }
                return Ok(Some(Frame::Line(line_of(std::mem::take(&mut self.buf)))));
            }
        }
    }
}

fn line_of(mut bytes: Vec<u8>) -> String {
    if bytes.last() == Some(&b'\r') {
        bytes.pop();
    }
    match String::from_utf8(bytes) {
        Ok(s) => s,
        Err(e) => String::from_utf8_lossy(e.as_bytes()).into_owned(),
    }
}

/// Signals the process group of a child started with [`command`] (this also reaches the agent's own
/// tool subprocesses).
#[cfg(unix)]
pub fn kill_group(pid: u32, sig: i32) {
    if pid == 0 {
        return;
    }
    // SAFETY: signalling a process group has no memory effects.
    unsafe {
        libc::kill(-(pid as i32), sig);
    }
}

/// Per-app-run folder for the MCP configs (they hold the bearer token).
pub fn config_dir() -> PathBuf {
    std::env::temp_dir().join(format!("amark-{}", std::process::id()))
}

/// Removes config folders left by app runs that no longer exist (crash, SIGKILL).
pub fn purge_stale_config_dirs() {
    let Ok(rd) = std::fs::read_dir(std::env::temp_dir()) else { return };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let Some(pid) = name.strip_prefix("amark-").and_then(|p| p.parse::<i32>().ok()) else { continue };
        // SAFETY: signal 0 only checks that the process exists.
        let alive = unsafe { libc::kill(pid, 0) } == 0;
        // Only a real folder with our marker: never follow a link someone left under that name.
        let real_dir = std::fs::symlink_metadata(e.path()).is_ok_and(|m| m.file_type().is_dir());
        if !alive && real_dir && e.path().join(crate::private_data::MCP_MARKER).exists() {
            let _ = std::fs::remove_dir_all(e.path());
        }
    }
}

/// Creates (or checks) the folder for the MCP configs: a real directory (not a link), owned by this
/// user, mode 0700. `std::env::temp_dir()` is per user on macOS, but it is `/tmp` when `TMPDIR` is
/// unset, where another account could have prepared the predictable `amark-<pid>` name.
fn private_dir(dir: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
    match std::fs::DirBuilder::new().mode(0o700).create(dir) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir_all(dir.parent().unwrap_or(Path::new("/")))?;
            std::fs::DirBuilder::new().mode(0o700).create(dir)?;
        }
        Err(e) => return Err(e),
    }
    let meta = std::fs::symlink_metadata(dir)?;
    // SAFETY: `geteuid` has no preconditions.
    let me = unsafe { libc::geteuid() };
    if !meta.file_type().is_dir() || meta.uid() != me {
        return Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, format!("{} is not a folder of this user; refusing to put credentials there", dir.display())));
    }
    if meta.permissions().mode() & 0o777 != 0o700 {
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// Writes a per-process MCP config (it holds the bearer token, so owner-only).
pub fn write_mcp_config(dir: &Path, json: &serde_json::Value) -> std::io::Result<PathBuf> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    private_dir(dir)?;
    let marker = dir.join(crate::private_data::MCP_MARKER); // marks the folder as ours for `purge_stale_config_dirs`
    if std::fs::symlink_metadata(&marker).is_err() {
        match std::fs::OpenOptions::new().write(true).create_new(true).custom_flags(libc::O_NOFOLLOW).mode(0o600).open(&marker) {
            // Another chat starting at the same moment made it.
            Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists => return Err(e),
            _ => {}
        }
    }
    let path = dir.join(format!("mcp-{}.json", uuid::Uuid::new_v4()));
    let mut f = std::fs::OpenOptions::new().write(true).create_new(true).custom_flags(libc::O_NOFOLLOW).mode(0o600).open(&path)?;
    f.write_all(serde_json::to_string(json)?.as_bytes())?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn amarks_own_variables_do_not_reach_the_agent() {
        let names = ["PATH", "HOME", "AMARK_MCP_INFO", "AMARK_EVAL", "AMARK_AGENT_LOG", "AMARK_ENDPOINT_FILE", "AMARK_APP", "XAMARK_X"];
        let gone = withheld_env(names.iter().map(std::ffi::OsString::from));
        assert_eq!(gone, ["AMARK_MCP_INFO", "AMARK_EVAL", "AMARK_AGENT_LOG"].map(std::ffi::OsString::from));
    }

    async fn all(bytes: &[u8], limit: usize) -> Vec<Frame> {
        let mut f = Frames::new(bytes, limit);
        let mut out = Vec::new();
        while let Some(frame) = f.next().await.unwrap() {
            out.push(frame);
        }
        out
    }

    #[tokio::test]
    async fn lines_are_read_as_tokio_reads_them() {
        let line = |s: &str| Frame::Line(s.to_owned());
        assert_eq!(all(b"a\nb\r\n\nlast", 10).await, [line("a"), line("b"), line(""), line("last")]);
        assert_eq!(all(b"", 10).await, []);
        assert_eq!(all(b"0123456789\n", 10).await, [line("0123456789")], "exactly the limit is a line");
        // tokio's `lines` ends at the first byte that is not UTF-8; the turn would hang.
        assert_eq!(all(b"\xff ok\nnext\n", 10).await, [line("\u{fffd} ok"), line("next")]);
    }

    #[tokio::test]
    async fn a_line_over_the_limit_is_reported_at_once_and_its_rest_skipped() {
        let line = |s: &str| Frame::Line(s.to_owned());
        assert_eq!(all(b"01234567890123\nafter\n", 10).await, [Frame::TooLong("0123456789".into()), line("after")]);
        // No line end at all: said as soon as the limit is passed, through a small buffer too.
        let mut f = Frames { read: BufReader::with_capacity(4, &b"0123456789abcdef"[..]), limit: 10, buf: Vec::new(), skipping: false };
        assert_eq!(f.next().await.unwrap(), Some(Frame::TooLong("0123456789".into())));
        assert_eq!(f.next().await.unwrap(), None);
    }

    /// A program that writes without ever ending its line: the reader keeps no more than the limit.
    #[tokio::test]
    async fn endless_output_without_a_line_end_is_not_kept() {
        let (mut w, r) = tokio::io::duplex(1 << 16);
        tokio::spawn(async move {
            let block = vec![b'x'; 1 << 16];
            for _ in 0..64 {
                if w.write_all(&block).await.is_err() {
                    return;
                }
            }
            // Then it keeps the pipe open without writing.
            std::future::pending::<()>().await;
        });
        let mut f = Frames::new(r, 1 << 20);
        let first = tokio::time::timeout(Duration::from_secs(10), f.next()).await.expect("said before the line ends").unwrap();
        assert!(matches!(first, Some(Frame::TooLong(head)) if head.len() == 1 << 20));
        assert!(f.buf.capacity() <= 2 << 20, "{}", f.buf.capacity());
    }
}
