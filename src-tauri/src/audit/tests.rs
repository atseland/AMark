use super::*;

fn git(dir: &Path, args: &[&str]) {
    git_as(dir, "T", args);
}

fn git_as(dir: &Path, who: &str, args: &[&str]) {
    let mail = format!("{}@example.com", who.to_lowercase());
    let o = std::process::Command::new("git")
        .args(["-c", &format!("user.name={who}"), "-c", &format!("user.email={mail}"), "-c", "commit.gpgsign=false"])
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
}

fn have_git() -> bool {
    std::process::Command::new("git").arg("--version").output().is_ok_and(|o| o.status.success())
}

struct Fx {
    _dir: tempfile::TempDir,
    root: PathBuf,
    db: Db,
}

impl Fx {
    fn new() -> Fx {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        git(&root, &["init", "-q", "-b", "main"]);
        // The repository's own identity: the rejection commit is made by AMark with the user's config.
        git(&root, &["config", "user.name", "T"]);
        git(&root, &["config", "user.email", "t@example.com"]);
        git(&root, &["config", "commit.gpgsign", "false"]);
        let db = crate::db::open_in_memory().unwrap();
        git::set_trusted(&db.conn(), root.to_str().unwrap(), true).unwrap();
        Fx { _dir: dir, root, db }
    }
    fn file(&self, rel: &str) -> String {
        self.root.join(rel).display().to_string()
    }
    fn write(&self, rel: &str, text: &str) {
        let p = self.root.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }
    fn commit(&self, who: &str, msg: &str) {
        git_as(&self.root, who, &["add", "-A"]);
        git_as(&self.root, who, &["commit", "-qm", msg]);
    }
    async fn state(&self, rel: &str) -> AuditState {
        let f = self.file(rel);
        let root = trusted_root(&self.db, &f).await.unwrap();
        load_state(&self.db, &f, &root).await.unwrap()
    }
    /// What the UI would send: HEAD and the hash of the file as the card showed it.
    fn guard(&self, rel: &str) -> RejectGuard {
        let o = std::process::Command::new("git").args(["rev-parse", "HEAD"]).current_dir(&self.root).output().unwrap();
        let head = String::from_utf8_lossy(&o.stdout).trim().to_owned();
        let disk_hash = std::fs::read(self.root.join(rel)).map(|b| crate::fs::content_hash(&b)).unwrap_or_default();
        RejectGuard { head, disk_hash }
    }
    fn set_pointer(&self, rel: &str, rev: &str) {
        let o = std::process::Command::new("git").args(["rev-parse", rev]).current_dir(&self.root).output().unwrap();
        let h = String::from_utf8_lossy(&o.stdout).trim().to_owned();
        reviewed_set(&self.db.conn(), &self.file(rel), self.root.to_str().unwrap(), &h).unwrap();
    }
}

#[test]
fn parses_log_with_coauthors_and_odd_paths() {
    let out = "\u{1e}H1\u{1f}h1\u{1f}Ann\u{1f}2026-01-01T00:00:00+00:00\u{1f}fix typo\u{1f}Claude <noreply@anthropic.com>\u{1d}Bob <b@x>\u{1d}Claude <noreply@anthropic.com>\0\n\u{e9} \"a\".md\0\
\u{1e}H2\u{1f}h2\u{1f}Bob\u{1f}2026-01-02T00:00:00+00:00\u{1f}plain\u{1f}\0\nb.md\0";
    let v = parse_log(out.as_bytes());
    assert_eq!(v.len(), 2);
    assert_eq!(v[0].coauthors, vec!["Claude", "Bob"], "names only, duplicates once");
    assert_eq!(v[0].path, "\u{e9} \"a\".md");
    assert!(v[1].coauthors.is_empty());
    assert_eq!((v[1].author.as_str(), v[1].subject.as_str()), ("Bob", "plain"));
}

#[test]
fn counts_commits_per_path() {
    let out = "\u{1e}A\0\na.md\0b.md\0\u{1e}B\0\na.md\0\u{1e}C\0\nc.md\0";
    let m = count_paths(out.as_bytes());
    assert_eq!((m["a.md"], m["b.md"], m["c.md"]), (2, 1, 1));
}

#[test]
fn reject_message_is_one_short_line() {
    assert_eq!(reject_message(""), "Rejected in AMark");
    assert_eq!(reject_message("  too\nbold  \t "), "Rejected in AMark: too bold");
    assert_eq!(reject_message(&"x".repeat(500)).chars().count(), "Rejected in AMark: ".len() + 200);
}

#[test]
fn pointer_round_trip() {
    let conn = crate::db::migrated_conn();
    assert_eq!(reviewed_get(&conn, "/a.md"), None);
    reviewed_set(&conn, "/a.md", "/", "h1").unwrap();
    reviewed_set(&conn, "/a.md", "/", "h2").unwrap();
    assert_eq!(reviewed_get(&conn, "/a.md").as_deref(), Some("h2"));
    assert_eq!(reviewed_get(&conn, "/b.md"), None);
}

#[tokio::test]
async fn first_sight_starts_at_head_and_replays_commits_after_the_pointer() {
    if !have_git() {
        return;
    }
    let fx = Fx::new();
    fx.write("n.md", "one\n");
    fx.commit("Ann", "first");
    fx.write("n.md", "one\ntwo\n");
    fx.write("other.md", "x");
    fx.commit("Ann", "add two");
    fx.write("n.md", "one\ntwo\nthree\n");
    git_as(&fx.root, "Bob", &["add", "-A"]);
    git_as(&fx.root, "Bob", &["commit", "-qm", "add three\n\nCo-Authored-By: Claude <noreply@anthropic.com>"]);

    let s = fx.state("n.md").await;
    assert!(s.initialised && !s.reset);
    assert_eq!(s.reviewed, s.head, "nothing old floods the review");
    assert!(s.commits.is_empty());
    assert_eq!(s.reviewed_text, "one\ntwo\nthree\n");
    assert_eq!(s.head_text, s.reviewed_text);
    let again = fx.state("n.md").await;
    assert!(!again.initialised, "the pointer is kept");

    fx.set_pointer("n.md", "HEAD~2");
    let s = fx.state("n.md").await;
    assert_eq!(s.reviewed_text, "one\n");
    assert_eq!(s.total_commits, 2);
    assert_eq!(s.commits.iter().map(|c| c.subject.as_str()).collect::<Vec<_>>(), vec!["add two", "add three"], "oldest first");
    assert_eq!(s.commits[0].author, "Ann");
    assert_eq!(s.commits[0].text, "one\ntwo\n");
    assert_eq!((s.commits[1].author.as_str(), s.commits[1].coauthors.clone()), ("Bob", vec!["Claude".to_string()]));
    assert_eq!(s.commits[1].text, "one\ntwo\nthree\n");
    assert_eq!(s.head_text, "one\ntwo\nthree\n");

    // a commit that did not touch the file is not listed
    fx.write("other.md", "y");
    fx.commit("Ann", "other only");
    fx.set_pointer("n.md", "HEAD~2");
    assert_eq!(fx.state("n.md").await.commits.len(), 1);
}

#[tokio::test]
async fn a_vanished_pointer_resets_to_head_and_is_reported() {
    if !have_git() {
        return;
    }
    let fx = Fx::new();
    fx.write("n.md", "one\n");
    fx.commit("Ann", "first");
    reviewed_set(&fx.db.conn(), &fx.file("n.md"), fx.root.to_str().unwrap(), "0123456789012345678901234567890123456789").unwrap();
    let s = fx.state("n.md").await;
    assert!(s.reset && !s.initialised);
    assert_eq!(s.reviewed, s.head);
}

#[tokio::test]
async fn a_file_added_after_the_pointer_has_an_empty_baseline_and_renames_are_followed() {
    if !have_git() {
        return;
    }
    let fx = Fx::new();
    fx.write("keep.md", "k\n");
    fx.commit("Ann", "base");
    fx.write("new.md", "fresh\n");
    fx.commit("Ann", "add new");
    fx.write("new.md", "fresh\nmore\n");
    fx.commit("Ann", "more");
    fx.set_pointer("new.md", "HEAD~2");
    let s = fx.state("new.md").await;
    assert!(s.reviewed_missing);
    assert_eq!(s.reviewed_text, "");
    assert_eq!(s.commits.len(), 2);
    assert_eq!(s.commits[0].text, "fresh\n");

    git(&fx.root, &["mv", "new.md", "moved.md"]);
    fx.commit("Ann", "rename");
    fx.set_pointer("moved.md", "HEAD~1");
    let s = fx.state("moved.md").await;
    assert_eq!(s.commits.len(), 1, "only the rename since the pointer");
    assert_eq!(s.commits[0].text, "fresh\nmore\n");
    assert_eq!(s.reviewed_text, "fresh\nmore\n", "the old name is resolved at the pointer");
}

#[tokio::test]
async fn many_commits_fold_into_an_earlier_entry() {
    if !have_git() {
        return;
    }
    let fx = Fx::new();
    fx.write("n.md", "0\n");
    fx.commit("Ann", "c0");
    let n = MAX_STEPS + 5;
    for i in 1..=n {
        fx.write("n.md", &format!("{i}\n"));
        fx.commit("Ann", &format!("c{i}"));
    }
    fx.set_pointer("n.md", &format!("HEAD~{n}"));
    let s = fx.state("n.md").await;
    assert_eq!(s.total_commits, n);
    assert_eq!(s.commits.len(), MAX_STEPS + 1);
    assert_eq!(s.commits[0].hash, EARLIER);
    assert_eq!(s.commits[0].subject, "5 earlier commits");
    assert_eq!(s.commits[0].text, "5\n", "the text after the last folded commit");
    assert_eq!(s.commits[1].subject, "c6");
    assert_eq!(s.commits.last().unwrap().text, format!("{n}\n"));
}

async fn summary_for(fx: &Fx, folder: &str) -> AuditSummary {
    let root = git::top_level(folder).await.unwrap().unwrap();
    if !git::is_trusted(&fx.db.conn(), &root) {
        return AuditSummary { trusted: false, root: Some(root), files: vec![] };
    }
    summarise(&fx.db, folder, &root).await.unwrap()
}

#[tokio::test]
async fn untrusted_repositories_run_nothing() {
    if !have_git() {
        return;
    }
    let fx = Fx::new();
    fx.write("n.md", "one\n");
    fx.commit("Ann", "first");
    git::set_trusted(&fx.db.conn(), fx.root.to_str().unwrap(), false).unwrap();
    let f = fx.file("n.md");
    assert!(trusted_root(&fx.db, &f).await.unwrap_err().to_string().contains("not been trusted"));
    assert!(reject_commit(None, &fx.db, &f, "x", "", &fx.guard("n.md")).await.is_err());
    let s = summary_for(&fx, &fx.root.display().to_string()).await;
    assert!(!s.trusted && s.files.is_empty());
}

#[tokio::test]
async fn reject_commits_only_that_file_with_the_message() {
    if !have_git() {
        return;
    }
    let fx = Fx::new();
    fx.write("n.md", "keep\n");
    fx.write("other.md", "o\n");
    fx.commit("Ann", "base");
    fx.set_pointer("n.md", "HEAD");
    fx.write("n.md", "keep\nagent line\n");
    fx.commit("Bob", "agent edit");
    // unrelated staged work must not end up in the rejection commit
    fx.write("other.md", "o changed\n");
    git(&fx.root, &["add", "other.md"]);
    fx.write("loose.md", "untracked\n");

    let f = fx.file("n.md");
    let r = reject_commit(None, &fx.db, &f, "keep\n", "too chatty\nreally", &fx.guard("n.md")).await.unwrap();
    assert_eq!(r.message, "Rejected in AMark: too chatty really");
    assert_eq!(std::fs::read_to_string(&f).unwrap(), "keep\n");
    let log = std::process::Command::new("git").args(["log", "-1", "--format=%s", "--name-only"]).current_dir(&fx.root).output().unwrap();
    let log = String::from_utf8_lossy(&log.stdout).to_string();
    assert!(log.starts_with("Rejected in AMark: too chatty really"), "{log}");
    assert!(log.contains("n.md") && !log.contains("other.md") && !log.contains("loose.md"), "only n.md: {log}");
    let staged = std::process::Command::new("git").args(["diff", "--cached", "--name-only"]).current_dir(&fx.root).output().unwrap();
    assert_eq!(String::from_utf8_lossy(&staged.stdout).trim(), "other.md", "the user's staged work is still staged");
    // the review lists the agent commit and the revert, the text equals the baseline, and AMark's
    // own rejection is not counted as news
    let s = fx.state("n.md").await;
    assert_eq!(s.commits.iter().map(|c| c.own).collect::<Vec<_>>(), vec![false, true]);
    assert_eq!(s.total_commits, 1);
    assert_eq!(s.head_text, s.reviewed_text);
    let sum = summarise(&fx.db, fx.root.to_str().unwrap(), fx.root.to_str().unwrap()).await.unwrap();
    assert!(sum.files.iter().all(|x| x.new_commits == 0), "no audit rule, no counts: {sum:?}");
}

#[tokio::test]
async fn only_a_rejection_amark_made_is_left_out_of_the_count() {
    if !have_git() {
        return;
    }
    let fx = Fx::new();
    fx.write(".amark/policy.toml", "\"n.md\" = \"audit\"\n");
    fx.write("n.md", "keep\n");
    fx.commit("Ann", "base");
    fx.set_pointer("n.md", "HEAD");
    fx.write("n.md", "keep\nagent line\n");
    fx.commit("Bob", "agent edit");
    reject_commit(None, &fx.db, &fx.file("n.md"), "keep\n", "no", &fx.guard("n.md")).await.unwrap();
    // A commit that only claims to be a rejection counts.
    fx.write("n.md", "keep\nsneaked in\n");
    fx.commit("Bob", "Rejected in AMark: nothing to see");
    let s = fx.state("n.md").await;
    assert_eq!(s.total_commits, 2);
    assert_eq!(s.commits.iter().map(|c| c.own).collect::<Vec<_>>(), vec![false, true, false]);
    let root = fx.root.to_str().unwrap();
    let sum = summarise(&fx.db, root, root).await.unwrap();
    assert_eq!(sum.files.iter().map(|x| x.new_commits).collect::<Vec<_>>(), vec![2]);
}

#[tokio::test]
async fn reject_is_refused_when_the_file_is_not_clean_at_head() {
    if !have_git() {
        return;
    }
    let fx = Fx::new();
    fx.write("n.md", "one\n");
    fx.commit("Ann", "first");
    let f = fx.file("n.md");
    // uncommitted edit
    fx.write("n.md", "one\nedited\n");
    let e = reject_commit(None, &fx.db, &f, "one\n", "", &fx.guard("n.md")).await.unwrap_err().to_string();
    assert!(e.contains("differs from HEAD"), "{e}");
    assert_eq!(std::fs::read_to_string(&f).unwrap(), "one\nedited\n", "nothing was written");
    // staged-only change with the working tree back at HEAD
    git(&fx.root, &["add", "n.md"]);
    fx.write("n.md", "one\n");
    let e = reject_commit(None, &fx.db, &f, "x\n", "", &fx.guard("n.md")).await.unwrap_err().to_string();
    assert!(e.contains("staged"), "{e}");
    // untracked file
    fx.write("u.md", "u\n");
    assert!(reject_commit(None, &fx.db, &fx.file("u.md"), "", "", &fx.guard("u.md")).await.is_err());
}

#[tokio::test]
async fn a_failed_commit_puts_the_file_back() {
    if !have_git() {
        return;
    }
    let fx = Fx::new();
    fx.write("n.md", "one\n");
    fx.commit("Ann", "first");
    // A pre-existing index lock makes the commit fail after the file was written.
    std::fs::write(fx.root.join(".git/index.lock"), "").unwrap();
    let f = fx.file("n.md");
    let e = reject_commit(None, &fx.db, &f, "changed\n", "", &fx.guard("n.md")).await;
    assert!(e.is_err());
    assert_eq!(std::fs::read_to_string(&f).unwrap(), "one\n", "the file is restored");
}

#[tokio::test]
async fn the_rejection_commit_runs_no_hook() {
    if !have_git() {
        return;
    }
    let fx = Fx::new();
    fx.write("n.md", "one\n");
    fx.commit("Ann", "first");
    let marker = fx.root.join("HOOK_RAN");
    let hooks = fx.root.join(".git/hooks");
    std::fs::create_dir_all(&hooks).unwrap();
    let hook = hooks.join("pre-commit");
    std::fs::write(&hook, format!("#!/bin/sh\ntouch {}\n", marker.display())).unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    reject_commit(None, &fx.db, &fx.file("n.md"), "two\n", "r", &fx.guard("n.md")).await.unwrap();
    assert!(!marker.exists());
}

#[tokio::test]
async fn summary_counts_new_commits_for_audit_files_only() {
    if !have_git() {
        return;
    }
    let fx = Fx::new();
    fx.write(".amark/policy.toml", "\"notes/**\" = \"audit\"\n");
    fx.write("notes/a.md", "a\n");
    fx.write("notes/b.md", "b\n");
    fx.write("free.md", "f\n");
    fx.write("fm.md", "---\namark:\n  agent: audit\n---\nx\n");
    fx.commit("Ann", "base");
    let folder = fx.root.display().to_string();

    let s = summary_for(&fx, &folder).await;
    assert!(s.trusted);
    let names: Vec<_> = s.files.iter().map(|f| f.path.trim_start_matches(&folder).to_owned()).collect();
    assert_eq!(names, vec!["/fm.md", "/notes/a.md", "/notes/b.md"], "policy globs and front matter, not free.md");
    assert!(s.files.iter().all(|f| f.new_commits == 0), "first sight starts at HEAD");

    fx.write("notes/a.md", "a2\n");
    fx.write("free.md", "f2\n");
    fx.commit("Bob", "touch a and free");
    fx.write("notes/a.md", "a3\n");
    fx.commit("Bob", "touch a again");
    let s = summary_for(&fx, &folder).await;
    let by = |n: &str| s.files.iter().find(|f| f.path.ends_with(n)).unwrap().new_commits;
    assert_eq!((by("notes/a.md"), by("notes/b.md"), by("fm.md")), (2, 0, 0));

    // marking reviewed moves the pointer
    let a = fx.file("notes/a.md");
    let root = trusted_root(&fx.db, &a).await.unwrap();
    let head = head_of(Path::new(&root)).await.unwrap().unwrap();
    reviewed_set(&fx.db.conn(), &a, &root, &head).unwrap();
    let s = summary_for(&fx, &folder).await;
    assert_eq!(s.files.iter().find(|f| f.path.ends_with("notes/a.md")).unwrap().new_commits, 0);
}

#[tokio::test]
async fn an_empty_repository_has_nothing_to_review() {
    if !have_git() {
        return;
    }
    let fx = Fx::new();
    fx.write("n.md", "one\n");
    let s = fx.state("n.md").await;
    assert!(s.head.is_none() && s.reviewed.is_none() && s.commits.is_empty());
    assert!(reject_commit(None, &fx.db, &fx.file("n.md"), "x", "", &RejectGuard { head: String::new(), disk_hash: String::new() }).await.is_err());
}

fn git_out(dir: &Path, args: &[&str]) -> String {
    let o = std::process::Command::new("git").args(args).current_dir(dir).output().unwrap();
    String::from_utf8_lossy(&o.stdout).trim().to_owned()
}

#[tokio::test]
async fn pathspec_magic_in_a_file_name_never_widens_the_commit() {
    if !have_git() {
        return;
    }
    let fx = Fx::new();
    fx.write("a[1].md", "one\n");
    fx.write("a1.md", "other\n");
    fx.commit("Ann", "base");
    fx.write("a[1].md", "one\nagent\n");
    fx.commit("Bob", "agent edit");
    // an unrelated, uncommitted change in the file the glob `a[1].md` would also match
    fx.write("a1.md", "other, edited by the user\n");
    let f = fx.file("a[1].md");
    reject_commit(None, &fx.db, &f, "one\n", "no", &fx.guard("a[1].md")).await.unwrap();
    let changed = git_out(&fx.root, &["show", "--name-only", "--format=", "HEAD"]);
    assert_eq!(changed, "a[1].md", "exactly one path changed");
    assert_eq!(std::fs::read_to_string(fx.root.join("a1.md")).unwrap(), "other, edited by the user\n");
    assert_eq!(git_out(&fx.root, &["status", "--porcelain"]), "M a1.md", "the other file is still only a working tree change");
}

#[tokio::test]
async fn a_staged_look_alike_does_not_block_or_join_the_rejection() {
    if !have_git() {
        return;
    }
    let fx = Fx::new();
    fx.write("a[1].md", "one\n");
    fx.write("a1.md", "other\n");
    fx.commit("Ann", "base");
    fx.write("a1.md", "staged\n");
    git(&fx.root, &["add", "a1.md"]);
    reject_commit(None, &fx.db, &fx.file("a[1].md"), "x\n", "", &fx.guard("a[1].md")).await.unwrap();
    assert_eq!(git_out(&fx.root, &["show", "--name-only", "--format=", "HEAD"]), "a[1].md");
    assert_eq!(git_out(&fx.root, &["diff", "--cached", "--name-only"]), "a1.md");
}

#[tokio::test]
async fn a_rejection_for_a_commit_that_is_no_longer_head_is_refused() {
    if !have_git() {
        return;
    }
    let fx = Fx::new();
    fx.write("n.md", "one\n");
    fx.commit("Ann", "first");
    let shown = fx.guard("n.md");
    // a newer commit lands after the card was drawn
    fx.write("n.md", "one\nnewer\n");
    fx.commit("Bob", "newer");
    let g = RejectGuard { head: shown.head.clone(), disk_hash: fx.guard("n.md").disk_hash };
    let e = reject_commit(None, &fx.db, &fx.file("n.md"), "one\n", "", &g).await.unwrap_err().to_string();
    assert!(e.contains("moved"), "{e}");
    assert_eq!(std::fs::read_to_string(fx.root.join("n.md")).unwrap(), "one\nnewer\n", "the newer commit's text is untouched");
}

#[tokio::test]
async fn a_rejection_for_text_that_changed_on_disk_is_refused() {
    if !have_git() {
        return;
    }
    let fx = Fx::new();
    fx.write("n.md", "one\n");
    fx.commit("Ann", "first");
    let shown = fx.guard("n.md");
    fx.write("n.md", "one\nthe user typed\n");
    let e = reject_commit(None, &fx.db, &fx.file("n.md"), "x\n", "", &shown).await.unwrap_err().to_string();
    assert!(e.contains("changed"), "{e}");
    assert_eq!(std::fs::read_to_string(fx.root.join("n.md")).unwrap(), "one\nthe user typed\n");
}

#[tokio::test]
async fn a_failed_commit_does_not_overwrite_a_concurrent_edit() {
    if !have_git() {
        return;
    }
    let fx = Fx::new();
    fx.write("n.md", "one\n");
    fx.commit("Ann", "first");
    std::fs::write(fx.root.join(".git/index.lock"), "").unwrap();
    let f = fx.file("n.md");
    let path = f.clone();
    // the user's edit lands between the write and the failing commit: simulated by a restore that sees other bytes
    std::fs::write(&f, "changed\n").unwrap();
    let restored = restore_if_unchanged(Path::new(&path), "changed\n", "one\n");
    assert!(restored, "the file still has the rejection text: put back");
    std::fs::write(&f, "typed meanwhile\n").unwrap();
    assert!(!restore_if_unchanged(Path::new(&path), "changed\n", "one\n"), "foreign text is left alone");
    assert_eq!(std::fs::read_to_string(&f).unwrap(), "typed meanwhile\n");
}

#[tokio::test]
async fn a_conflicting_two_branch_merge_is_its_own_step_and_not_uncommitted() {
    if !have_git() {
        return;
    }
    let fx = Fx::new();
    fx.write("n.md", "line\n");
    fx.commit("Ann", "base");
    fx.set_pointer("n.md", "HEAD");
    git(&fx.root, &["checkout", "-q", "-b", "side"]);
    fx.write("n.md", "side text\n");
    fx.commit("Bob", "side edit");
    git(&fx.root, &["checkout", "-q", "main"]);
    fx.write("n.md", "main text\n");
    fx.commit("Ann", "main edit");
    // conflicting merge, resolved by hand
    let o = std::process::Command::new("git").args(["-c", "user.name=T", "-c", "user.email=t@e.com", "merge", "side"]).current_dir(&fx.root).output().unwrap();
    assert!(!o.status.success(), "the merge must conflict");
    fx.write("n.md", "resolved by hand\n");
    git(&fx.root, &["add", "n.md"]);
    git(&fx.root, &["commit", "-qm", "merge side"]);
    let s = fx.state("n.md").await;
    assert_eq!(s.head_text, "resolved by hand\n");
    let last = s.commits.last().unwrap();
    assert_eq!(last.subject, "merge side");
    assert_eq!(last.text, "resolved by hand\n", "the resolution is the text after the merge commit, not a working tree change");
    assert_eq!(s.commits.iter().map(|c| c.subject.as_str()).collect::<Vec<_>>(), vec!["main edit", "merge side"], "first-parent history: the side branch's own commit is not replayed");
}

#[tokio::test]
async fn the_rejection_reports_and_checks_its_own_commit_when_another_lands_on_top() {
    if !have_git() {
        return;
    }
    let fx = Fx::new();
    fx.write("n.md", "one\n");
    fx.commit("Ann", "first");
    fx.write("n.md", "one\nagent\n");
    fx.commit("Bob", "agent edit");
    let root = fx.root.clone();
    git::test_hooks::set(move |stage| {
        if stage == "after-commit" {
            std::fs::write(root.join("theirs.md"), "theirs\n").unwrap();
            git_as(&root, "Other", &["add", "theirs.md"]);
            git_as(&root, "Other", &["commit", "-qm", "theirs"]);
        }
    });
    let f = fx.file("n.md");
    let r = reject_commit(None, &fx.db, &f, "one\n", "no", &fx.guard("n.md")).await;
    git::test_hooks::clear();
    let r = r.unwrap();
    let o = std::process::Command::new("git").args(["log", "--format=%H %s"]).current_dir(&fx.root).output().unwrap();
    let log = String::from_utf8_lossy(&o.stdout).to_string();
    let lines: Vec<&str> = log.lines().collect();
    assert!(lines[0].ends_with(" theirs") && lines[1].ends_with(" Rejected in AMark: no"), "{log}");
    assert!(lines[1].starts_with(&r.hash), "the reported commit is the rejection, not HEAD: {log} / {}", r.hash);
}

#[tokio::test]
async fn a_rejection_whose_commit_does_not_hold_the_text_is_undone_without_touching_later_commits() {
    if !have_git() {
        return;
    }
    let fx = Fx::new();
    fx.write("n.md", "one\n");
    fx.commit("Ann", "first");
    fx.write("n.md", "one\nagent\n");
    fx.commit("Bob", "agent edit");
    let root = fx.root.clone();
    git::test_hooks::set(move |stage| match stage {
        // another program writes the file between AMark's write and its commit
        "before-commit" => std::fs::write(root.join("n.md"), "someone else\n").unwrap(),
        "after-commit" => {
            std::fs::write(root.join("theirs.md"), "theirs\n").unwrap();
            git_as(&root, "Other", &["add", "theirs.md"]);
            git_as(&root, "Other", &["commit", "-qm", "theirs"]);
        }
        _ => {}
    });
    let f = fx.file("n.md");
    let e = reject_commit(None, &fx.db, &f, "one\n", "no", &fx.guard("n.md")).await;
    git::test_hooks::clear();
    let e = e.unwrap_err().to_string();
    let o = std::process::Command::new("git").args(["log", "--format=%s"]).current_dir(&fx.root).output().unwrap();
    assert_eq!(String::from_utf8_lossy(&o.stdout).trim(), "theirs\nRejected in AMark: no\nagent edit\nfirst", "{e}");
    assert!(e.contains("left"), "{e}");
}

/// F5-2: the reviewed mark moves only to the HEAD the review on screen was computed from; a commit
/// that landed meanwhile is refused (nothing moves) instead of being marked reviewed unseen.
#[tokio::test]
async fn mark_reviewed_moves_the_pointer_only_from_the_expected_head() {
    if !have_git() {
        return;
    }
    let fx = Fx::new();
    fx.write("n.md", "one\n");
    fx.commit("Ann", "first");
    fx.write("n.md", "one\ntwo\n");
    fx.commit("Ann", "second");
    fx.set_pointer("n.md", "HEAD~1");
    let seen = fx.state("n.md").await;
    let (seen_head, pointer) = (seen.head.clone().unwrap(), seen.reviewed.clone().unwrap());
    fx.write("n.md", "one\ntwo\nthree\n");
    fx.commit("Bob", "landed meanwhile");
    let err = mark_reviewed(&fx.db, &fx.file("n.md"), &seen_head).await.unwrap_err();
    assert!(err.to_string().starts_with(HEAD_MOVED), "{err}");
    assert_eq!(reviewed_get(&fx.db.conn(), &canonical_str(&fx.file("n.md"))).as_deref(), Some(pointer.as_str()), "the pointer did not move");
    let now = fx.state("n.md").await;
    let head = now.head.clone().unwrap();
    assert_eq!(mark_reviewed(&fx.db, &fx.file("n.md"), &head).await.unwrap().as_deref(), Some(head.as_str()));
    assert_eq!(fx.state("n.md").await.reviewed, Some(head));
}
