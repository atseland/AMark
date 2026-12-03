//! Scale measurements (M6 hardening). Ignored by default; run with
//! `cargo test --lib perf_tests -- --ignored --nocapture`. Prints timings, asserts generous budgets.

use crate::db;
use std::path::Path;
use std::process::Command;
use std::time::Instant;

fn git(dir: &Path, args: &[&str]) {
    let o = Command::new("git")
        .args(["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "-c", "gc.auto=0", "-c", "maintenance.auto=false"])
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
}

fn t<T>(label: &str, f: impl FnOnce() -> T) -> (T, f64) {
    let s = Instant::now();
    let r = f();
    let ms = s.elapsed().as_secs_f64() * 1000.0;
    println!("{label}: {ms:.0} ms");
    (r, ms)
}

#[test]
#[ignore]
fn large_folder() {
    let d = tempfile::tempdir().unwrap();
    let root = d.path();
    let (_, _) = t("create 30,000 files in 600 folders", || {
        for dir in 0..600 {
            let p = root.join(format!("dir{dir:03}"));
            std::fs::create_dir_all(&p).unwrap();
            for f in 0..50 {
                std::fs::write(p.join(format!("note{f:02}.md")), format!("# Note {dir}/{f}\n\nSome text with the word needle{} in it.\n", dir * 50 + f)).unwrap();
            }
        }
    });
    let (tree, ms) = t("scan_tree (default cap)", || crate::fs::scan_tree(root, false, crate::fs::DEFAULT_MAX_NODES).unwrap());
    println!("  nodes {}, truncated {}", tree.node_count, tree.truncated);
    assert!(ms < 10_000.0);
    let cancel = std::sync::atomic::AtomicBool::new(false);
    let re = regex::Regex::new("needle1234\\b").unwrap();
    let (sum, ms) = t("text search, 30,000 files", || crate::search::run_text_search(root, &re, None, 2000, &cancel, |_| {}).unwrap());
    println!("  {}", serde_json::to_value(&sum).unwrap());
    assert!(ms < 20_000.0);
    let (hits, _) = t("file name search (cold index)", || crate::search::search_names_in(root, "note 42", 50, true).unwrap());
    assert!(!hits.is_empty());
    t("file name search (warm)", || crate::search::search_names_in(root, "dir599 note49", 50, false).unwrap());
}

#[tokio::test]
#[ignore]
async fn large_repository() {
    let d = tempfile::tempdir().unwrap();
    let root = crate::fsutil::canonical_path(d.path());
    git(&root, &["init", "-q"]);
    t("create 20,000 files", || {
        for dir in 0..200 {
            let p = root.join(format!("d{dir:03}"));
            std::fs::create_dir_all(&p).unwrap();
            for f in 0..100 {
                std::fs::write(p.join(format!("f{f:02}.md")), format!("file {dir} {f}\n")).unwrap();
            }
        }
    });
    // A 1.5 MB document with 120 commits that each change a few lines.
    let big: Vec<String> = (0..15_000).map(|i| format!("Line {i} of the big document with some words in it.")).collect();
    std::fs::write(root.join("big.md"), big.join("\n") + "\n").unwrap();
    t("initial commit", || {
        git(&root, &["add", "-A"]);
        git(&root, &["commit", "-q", "-m", "init"]);
    });
    let db = db::open_in_memory().unwrap();
    crate::git::set_trusted(&db.conn(), &root.to_string_lossy(), true).unwrap();
    let big_path = root.join("big.md").to_string_lossy().into_owned();
    // The reviewed pointer at the first commit.
    let _ = crate::audit::state_for_tests(&db, &big_path).await.unwrap();
    let mut lines = big.clone();
    t("120 commits to big.md", || {
        for c in 0..120 {
            for k in 0..3 {
                let i = (c * 97 + k * 4999) % lines.len();
                lines[i] = format!("Line {i} changed in commit {c}.");
            }
            std::fs::write(root.join("big.md"), lines.join("\n") + "\n").unwrap();
            git(&root, &["commit", "-q", "-am", &format!("c{c}")]);
        }
    });
    for dir in 0..10 {
        for f in 0..50 {
            std::fs::write(root.join(format!("d{dir:03}/f{f:02}.md")), "changed\n").unwrap();
        }
    }
    let rp = root.to_string_lossy().into_owned();
    let s = Instant::now();
    let st = crate::git::status(&rp, None).await.unwrap().unwrap();
    println!("git status, 20,000 files, 500 modified: {} ms ({} entries, truncated {})", s.elapsed().as_millis(), st.entries.len(), st.truncated);
    let s = Instant::now();
    let a = crate::audit::state_for_tests(&db, &big_path).await.unwrap();
    println!("audit state, 1.5 MB file, 120 commits since reviewed: {} ms ({} steps)", s.elapsed().as_millis(), a.commits.len());
    let s = Instant::now();
    let b = crate::git::actions::blame(&db, &big_path).await.unwrap();
    println!("blame, 1.5 MB / 15,000 lines, 121 commits: {} ms ({} lines, {} commits, unavailable {:?})", s.elapsed().as_millis(), b.lines.len(), b.commits.len(), b.unavailable);
}

#[test]
#[ignore]
fn many_proposals_and_versions() {
    use crate::guard::store::{Dest, Store, Submission};
    let d = tempfile::tempdir().unwrap();
    let store = Store::at(&d.path().join("data"));
    let file = d.path().join("doc.md");
    let base = "word ".repeat(4000); // 20 KB
    std::fs::write(&file, &base).unwrap();
    t("submit 600 proposals of 20 KB", || {
        for i in 0..600 {
            let sub = Submission::from_args(serde_json::json!({"path": file.to_string_lossy(), "content": format!("{base}{i}"), "reason": "r", "current_text": base}).as_object().unwrap(), "t").unwrap();
            let out = store.submit(&sub, Dest::Proposals).unwrap();
            if i % 2 == 0 {
                store.set_status(&out.proposal().id, "rejected", Some("no")).unwrap();
            }
        }
    });
    let (open, ms) = t("open_proposals (300 open, 300 decided)", || store.open_proposals());
    assert_eq!(open.len(), 300);
    assert!(ms < 5_000.0);
    t("decisions for one file", || store.decisions(Some(&file)));

    let db = db::open_in_memory().unwrap();
    let path = file.to_string_lossy().into_owned();
    t("5,000 versions of 20 KB", || {
        for i in 0..5000 {
            crate::versions::create(&db, &path, &format!("{base}{i}"), "auto", None).unwrap();
        }
    });
    let (v, _) = t("versions list", || crate::versions::list(&db, &path).unwrap());
    println!("  {} versions kept", v.len());
}
