//! One-file git actions on temp repositories, through the hardened runner and the trust gate.

use super::*;
use crate::db::{self, Db};
use crate::fsutil::canonical_path;
use crate::history::{self, Home, Op};

struct Fx {
    _d: tempfile::TempDir,
    repo: PathBuf,
    db: Db,
    home: Home,
}

impl Fx {
    fn git(&self, args: &[&str]) -> String {
        let o = std::process::Command::new("git").args(["-c", "core.hooksPath=/dev/null"]).args(args).current_dir(&self.repo).output().unwrap();
        assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8_lossy(&o.stdout).trim_end().to_owned()
    }
    fn write(&self, rel: &str, text: &str) {
        let p = self.repo.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }
    fn p(&self, rel: &str) -> String {
        self.repo.join(rel).display().to_string()
    }
    fn commit_all(&self, m: &str) {
        self.git(&["add", "-A"]);
        self.git(&["commit", "-q", "-m", m]);
    }
    async fn state(&self, rel: &str) -> FileState {
        file_state(&self.db, &self.p(rel), &self.home.store).await.unwrap()
    }
    async fn commit(&self, rel: &str, m: &str, other: bool) -> AppResult<CommitOutcome> {
        commit(&self.db, &self.p(rel), m, other, &self.home.store).await
    }
    /// Files of the last commit as `name-status` lines.
    fn last(&self) -> Vec<String> {
        self.git(&["show", "--name-status", "--format=", "-M", "HEAD"]).lines().map(str::to_owned).collect()
    }
    fn amark_mv(&self, a: &str, b: &str) {
        let p = history::plan(Op::Move, &self.repo.join(a), &self.repo.join(b), false, &self.home).unwrap();
        history::execute(&p, &self.home).unwrap();
    }
}

fn empty() -> Fx {
    let d = tempfile::tempdir().unwrap();
    let repo = canonical_path(d.path()).join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    let home = Home { store: Store::at(&d.path().join("data")), db: d.path().join("data/amark.db") };
    let db = db::open(&home.db).unwrap();
    crate::git::set_trusted(&db.conn(), &repo.display().to_string(), true).unwrap();
    let f = Fx { _d: d, repo, db, home };
    f.git(&["init", "-q", "-b", "main"]);
    for (k, v) in [("user.name", "Ann"), ("user.email", "ann@example.com"), ("commit.gpgsign", "false")] {
        f.git(&["config", k, v]);
    }
    f
}

fn fx() -> Fx {
    let f = empty();
    f.write("a.md", "# A\n\none\ntwo\n");
    f.write("b.md", "# B\n");
    f.commit_all("first");
    f
}

#[tokio::test]
async fn untrusted_repositories_get_nothing() {
    let f = fx();
    crate::git::set_trusted(&f.db.conn(), &f.repo.display().to_string(), false).unwrap();
    f.write("a.md", "x\n");
    for e in [
        file_state(&f.db, &f.p("a.md"), &f.home.store).await.map(|_| ()).unwrap_err(),
        stage(&f.db, &f.p("a.md")).await.unwrap_err(),
        unstage(&f.db, &f.p("a.md")).await.unwrap_err(),
        f.commit("a.md", "m", true).await.map(|_| ()).unwrap_err(),
        blame(&f.db, &f.p("a.md")).await.map(|_| ()).unwrap_err(),
    ] {
        assert!(e.to_string().contains("not been trusted"), "{e}");
    }
    assert_eq!(f.git(&["status", "--porcelain"]), " M a.md");
}

#[tokio::test]
async fn stage_unstage_and_commit_touch_only_this_file() {
    let f = fx();
    assert!(f.commit("a.md", "m", false).await.unwrap_err().to_string().contains("nothing to commit"));
    f.write("a.md", "# A\n\none\nTWO\n");
    f.write("b.md", "# B changed\n");
    let st = f.state("a.md").await;
    assert!(st.in_head && st.unstaged && !st.staged && !st.untracked);
    assert_eq!((st.other_staged_count, st.branch.as_deref(), st.rel.as_str()), (0, Some("main"), "a.md"));

    stage(&f.db, &f.p("a.md")).await.unwrap();
    let st = f.state("a.md").await;
    assert!(st.staged && !st.unstaged);
    assert_eq!(f.git(&["status", "--porcelain"]), "M  a.md\n M b.md");
    unstage(&f.db, &f.p("a.md")).await.unwrap();
    assert_eq!(f.git(&["status", "--porcelain"]), " M a.md\n M b.md");

    // another file is staged: asked first, and left staged by the commit
    f.git(&["add", "b.md"]);
    let r = f.commit("a.md", "second", false).await.unwrap();
    assert!(!r.committed && r.needs_confirmation);
    assert_eq!((r.other_staged.clone(), r.other_staged_count), (vec!["b.md".to_owned()], 1));
    assert_eq!(f.git(&["log", "--format=%s"]), "first");
    let r = f.commit("a.md", "second\n\n# kept line", true).await.unwrap();
    assert!(r.committed && r.short.is_some());
    assert_eq!(f.last(), ["M\ta.md"]);
    assert_eq!(f.git(&["status", "--porcelain"]), "M  b.md");
    assert_eq!(f.git(&["log", "-1", "--format=%B"]).trim(), "second\n\n# kept line");
    assert!(f.commit("a.md", "  ", true).await.unwrap_err().to_string().contains("message"));
}

#[tokio::test]
async fn untracked_ignored_and_odd_names_and_an_empty_repository() {
    let f = empty();
    f.write("a[1].md", "x\n");
    f.write("a1.md", "y\n");
    let st = f.state("a[1].md").await;
    assert!(st.untracked && !st.has_commits && !st.staged);
    // in a repository without commits
    stage(&f.db, &f.p("a[1].md")).await.unwrap();
    unstage(&f.db, &f.p("a[1].md")).await.unwrap();
    assert!(f.state("a[1].md").await.untracked);
    f.commit("a[1].md", "first", false).await.unwrap();
    assert_eq!(f.git(&["ls-files"]), "a[1].md", "a file name is never a pattern");
    f.write(".gitignore", "secret.md\n");
    f.write("secret.md", "s\n");
    let st = f.state("secret.md").await;
    assert!(st.ignored);
    assert!(stage(&f.db, &f.p("secret.md")).await.unwrap_err().to_string().contains("ignores"));
    assert!(f.commit("secret.md", "m", true).await.unwrap_err().to_string().contains("ignores"));
    f.write("sub/new.md", "n\n");
    f.commit("sub/new.md", "add new", false).await.unwrap();
    assert_eq!(f.last(), ["A\tsub/new.md"]);
}

#[tokio::test]
async fn no_hook_runs_and_a_failed_commit_leaves_the_index_as_it_was() {
    let f = fx();
    let hook = f.repo.join(".git/hooks/pre-commit");
    std::fs::write(&hook, "#!/bin/sh\ntouch hooked\nexit 1\n").unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    f.write("new.md", "n\n");
    std::fs::write(f.repo.join(".git/refs/heads/main.lock"), "").unwrap();
    let e = f.commit("new.md", "m", false).await.unwrap_err().to_string();
    assert!(e.contains("git commit failed"), "{e}");
    assert_eq!(f.git(&["status", "--porcelain"]), "?? new.md");
    std::fs::remove_file(f.repo.join(".git/refs/heads/main.lock")).unwrap();
    f.commit("new.md", "m", false).await.unwrap();
    assert!(!f.repo.join("hooked").exists());
}

#[tokio::test]
async fn a_merge_in_progress_refuses() {
    let f = fx();
    f.git(&["checkout", "-q", "-b", "other"]);
    f.write("a.md", "theirs\n");
    f.commit_all("theirs");
    f.git(&["checkout", "-q", "main"]);
    f.write("a.md", "ours\n");
    f.commit_all("ours");
    let o = std::process::Command::new("git").args(["merge", "other"]).current_dir(&f.repo).output().unwrap();
    assert!(!o.status.success());
    assert!(f.state("a.md").await.conflicted);
    assert!(f.commit("a.md", "m", true).await.unwrap_err().to_string().contains("conflicts"));
    assert!(stage(&f.db, &f.p("a.md")).await.unwrap_err().to_string().contains("conflicts"));
    f.write("b.md", "# B2\n");
    assert_eq!(f.state("b.md").await.in_progress.as_deref(), Some("a merge"));
    assert!(f.commit("b.md", "m", true).await.unwrap_err().to_string().contains("merge is in progress"));
}

#[tokio::test]
async fn a_plain_move_is_one_rename_in_status_state_commit_and_history() {
    let f = fx();
    std::fs::create_dir_all(f.repo.join("docs")).unwrap();
    std::fs::rename(f.repo.join("a.md"), f.repo.join("docs/a2.md")).unwrap();
    let st = crate::git::status(&f.repo.display().to_string(), None).await.unwrap().unwrap();
    let got: Vec<(&str, &str, Option<&str>)> = st.entries.iter().map(|e| (e.kind.as_str(), e.path.as_str(), e.orig_path.as_deref())).collect();
    assert_eq!(got, [("renamed", "docs/a2.md", Some("a.md"))], "not a deletion and an untracked file");
    let s = f.state("docs/a2.md").await;
    assert_eq!(s.renamed_from.as_deref(), Some("a.md"));
    // history, show and blame follow before anything is committed
    let (_, log) = crate::git::log_for(&f.p("docs/a2.md"), 10).await.unwrap().unwrap();
    assert_eq!(log.iter().map(|c| (c.subject.as_str(), c.path.as_str())).collect::<Vec<_>>(), [("first", "a.md")]);
    assert_eq!(crate::git::show(&f.p("docs/a2.md"), "HEAD", None).await.unwrap().path, "a.md");
    let b = blame(&f.db, &f.p("docs/a2.md")).await.unwrap();
    assert_eq!(b.lines.len(), 4, "{:?}", b.unavailable);
    assert!(b.commits.iter().all(|c| !c.uncommitted));
    // staged: still one unit, and unstage undoes both sides
    stage(&f.db, &f.p("docs/a2.md")).await.unwrap();
    assert_eq!(f.git(&["status", "--porcelain"]), "R  a.md -> docs/a2.md");
    let s = f.state("docs/a2.md").await;
    assert!(s.staged && s.renamed_from.as_deref() == Some("a.md") && s.other_staged_count == 0, "{s:?}");
    unstage(&f.db, &f.p("docs/a2.md")).await.unwrap();
    assert_eq!(f.git(&["diff", "--cached", "--name-only"]), "");
    stage(&f.db, &f.p("docs/a2.md")).await.unwrap();
    let r = f.commit("docs/a2.md", "move a", false).await.unwrap();
    assert_eq!(r.paths, ["docs/a2.md", "a.md"]);
    assert_eq!(f.last(), ["R100\ta.md\tdocs/a2.md"]);
    assert_eq!(f.git(&["status", "--porcelain"]), "");
}

#[tokio::test]
async fn an_edited_file_moved_by_amark_mv_is_followed_and_committed_as_a_rename() {
    let f = fx();
    f.amark_mv("a.md", "c.md");
    f.write("c.md", "# A\n\none\ntwo\nthree\n");
    let st = crate::git::status_hinted(&f.repo.display().to_string(), None, &[("c.md".into(), "a.md".into())]).await.unwrap().unwrap();
    assert_eq!(st.entries.iter().map(|e| (e.kind.as_str(), e.path.as_str())).collect::<Vec<_>>(), [("renamed", "c.md")]);
    assert_eq!(f.state("c.md").await.renamed_from.as_deref(), Some("a.md"));
    let b = blame(&f.db, &f.p("c.md")).await.unwrap();
    assert_eq!(b.lines.len(), 5);
    assert!(b.commits[b.lines[4].commit].uncommitted && !b.commits[b.lines[0].commit].uncommitted);
    assert_eq!(b.commits[b.lines[0].commit].subject, "first");
    let hint = crate::git::hint_for(&f.db, &f.p("c.md"));
    assert_eq!(crate::git::show_hinted(&f.p("c.md"), "HEAD", None, hint.as_deref()).await.unwrap().content, "# A\n\none\ntwo\n");
    // the commit button commits it without a separate stage
    f.commit("c.md", "rename and extend", false).await.unwrap();
    assert!(f.last()[0].starts_with('R') && f.last()[0].ends_with("a.md\tc.md"), "{:?}", f.last());
    assert_eq!(f.git(&["status", "--porcelain"]), "");
    assert!(crate::git::hint_for(&f.db, &f.p("c.md")).is_none());
}

#[tokio::test]
async fn git_revisions_find_the_file_under_the_name_it_had_then() {
    let f = fx();
    f.git(&["mv", "a.md", "renamed.md"]);
    f.commit_all("rename");
    f.write("renamed.md", "# A\n\none\ntwo\nlater\n");
    f.commit_all("edit");
    // a new, unrelated file takes the old name
    f.write("a.md", "unrelated\n");
    f.commit_all("new a");
    let at = |rev: &'static str| {
        let p = f.p("renamed.md");
        async move { crate::git::show(&p, rev, None).await }
    };
    let first = at("HEAD~3").await.unwrap();
    assert_eq!((first.path.as_str(), first.content.as_str()), ("a.md", "# A\n\none\ntwo\n"));
    assert_eq!(at("HEAD~2").await.unwrap().path, "renamed.md");
    assert_eq!(at("HEAD").await.unwrap().content, "# A\n\none\ntwo\nlater\n");
    // renamed back and forth, and from another branch
    f.git(&["checkout", "-q", "-b", "side", "HEAD~3"]);
    f.write("a.md", "# A\n\nside\n");
    f.commit_all("side edit");
    f.git(&["checkout", "-q", "main"]);
    assert_eq!(at("side").await.unwrap().content, "# A\n\nside\n");
    assert!(at("nope").await.is_err());
}

#[tokio::test]
async fn a_new_file_under_the_old_name_and_empty_files_are_not_swept_into_a_rename() {
    let f = fx();
    f.git(&["mv", "a.md", "moved.md"]);
    f.write("a.md", "a new file that must stay out\n");
    let st = f.state("moved.md").await;
    assert_eq!(st.renamed_from, None, "{st:?}");
    f.commit("moved.md", "only the new name", true).await.unwrap();
    assert!(f.last().iter().all(|l| l.ends_with("moved.md")), "{:?}", f.last());
    assert_eq!(std::fs::read_to_string(f.repo.join("a.md")).unwrap(), "a new file that must stay out\n");
    f.write("empty.md", "");
    f.commit_all("empty");
    std::fs::remove_file(f.repo.join("empty.md")).unwrap();
    f.write("other-empty.md", "");
    assert_eq!(f.state("other-empty.md").await.renamed_from, None);
    let st = crate::git::status(&f.repo.display().to_string(), None).await.unwrap().unwrap();
    assert!(st.entries.iter().all(|e| e.kind != "renamed"), "{:?}", st.entries);
}

#[tokio::test]
async fn blame_names_commits_and_marks_uncommitted_lines() {
    let f = fx();
    f.git(&["config", "user.name", "Bob"]);
    f.write("a.md", "# A\n\nONE\ntwo\n");
    f.commit_all("shout");
    f.write("a.md", "# A\n\nONE\ntwo\nnew line\n");
    let b = blame(&f.db, &f.p("a.md")).await.unwrap();
    let who: Vec<(usize, &str, &str)> = b.lines.iter().map(|l| (l.line, b.commits[l.commit].author.as_str(), b.commits[l.commit].subject.as_str())).collect();
    assert_eq!(who, [(1, "Ann", "first"), (2, "Ann", "first"), (3, "Bob", "shout"), (4, "Ann", "first"), (5, "Not committed", "")]);
    assert_eq!(b.lines[4].text, "new line");
    assert!(b.commits[b.lines[2].commit].time > 0 && b.commits[b.lines[2].commit].short.len() == 7);
    f.write("loose.md", "x\n");
    assert!(blame(&f.db, &f.p("loose.md")).await.unwrap().unavailable.unwrap().contains("not committed"));
}

// ---- the edit policy ----

fn protect(f: &Fx) {
    f.write(".amark/policy.toml", "\"CLAUDE.md\" = \"propose\"\n\"rules/**\" = \"propose\"\n\"c.md\" = \"comment\"\n");
    f.write("CLAUDE.md", "# Rules\n");
    f.write("rules/one.md", "one\n");
    f.write("c.md", "text\n");
    f.commit_all("protected files");
}

#[tokio::test]
async fn unapproved_content_of_protected_files_is_never_committed() {
    let f = fx();
    protect(&f);
    f.write("CLAUDE.md", "# Rules\n\nplanted\n");
    let st = f.state("CLAUDE.md").await;
    assert!(st.blocked.as_deref().unwrap().contains("not approved") || st.blocked.as_deref().unwrap().contains("approval"), "{:?}", st.blocked);
    let head = f.git(&["rev-parse", "HEAD"]);
    let e = f.commit("CLAUDE.md", "m", true).await.unwrap_err().to_string();
    assert!(e.contains("Not committed") && e.contains("CLAUDE.md"), "{e}");
    assert_eq!(f.git(&["rev-parse", "HEAD"]), head);
    // a new protected file, and a comment file with changed text
    f.write("rules/new.md", "n\n");
    assert!(f.commit("rules/new.md", "m", true).await.is_err());
    assert_eq!(f.git(&["status", "--porcelain", "rules"]), "?? rules/new.md");
    f.write("c.md", "other text\n");
    assert!(f.commit("c.md", "m", true).await.is_err());
    f.write("c.md", "<!--amark: {\"author\":\"A\",\"time\":\"2026-01-01T00:00:00Z\"}@@hm-->text<!--amark-end-->\n");
    f.commit("c.md", "a comment", true).await.unwrap();
    // approved (a click in the app records it): commits
    f.home.store.record_approval(&f.repo.join("CLAUDE.md"), "# Rules\n\nplanted\n", "ui").unwrap();
    assert!(f.state("CLAUDE.md").await.blocked.is_none());
    f.commit("CLAUDE.md", "approved change", true).await.unwrap();
    // an unprotected file is blocked while the policy file itself is unapproved (as the hook would)
    f.write(".amark/policy.toml", "\"CLAUDE.md\" = \"direct\"\n");
    f.home.store.record_approval(&f.repo.join(".amark/policy.toml"), "\"CLAUDE.md\" = \"propose\"\n", "ui").unwrap();
    f.write("b.md", "# B3\n");
    assert!(f.commit("b.md", "m", true).await.unwrap_err().to_string().contains("policy.toml"));
}

#[tokio::test]
async fn moving_a_protected_file_commits_only_when_the_user_confirmed_the_move() {
    let f = fx();
    protect(&f);
    // a plain `mv`: the removal was never confirmed
    std::fs::rename(f.repo.join("rules/one.md"), f.repo.join("rules/two.md")).unwrap();
    let e = f.commit("rules/two.md", "sneaky", true).await.unwrap_err().to_string();
    assert!(e.contains("rules/one.md") && e.contains("rules/two.md"), "{e}");
    std::fs::rename(f.repo.join("rules/two.md"), f.repo.join("rules/one.md")).unwrap();
    // `amark mv`, confirmed in a terminal
    f.amark_mv("rules/one.md", "rules/two.md");
    assert!(f.state("rules/two.md").await.blocked.is_none(), "{:?}", f.state("rules/two.md").await.blocked);
    f.commit("rules/two.md", "move rule", true).await.unwrap();
    assert_eq!(f.last(), ["R100\trules/one.md\trules/two.md"]);
}

/// "Another program" acting at the commit's test seam: changes the file just before AMark's commit
/// (so the committed blob is not the checked one) and/or commits on top right after it.
fn other_program(repo: &Path, change_before: Option<(&'static str, &'static str)>, commit_after: bool) {
    let repo = repo.to_path_buf();
    crate::git::test_hooks::set(move |stage| {
        let g = |args: &[&str]| {
            let o = std::process::Command::new("git").args(["-c", "core.hooksPath=/dev/null", "-c", "user.name=Other", "-c", "user.email=o@example.com"]).args(args).current_dir(&repo).output().unwrap();
            assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        };
        match stage {
            "before-commit" => {
                if let Some((rel, text)) = change_before {
                    std::fs::write(repo.join(rel), text).unwrap();
                }
            }
            "after-commit" if commit_after => {
                std::fs::write(repo.join("theirs.md"), "theirs\n").unwrap();
                g(&["add", "theirs.md"]);
                g(&["commit", "-q", "-m", "theirs"]);
            }
            _ => {}
        }
    });
}

#[tokio::test]
async fn a_failed_check_undoes_only_amarks_own_commit() {
    let f = fx();
    let before = f.git(&["rev-parse", "HEAD"]);
    f.write("a.md", "# A\n\nmine\n");
    other_program(&f.repo, Some(("a.md", "# A\n\nchanged in that instant\n")), false);
    let e = f.commit("a.md", "mine", false).await.unwrap_err().to_string();
    crate::git::test_hooks::clear();
    assert!(e.contains("undone"), "{e}");
    assert_eq!(f.git(&["rev-parse", "HEAD"]), before);
}

#[tokio::test]
async fn a_failed_check_never_rewinds_a_commit_another_program_made_on_top() {
    let f = fx();
    f.write("a.md", "# A\n\nmine\n");
    other_program(&f.repo, Some(("a.md", "# A\n\nchanged in that instant\n")), true);
    let e = f.commit("a.md", "mine", false).await.unwrap_err().to_string();
    crate::git::test_hooks::clear();
    assert_eq!(f.git(&["log", "--format=%s"]), "theirs\nmine\nfirst", "the other program's commit stays: {e}");
    assert!(e.contains("left"), "{e}");
}

#[tokio::test]
async fn the_reported_commit_is_amarks_even_when_another_lands_on_top() {
    let f = fx();
    f.write("a.md", "# A\n\nmine\n");
    other_program(&f.repo, None, true);
    let out = f.commit("a.md", "mine", false).await.unwrap();
    crate::git::test_hooks::clear();
    assert_eq!(f.git(&["log", "--format=%s"]), "theirs\nmine\nfirst");
    assert_eq!(out.hash.unwrap(), f.git(&["rev-parse", "HEAD~1"]));
}

#[tokio::test]
async fn own_commit_follows_the_first_parent_line() {
    let f = empty();
    f.write("a.md", "a\n");
    f.commit_all("root");
    let root = f.git(&["rev-parse", "HEAD"]);
    assert_eq!(crate::git::own_commit(&f.repo, None).await.unwrap(), Some(root.clone()));
    f.write("a.md", "b\n");
    f.commit_all("ours");
    let ours = f.git(&["rev-parse", "HEAD"]);
    f.write("a.md", "c\n");
    f.commit_all("theirs");
    assert_eq!(crate::git::own_commit(&f.repo, Some(&root)).await.unwrap(), Some(ours.clone()));
    // the branch moved on: no undo, nothing changed
    assert!(!crate::git::undo_own_commit(&f.repo, Some(&root), &ours).await.unwrap());
    assert_eq!(f.git(&["log", "--format=%s"]), "theirs\nours\nroot");
    // reset by another program: AMark's commit is not on the line any more
    f.git(&["reset", "-q", "--hard", &root]);
    assert_eq!(crate::git::own_commit(&f.repo, Some(&ours)).await.unwrap(), None);
}
