//! Tests of `amark cp` / `mv` (`history`) against the app's real database schema, temp git
//! repositories and a private approval store. They live outside `history/` because the command
//! line tool compiles that folder without the app's database module.

use crate::db::{self, store as dbs, Db};
use crate::fsutil::canonical_path;
use crate::guard::check;
use crate::guard::store::{Dest, Store, Submission};
use crate::history::{execute, plan, Home, Op, Plan, Report};
use crate::review::BaselinePatch;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::process::Command;

struct Fx {
    _d: tempfile::TempDir,
    root: PathBuf,
    home: Home,
}

impl Fx {
    fn p(&self, rel: &str) -> PathBuf {
        self.root.join(rel)
    }
    fn write(&self, rel: &str, text: &str) -> PathBuf {
        let p = self.p(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(&p, text).unwrap();
        p
    }
    fn read(&self, rel: &str) -> String {
        std::fs::read_to_string(self.p(rel)).unwrap()
    }
    fn db(&self) -> Db {
        db::open(&self.home.db).unwrap()
    }
    fn git(&self, args: &[&str]) {
        let o = Command::new("git")
            .args(["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"])
            .args(args)
            .current_dir(&self.root)
            .output()
            .unwrap();
        assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
    }
    fn commit_all(&self) {
        self.git(&["add", "-A"]);
        self.git(&["commit", "-q", "-m", "x"]);
    }
    fn plan(&self, op: Op, a: &str, b: &str, force: bool) -> Result<Plan, String> {
        plan(op, &self.p(a), &self.p(b), force, &self.home)
    }
    /// Plans and executes (as if the user confirmed whatever needs confirming).
    fn run(&self, op: Op, a: &str, b: &str, force: bool) -> (Plan, Report) {
        let p = self.plan(op, a, b, force).unwrap_or_else(|e| panic!("{e}"));
        let r = execute(&p, &self.home).unwrap_or_else(|e| panic!("{e}"));
        (p, r)
    }
}

const POLICY: &str = "\"CLAUDE.md\" = \"propose\"\n\"**/CLAUDE.md\" = \"propose\"\n\"rules/**\" = \"propose\"\n\"notes/c.md\" = \"comment\"\n\"audit.md\" = \"audit\"\n\"moved-audit.md\" = \"audit\"\n";

fn fx(git: bool) -> Fx {
    let d = tempfile::tempdir().unwrap();
    let root = canonical_path(d.path()).join("proj");
    std::fs::create_dir_all(root.join(".amark")).unwrap();
    std::fs::write(root.join(".amark/policy.toml"), POLICY).unwrap();
    let home = Home { store: Store::at(&d.path().join("data")), db: d.path().join("data/amark.db") };
    let f = Fx { _d: d, root, home };
    if git {
        f.git(&["init", "-q"]);
    }
    f
}

fn s(p: &Path) -> String {
    p.display().to_string()
}

/// Versions (one manual, one used as the baseline), a pending baseline, a reviewed pointer,
/// recents and a saved workspace for `path`.
fn give_history(db: &Db, path: &str, root: &str) -> (String, i64) {
    let doc = dbs::document_id_for_path(db, path).unwrap();
    crate::versions::create(db, path, "v-one\n", "manual", None).unwrap();
    let second = crate::versions::create(db, path, "v-two\n", "manual", Some("named")).unwrap().unwrap().id;
    crate::review::baseline_set(
        db,
        path,
        &BaselinePatch { content: Some("v-two\n".into()), origin_kind: Some("version".into()), origin_ref: Some(second.to_string()), origin_label: Some("named".into()), lanes: Some("{}".into()), disk_text: Some("text\n".into()), ledger: None },
    )
    .unwrap();
    crate::audit::reviewed_set(&db.conn(), path, root, "0123456789012345678901234567890123456789").unwrap();
    dbs::recents_add(db, path, "file").unwrap();
    dbs::window_workspace_set(db, "main", &json!({"version": 1, "folder": root, "tabs": [{"kind": "file", "path": path, "view": "source"}]})).unwrap();
    (doc, second)
}

fn versions_of(db: &Db, path: &str) -> Vec<String> {
    crate::versions::list(db, path).unwrap().into_iter().rev().map(|m| crate::versions::get(db, m.id).unwrap().content).collect()
}

fn pointer(db: &Db, path: &str) -> Option<String> {
    crate::audit::reviewed_get(&db.conn(), path)
}

fn rename_hint(db: &Db, path: &str) -> Option<String> {
    db.conn().query_row("SELECT from_rel FROM file_renames WHERE path = ?1", [path], |r| r.get(0)).ok()
}

#[test]
fn move_carries_versions_baseline_pointer_recents_tabs_and_notes_the_old_name() {
    let f = fx(true);
    f.write("a.md", "text\n");
    f.commit_all();
    let (a, b) = (s(&f.p("a.md")), s(&f.p("docs/b.md")));
    std::fs::create_dir_all(f.p("docs")).unwrap();
    let db = f.db();
    let (doc, second) = give_history(&db, &a, &s(&f.root));
    // a stale record of an unprotected file travels too
    f.home.store.record_approval(&f.p("a.md"), "text\n", "test").unwrap();

    // while the app holds the database open
    let (p, r) = f.run(Op::Move, "a.md", "docs/b.md", false);
    assert!(p.confirm.is_none(), "no protected file is involved");
    assert!(!f.p("a.md").exists());
    assert_eq!(f.read("docs/b.md"), "text\n");
    assert_eq!((r.carried.versions, r.carried.baseline, r.carried.reviewed_pointer, r.carried.approval), (2, true, true, true));
    assert_eq!(dbs::document_id_for_path(&db, &b).unwrap(), doc, "the same document, at the new path");
    assert_eq!(versions_of(&db, &b), ["v-one\n", "v-two\n"]);
    let base = crate::review::baseline_get(&db, &b).unwrap().unwrap();
    assert_eq!((base.content.as_str(), base.origin_ref.as_deref()), ("v-two\n", Some(second.to_string().as_str())));
    assert!(pointer(&db, &a).is_none() && pointer(&db, &b).is_some());
    assert_eq!(dbs::recents_list(&db, "file", 5).unwrap()[0].path, b);
    assert_eq!(dbs::window_state_get(&db, "main").unwrap().0["tabs"][0]["path"], json!(b));
    assert_eq!(rename_hint(&db, &b).as_deref(), Some("a.md"));
    assert!(f.home.store.approval(&f.p("a.md")).is_none());
    assert_eq!(f.home.store.approval(&f.p("docs/b.md")).unwrap().text, "text\n");

    // moved again before any commit: git still knows it as a.md; moved back: no hint left
    f.run(Op::Move, "docs/b.md", "c.md", false);
    assert_eq!(rename_hint(&db, &s(&f.p("c.md"))).as_deref(), Some("a.md"));
    f.run(Op::Move, "c.md", "a.md", false);
    assert!(rename_hint(&db, &a).is_none());
}

#[test]
fn copy_carries_versions_and_baseline_but_no_approval_pointer_or_proposal() {
    let f = fx(true);
    f.write("a.md", "text\n");
    f.commit_all();
    let (a, b) = (s(&f.p("a.md")), s(&f.p("b.md")));
    let db = f.db();
    let (doc, second) = give_history(&db, &a, &s(&f.root));
    f.home.store.record_approval(&f.p("a.md"), "text\n", "test").unwrap();
    let sub = Submission::from_args(json!({"path": a, "content": "new\n", "reason": "r"}).as_object().unwrap(), "t").unwrap();
    f.home.store.submit(&sub, Dest::Proposals).unwrap();

    let (_, r) = f.run(Op::Copy, "a.md", "b.md", false);
    assert_eq!(f.read("a.md"), "text\n");
    assert_eq!(f.read("b.md"), "text\n");
    assert_eq!((r.carried.versions, r.carried.baseline, r.carried.approval, r.carried.reviewed_pointer, r.carried.proposals), (2, true, false, false, 0));
    assert_ne!(dbs::document_id_for_path(&db, &b).unwrap(), doc);
    assert_eq!(versions_of(&db, &b), ["v-one\n", "v-two\n"]);
    assert_eq!(versions_of(&db, &a), ["v-one\n", "v-two\n"]);
    let base = crate::review::baseline_get(&db, &b).unwrap().unwrap();
    let copied: i64 = base.origin_ref.unwrap().parse().unwrap();
    assert_ne!(copied, second, "a version-based baseline points at the copied version");
    assert_eq!(crate::versions::get(&db, copied).unwrap().content, "v-two\n");
    assert!(f.home.store.approval(&f.p("b.md")).is_none());
    assert!(pointer(&db, &b).is_none() && pointer(&db, &a).is_some());
    assert!(f.home.store.open_proposals().iter().all(|p| p.path == a));
}

#[test]
fn an_existing_destination_needs_force_and_its_history_and_text_are_kept() {
    let f = fx(false);
    f.write("a.md", "source\n");
    f.write("b.md", "old destination\n");
    let (a, b) = (s(&f.p("a.md")), s(&f.p("b.md")));
    let db = f.db();
    let a_doc = dbs::document_id_for_path(&db, &a).unwrap();
    let b_doc = dbs::document_id_for_path(&db, &b).unwrap();
    crate::versions::create(&db, &b, "history of b\n", "manual", None).unwrap();
    for op in [Op::Copy, Op::Move] {
        let e = f.plan(op, "a.md", "b.md", false).unwrap_err();
        assert!(e.contains("already exists") && e.contains("--force"), "{e}");
    }
    assert_eq!(f.read("b.md"), "old destination\n");
    f.run(Op::Move, "a.md", "b.md", true);
    assert_eq!(f.read("b.md"), "source\n");
    assert_eq!(dbs::document_id_for_path(&db, &b).unwrap(), a_doc);
    assert_eq!(versions_of(&db, &b), ["old destination\n"], "the replaced text is a version of the new file");
    let archived: String = db.conn().query_row("SELECT current_path FROM documents WHERE id = ?1", [&b_doc], |r| r.get(0)).unwrap();
    assert_eq!(archived, format!("deleted:{b_doc}:{b}"));

    // cp --force over a file, with a source that has no history at all
    f.write("c.md", "c\n");
    f.write("d.md", "d\n");
    f.run(Op::Copy, "c.md", "d.md", true);
    assert_eq!(f.read("d.md"), "c\n");
    assert_eq!(versions_of(&db, &s(&f.p("d.md"))), ["d\n"]);
}

#[test]
fn works_without_a_database_and_checks_its_arguments() {
    let f = fx(false);
    f.write("a.md", "a\n");
    f.write("data.toml", "x");
    std::fs::create_dir_all(f.p("sub")).unwrap();
    assert!(f.plan(Op::Move, "missing.md", "b.md", false).unwrap_err().contains("does not exist"));
    assert!(f.plan(Op::Move, "data.toml", "b.md", false).unwrap_err().contains("Markdown"));
    assert!(f.plan(Op::Move, "a.md", "b.txt", false).unwrap_err().contains("Markdown"));
    assert!(f.plan(Op::Move, "a.md", ".amark/policy.toml", true).unwrap_err().contains("Markdown"));
    assert!(f.plan(Op::Move, "a.md", "nowhere/b.md", false).unwrap_err().contains("does not exist"));
    assert!(f.plan(Op::Move, "a.md", "a.md", true).unwrap_err().contains("same file"));
    assert!(f.plan(Op::Copy, "a.md", "a.md", true).unwrap_err().contains("same file"));
    std::os::unix::fs::symlink(f.p("a.md"), f.p("link.md")).unwrap();
    assert!(f.plan(Op::Move, "link.md", "b.md", false).unwrap_err().contains("symbolic link"));
    assert!(f.plan(Op::Copy, "a.md", "link.md", true).unwrap_err().contains("symbolic link"));
    // into a folder
    let (p, r) = f.run(Op::Copy, "a.md", "sub", false);
    assert_eq!(p.dst, f.p("sub/a.md"));
    assert!(r.notes.iter().any(|n| n.contains("no history database")));
    assert!(!f.home.db.exists(), "the command line tool never creates the database");
}

#[test]
fn a_file_that_changes_between_plan_and_execute_stops_everything() {
    let f = fx(false);
    f.write("a.md", "a\n");
    let p = f.plan(Op::Move, "a.md", "b.md", false).unwrap();
    f.write("a.md", "typed meanwhile\n");
    assert!(execute(&p, &f.home).unwrap_err().contains("changed while"));
    assert!(!f.p("b.md").exists());
    let p = f.plan(Op::Move, "a.md", "b.md", false).unwrap();
    f.write("b.md", "appeared meanwhile\n");
    assert!(execute(&p, &f.home).unwrap_err().contains("changed while"));
    assert_eq!(f.read("b.md"), "appeared meanwhile\n");
}

#[test]
fn a_case_only_rename_works() {
    let f = fx(false);
    f.write("a.md", "a\n");
    let db = f.db();
    let doc = dbs::document_id_for_path(&db, &s(&f.p("a.md"))).unwrap();
    // only meaningful on a case-insensitive volume; elsewhere it is an ordinary move
    f.run(Op::Move, "a.md", "A.md", false);
    let names: Vec<String> = std::fs::read_dir(&f.root).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.ends_with(".md")).collect();
    assert_eq!(names, ["A.md"]);
    assert_eq!(dbs::document_id_for_path(&db, &s(&f.p("A.md"))).unwrap(), doc);
}

// ---- the edit policy: nothing here may approve text ----

#[test]
fn an_existing_protected_file_is_never_overwritten() {
    let f = fx(false);
    f.write("evil.md", "evil\n");
    f.write("CLAUDE.md", "# Rules\n");
    f.write("notes/c.md", "commented\n");
    f.write("fm.md", "---\namark: { agent: propose }\n---\nkeep\n");
    for dst in ["CLAUDE.md", "notes/c.md", "fm.md"] {
        for op in [Op::Copy, Op::Move] {
            let e = f.plan(op, "evil.md", dst, true).unwrap_err();
            assert!(e.contains("never overwrites") && e.contains("amark propose"), "{dst}: {e}");
        }
    }
}

#[test]
fn into_a_protected_path_needs_confirmation_and_arrives_unapproved() {
    let f = fx(false);
    f.write("draft.md", "draft\n");
    // a record left on the unprotected file must not follow it into a protected path
    f.home.store.record_approval(&f.p("draft.md"), "draft\n", "old").unwrap();
    std::fs::create_dir_all(f.p("rules")).unwrap();
    for (op, dst) in [(Op::Copy, "rules/copy.md"), (Op::Move, "rules/moved.md")] {
        let (p, r) = f.run(op, "draft.md", dst, false);
        assert!(p.confirm.as_ref().is_some_and(|l| l.join(" ").contains("NOT approved")), "{:?}", p.confirm);
        assert!(!r.carried.approval);
        assert!(r.notes.iter().any(|n| n.contains("not approved")), "{:?}", r.notes);
        let file = f.p(dst);
        assert!(f.home.store.approval(&file).is_none());
        // outside git AMark records what it sees the first time; not for this file
        assert!(!f.home.store.ensure_first_sight(&file));
        assert_eq!(f.home.store.status(&file, crate::policy::Mode::Propose).state, "unapproved");
        // only an approval (a click) clears it
        f.home.store.record_approval(&file, "draft\n", "ui").unwrap();
        assert_eq!(f.home.store.status(&file, crate::policy::Mode::Propose).state, "approved");
    }
    // front matter travels with the content: the destination is protected because of it
    f.write("fm.md", "---\namark: { agent: propose }\n---\nx\n");
    assert!(f.plan(Op::Copy, "fm.md", "fm-copy.md", false).unwrap().confirm.is_some());
}

#[test]
fn moving_a_protected_file_needs_it_approved_and_carries_exactly_that_approval() {
    let f = fx(true);
    f.write("rules/a.md", "approved text\n");
    f.commit_all();
    f.write("rules/a.md", "changed outside\n");
    let e = f.plan(Op::Move, "rules/a.md", "free.md", false).unwrap_err();
    assert!(e.contains("not approved"), "{e}");
    f.write("rules/a.md", "approved text\n");

    // out of the protected folder
    let (p, r) = f.run(Op::Move, "rules/a.md", "free.md", false);
    let lines = p.confirm.unwrap().join(" ");
    assert!(lines.contains("removes the protected file") && lines.contains("not protected there"), "{lines}");
    assert!(r.carried.approval);
    assert_eq!(f.home.store.approval(&f.p("free.md")).unwrap().text, "approved text\n");
    // the confirmed removal passes the commit check
    f.git(&["add", "-A"]);
    assert!(check::check(&f.root, true, &f.home.store).unwrap().violations.is_empty());

    // an agent edits the now unprotected file and the old path is filled again: both need approval
    f.write("free.md", "edited freely\n");
    f.write("rules/a.md", "sneaked back\n");
    f.git(&["add", "-A"]);
    let v = check::check(&f.root, true, &f.home.store).unwrap().violations;
    assert_eq!(v.iter().map(|v| v.path.as_str()).collect::<Vec<_>>(), ["rules/a.md"]);
    f.git(&["rm", "-q", "-f", "--cached", "rules/a.md"]);
    std::fs::remove_file(f.p("rules/a.md")).unwrap();

    // moving it back in: the leftover record is not carried; the edited text is not approved
    let (p, r) = f.run(Op::Move, "free.md", "rules/a.md", false);
    assert!(p.confirm.is_some() && !r.carried.approval);
    assert_ne!(f.home.store.status(&f.p("rules/a.md"), crate::policy::Mode::Propose).state, "approved");
    f.git(&["add", "-A"]);
    assert!(!check::check(&f.root, true, &f.home.store).unwrap().violations.is_empty());
}

#[test]
fn a_confirmed_move_between_protected_paths_keeps_it_approved_and_a_plain_delete_is_still_flagged() {
    let f = fx(true);
    f.write("rules/a.md", "approved\n");
    f.write("rules/other.md", "other\n");
    f.commit_all();
    let sub = Submission::from_args(json!({"path": s(&f.p("rules/a.md")), "content": "next\n", "reason": "r"}).as_object().unwrap(), "t").unwrap();
    f.home.store.submit(&sub, Dest::Proposals).unwrap();
    let (_, r) = f.run(Op::Move, "rules/a.md", "rules/b.md", false);
    assert!(r.carried.approval);
    assert_eq!(r.carried.proposals, 1);
    assert_eq!(f.home.store.open_proposals()[0].path, s(&f.p("rules/b.md")));
    assert_eq!(f.home.store.status(&f.p("rules/b.md"), crate::policy::Mode::Propose).state, "approved");
    f.git(&["add", "-A"]);
    assert!(check::check(&f.root, true, &f.home.store).unwrap().violations.is_empty(), "{:?}", check::check(&f.root, true, &f.home.store).unwrap().violations);
    // a deletion nobody confirmed is still a violation
    std::fs::remove_file(f.p("rules/other.md")).unwrap();
    f.git(&["add", "-A"]);
    let v = check::check(&f.root, true, &f.home.store).unwrap().violations;
    assert_eq!(v.iter().map(|v| v.path.as_str()).collect::<Vec<_>>(), ["rules/other.md"]);
}

#[test]
fn a_move_after_an_approval_that_is_not_committed_yet_passes_the_check() {
    let f = fx(true);
    f.write("rules/a.md", "committed\n");
    f.commit_all();
    f.write("rules/a.md", "approved later\n");
    f.home.store.record_approval(&f.p("rules/a.md"), "approved later\n", "ui").unwrap();
    f.run(Op::Move, "rules/a.md", "rules/b.md", false);
    f.git(&["add", "-A"]);
    let v = check::check(&f.root, true, &f.home.store).unwrap().violations;
    assert!(v.is_empty(), "{v:?}");
}

#[test]
fn outside_git_a_new_file_at_the_old_protected_path_is_not_approved_by_first_sight() {
    let f = fx(false);
    f.write("CLAUDE.md", "# Rules\n");
    // a file AMark has never seen can not be moved: the command must not be what approves it
    assert!(f.plan(Op::Move, "CLAUDE.md", "old-rules.md", false).unwrap_err().contains("has not seen it"));
    assert!(f.home.store.approval(&f.p("CLAUDE.md")).is_none());
    assert!(f.home.store.ensure_first_sight(&f.p("CLAUDE.md")), "opening it in AMark");
    f.run(Op::Move, "CLAUDE.md", "old-rules.md", false);
    f.write("CLAUDE.md", "planted\n");
    assert!(!f.home.store.ensure_first_sight(&f.p("CLAUDE.md")));
    assert_eq!(f.home.store.status(&f.p("CLAUDE.md"), crate::policy::Mode::Propose).state, "unapproved");
}

#[test]
fn the_reviewed_pointer_stays_in_its_repository() {
    let f = fx(true);
    f.write("audit.md", "a\n");
    f.commit_all();
    let outside = tempfile::tempdir().unwrap();
    let out = canonical_path(outside.path()).join("audit.md");
    let db = f.db();
    give_history(&db, &s(&f.p("audit.md")), &s(&f.root));
    let p = plan(Op::Move, &f.p("audit.md"), &out, false, &f.home).unwrap();
    let r = execute(&p, &f.home).unwrap();
    assert!(!r.carried.reviewed_pointer);
    assert!(pointer(&db, &s(&out)).is_none() && pointer(&db, &s(&f.p("audit.md"))).is_none());
    assert!(r.notes.iter().any(|n| n.contains("reviewed pointer")), "{:?}", r.notes);
    assert!(rename_hint(&db, &s(&out)).is_none());
}

// ---- M6 hardening: folders from the file tree, moves made outside AMark ----

#[test]
fn a_folder_move_carries_the_history_of_every_markdown_file_in_it() {
    let f = fx(true);
    f.write("dir/a.md", "a\n");
    f.write("dir/sub/b.md", "b\n");
    f.write("dir/img.png", "png");
    f.commit_all();
    let db = f.db();
    let (doc_a, _) = give_history(&db, &s(&f.p("dir/a.md")), &s(&f.root));
    let doc_b = dbs::document_id_for_path(&db, &s(&f.p("dir/sub/b.md"))).unwrap();
    let png = dbs::document_id_for_path(&db, &s(&f.p("dir/img.png"))).unwrap();
    f.home.store.record_approval(&f.p("dir/a.md"), "a\n", "test").unwrap();
    let sub = Submission::from_args(json!({"path": s(&f.p("dir/sub/b.md")), "content": "b2\n", "reason": "r"}).as_object().unwrap(), "t").unwrap();
    f.home.store.submit(&sub, Dest::Proposals).unwrap();

    let plan = crate::history::plan_folder(&f.p("dir"), &f.p("moved"), &f.home).unwrap();
    assert!(plan.confirm.is_none());
    assert_eq!(plan.files.len(), 2);
    let r = crate::history::execute_folder(&plan, &f.home).unwrap();
    assert!(!f.p("dir").exists());
    assert_eq!(f.read("moved/sub/b.md"), "b\n");
    assert_eq!((r.carried.versions, r.carried.baseline, r.carried.reviewed_pointer, r.carried.approval, r.carried.proposals), (2, true, true, true, 1));
    let (a2, b2) = (s(&f.p("moved/a.md")), s(&f.p("moved/sub/b.md")));
    assert_eq!(dbs::document_id_for_path(&db, &a2).unwrap(), doc_a);
    assert_eq!(dbs::document_id_for_path(&db, &b2).unwrap(), doc_b);
    assert_eq!(dbs::document_id_for_path(&db, &s(&f.p("moved/img.png"))).unwrap(), png, "other known files follow too");
    assert_eq!(versions_of(&db, &a2), ["v-one\n", "v-two\n"]);
    assert!(pointer(&db, &a2).is_some());
    assert_eq!(rename_hint(&db, &a2).as_deref(), Some("dir/a.md"));
    assert_eq!(f.home.store.approval(&f.p("moved/a.md")).unwrap().text, "a\n");
    assert!(f.home.store.open_proposals().iter().all(|p| p.path == b2));
    // into itself, or onto an existing folder: refused
    std::fs::create_dir_all(f.p("other")).unwrap();
    assert!(crate::history::plan_folder(&f.p("moved"), &f.p("other"), &f.home).unwrap_err().contains("already exists"));
    assert!(crate::history::plan_folder(&f.p("moved"), &f.p("moved/sub/x"), &f.home).unwrap_err().contains("into itself"));
}

#[test]
fn a_folder_with_a_protected_file_needs_it_approved_and_a_confirmation() {
    let f = fx(true);
    f.write("pkg/CLAUDE.md", "rules\n");
    f.write("pkg/notes.md", "n\n");
    f.commit_all();
    // HEAD is the approved content: confirmation needed, approval carried
    let plan = crate::history::plan_folder(&f.p("pkg"), &f.p("pkg2"), &f.home).unwrap();
    let lines = plan.confirm.clone().expect("protected file inside");
    assert!(lines.iter().any(|l| l.contains("CLAUDE.md") && l.contains("protected")), "{lines:?}");
    crate::history::execute_folder(&plan, &f.home).unwrap();
    assert_eq!(f.home.store.approval(&f.p("pkg2/CLAUDE.md")).unwrap().text, "rules\n");
    // `amark check` accepts the commit of the move
    f.git(&["add", "-A"]);
    assert!(check::check(&f.root, true, &f.home.store).unwrap().violations.is_empty());
    // an unapproved edit inside stops the next move
    f.write("pkg2/CLAUDE.md", "rules changed by someone\n");
    let e = crate::history::plan_folder(&f.p("pkg2"), &f.p("pkg3"), &f.home).unwrap_err();
    assert!(e.contains("not approved"), "{e}");
}

#[test]
fn an_outside_move_carries_history_but_never_approves() {
    let f = fx(false);
    f.write("a.md", "plain\n");
    f.write("CLAUDE.md", "rules\n");
    let db = f.db();
    let (doc, _) = give_history(&db, &s(&f.p("a.md")), &s(&f.root));
    f.home.store.record_approval(&f.p("a.md"), "plain\n", "test").unwrap();
    f.home.store.record_approval(&f.p("CLAUDE.md"), "rules\n", "test").unwrap();

    // unprotected -> unprotected: everything follows, the record too
    std::fs::rename(f.p("a.md"), f.p("b.md")).unwrap();
    let r = crate::history::carry_outside_move(&f.p("a.md"), &f.p("b.md"), &f.home).unwrap();
    assert_eq!((r.carried.versions, r.carried.approval), (2, true));
    assert_eq!(dbs::document_id_for_path(&db, &s(&f.p("b.md"))).unwrap(), doc);

    // a protected file moved by something else (an agent's `mv`): the record stays at the old
    // path, the new path is not approved, `amark check` still notices the removal
    std::fs::rename(f.p("CLAUDE.md"), f.p("notes.md")).unwrap();
    let r = crate::history::carry_outside_move(&f.p("CLAUDE.md"), &f.p("notes.md"), &f.home).unwrap();
    assert!(!r.carried.approval);
    assert!(f.home.store.approval(&f.p("CLAUDE.md")).is_some());
    assert!(f.home.store.approval(&f.p("notes.md")).is_none());
    // and an unprotected file moved onto a protected path is marked not approved (no first sight)
    std::fs::rename(f.p("b.md"), f.p("rules/x.md")).unwrap_or_else(|_| {
        std::fs::create_dir_all(f.p("rules")).unwrap();
        std::fs::rename(f.p("b.md"), f.p("rules/x.md")).unwrap();
    });
    crate::history::carry_outside_move(&f.p("b.md"), &f.p("rules/x.md"), &f.home).unwrap();
    assert!(f.home.store.approval(&f.p("rules/x.md")).is_none());
    assert!(!f.home.store.ensure_first_sight(&f.p("rules/x.md")));
}

#[test]
fn approvals_compare_content_as_git_stores_it_with_autocrlf() {
    let f = fx(true);
    f.git(&["config", "core.autocrlf", "true"]);
    f.write("CLAUDE.md", "rules\nline two\n");
    f.commit_all();
    // a fresh checkout with autocrlf writes CRLF to the working tree; HEAD keeps LF
    std::fs::remove_file(f.p("CLAUDE.md")).unwrap();
    f.git(&["checkout", "--", "CLAUDE.md"]);
    assert_eq!(std::fs::read(f.p("CLAUDE.md")).unwrap(), b"rules\r\nline two\r\n");
    let mode = crate::policy::resolve_mode(&f.p("CLAUDE.md")).mode;
    assert_eq!(f.home.store.status(&f.p("CLAUDE.md"), mode).state, "approved", "a fresh checkout is not 'not approved'");
    assert!(check::check(&f.root, false, &f.home.store).unwrap().violations.is_empty());
    // the user approves in AMark (working-tree form, CRLF); git stages LF: the commit check passes
    f.home.store.record_approval(&f.p("CLAUDE.md"), "rules\r\nline two\r\nmore\r\n", "test").unwrap();
    std::fs::write(f.p("CLAUDE.md"), "rules\r\nline two\r\nmore\r\n").unwrap();
    f.git(&["add", "CLAUDE.md"]);
    assert_eq!(crate::guard::gitq::staged_blob(&f.root, "CLAUDE.md").unwrap(), b"rules\nline two\nmore\n");
    assert!(check::check(&f.root, true, &f.home.store).unwrap().violations.is_empty());
    // a real change is still caught
    std::fs::write(f.p("CLAUDE.md"), "rules\r\nsomething else\r\n").unwrap();
    f.git(&["add", "CLAUDE.md"]);
    assert_eq!(check::check(&f.root, true, &f.home.store).unwrap().violations.len(), 1);
    assert_eq!(f.home.store.status(&f.p("CLAUDE.md"), mode).state, "unapproved");
}

#[test]
fn an_outside_move_of_a_file_protected_by_its_front_matter_keeps_the_old_record() {
    let f = fx(false);
    let text = "---\namark:\n  agent: propose\n---\n# Protected by front matter\n";
    f.write("fm.md", text);
    assert_eq!(crate::policy::resolve_mode(&f.p("fm.md")).mode, crate::policy::Mode::Propose);
    assert!(f.home.store.ensure_first_sight(&f.p("fm.md")), "opened in AMark once");
    // moved by something else (an agent's `mv`): after the move the old path has no file, so no
    // front matter; its mode must come from the content that was there
    std::fs::rename(f.p("fm.md"), f.p("other.md")).unwrap();
    let r = crate::history::carry_outside_move(&f.p("fm.md"), &f.p("other.md"), &f.home).unwrap();
    assert!(!r.carried.approval);
    assert!(f.home.store.approval(&f.p("fm.md")).is_some(), "an unconfirmed removal of a protected file keeps its record");
    assert!(f.home.store.approval(&f.p("other.md")).is_none());
    // a file planted at the old path is not approved by "first sight"
    f.write("fm.md", "---\namark:\n  agent: propose\n---\nplanted\n");
    assert!(!f.home.store.ensure_first_sight(&f.p("fm.md")));
    assert_eq!(f.home.store.status(&f.p("fm.md"), crate::policy::Mode::Propose).state, "unapproved");
}

#[test]
fn a_move_onto_a_hard_link_of_the_same_file_is_refused_and_changes_nothing() {
    let f = fx(false);
    f.write("a.md", "text\n");
    std::fs::hard_link(f.p("a.md"), f.p("b.md")).unwrap();
    let db = f.db();
    let (doc, _) = give_history(&db, &s(&f.p("a.md")), &s(&f.root));
    f.home.store.record_approval(&f.p("a.md"), "text\n", "test").unwrap();
    for force in [false, true] {
        let e = f.plan(Op::Move, "a.md", "b.md", force).unwrap_err();
        assert!(e.contains("hard link"), "{e}");
    }
    assert!(f.p("a.md").exists() && f.p("b.md").exists());
    assert_eq!(dbs::document_id_for_path(&db, &s(&f.p("a.md"))).unwrap(), doc, "the history stays");
    assert!(f.home.store.approval(&f.p("a.md")).is_some());
    // two names that differ only in case but are both listed (hard links on a case-sensitive
    // volume look like this) are two entries, not a case-only rename
    assert!(!crate::history::same_entry(&f.p("a.md"), &f.p("b.md")));
    assert!(crate::history::same_entry(&f.p("a.md"), &f.p("a.md")));
}

/// A folder on a case-sensitive volume, when the test machine has one
/// (`hdiutil create -fs "Case-sensitive APFS"`, then `AMARK_TEST_CASE_SENSITIVE_DIR=/Volumes/...`).
pub fn case_sensitive_dir() -> Option<tempfile::TempDir> {
    let base = std::env::var_os("AMARK_TEST_CASE_SENSITIVE_DIR")?;
    let d = tempfile::tempdir_in(base).ok()?;
    std::fs::write(d.path().join("probe"), "").ok()?;
    if d.path().join("PROBE").exists() {
        eprintln!("AMARK_TEST_CASE_SENSITIVE_DIR is not case-sensitive; skipped");
        return None;
    }
    Some(d)
}

#[test]
fn on_a_case_sensitive_volume_two_spellings_are_two_files() {
    let Some(d) = case_sensitive_dir() else {
        eprintln!("no case-sensitive volume (AMARK_TEST_CASE_SENSITIVE_DIR); skipped");
        return;
    };
    let root = canonical_path(d.path());
    let home = Home { store: Store::at(&root.join("data")), db: root.join("data/amark.db") };
    std::fs::write(root.join("Notes.md"), "upper\n").unwrap();
    std::fs::write(root.join("notes.md"), "lower\n").unwrap();
    assert!(!crate::history::same_entry(&root.join("Notes.md"), &root.join("notes.md")));
    let e = plan(Op::Move, &root.join("Notes.md"), &root.join("notes.md"), false, &home).unwrap_err();
    assert!(e.contains("already exists"), "{e}");
    // a hard link under the other spelling: same inode, still two entries
    std::fs::remove_file(root.join("notes.md")).unwrap();
    std::fs::hard_link(root.join("Notes.md"), root.join("notes.md")).unwrap();
    let e = plan(Op::Move, &root.join("Notes.md"), &root.join("notes.md"), true, &home).unwrap_err();
    assert!(e.contains("hard link"), "{e}");
    assert_eq!(std::fs::read_to_string(root.join("notes.md")).unwrap(), "upper\n");
    assert!(root.join("Notes.md").exists());
}
