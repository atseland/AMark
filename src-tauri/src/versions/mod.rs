//! Saved versions (`snapshots` table; created by the `db` migrations). Full text per version.

use crate::db::{now, store, Db};
use crate::error::{AppError, AppResult};
use rusqlite::{params, OptionalExtension};
use serde::Serialize;
use tauri::State;

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct SnapshotMeta {
    pub id: i64,
    pub cause: String,
    pub name: Option<String>,
    pub inserted_at: String,
    pub size: i64,
}

#[derive(Serialize, Debug, Clone)]
pub struct Snapshot {
    #[serde(flatten)]
    pub meta: SnapshotMeta,
    pub content: String,
}

/// Cause of the version that keeps foreign text a conflict resolution is about to overwrite.
pub const CONFLICT_CAUSE: &str = "outside-write (conflict)";

/// Automatic versions: keep the newest 50 per document, at most 64 MiB of them, and thin the ones
/// older than 30 days to one per day. Manual, named and conflict versions are never pruned.
const AUTO_KEEP_LAST: i64 = 50;
const AUTO_MAX_BYTES: i64 = 64 * 1024 * 1024;
const AUTO_THIN_AFTER_DAYS: i64 = 30;

/// Versions the user (or a conflict) made: never pruned and never skipped as duplicates.
fn is_protected(cause: &str, name: Option<&str>) -> bool {
    cause == "manual" || cause.starts_with(CONFLICT_CAUSE) || name.is_some()
}

/// Applies the retention policy to the automatic versions of one document.
pub fn prune_automatic(conn: &rusqlite::Connection, doc: &str) -> AppResult<()> {
    prune_automatic_with(conn, doc, AUTO_KEEP_LAST, AUTO_MAX_BYTES, AUTO_THIN_AFTER_DAYS)
}

fn prune_automatic_with(conn: &rusqlite::Connection, doc: &str, keep_last: i64, max_bytes: i64, thin_days: i64) -> AppResult<()> {
    // newest first: (id, day, bytes)
    let mut stmt = conn.prepare(
        "SELECT id, substr(inserted_at, 1, 10), length(CAST(content AS BLOB)), inserted_at FROM snapshots
         WHERE document_id = ?1 AND name IS NULL AND cause != 'manual' AND substr(cause, 1, length(?2)) != ?2 ORDER BY id DESC",
    )?;
    let rows = stmt
        .query_map(params![doc, CONFLICT_CAUSE], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?, r.get::<_, String>(3)?)))?
        .collect::<Result<Vec<_>, _>>()?;
    let cutoff = (chrono::Utc::now() - chrono::Duration::days(thin_days)).format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string();
    let mut drop: Vec<i64> = Vec::new();
    let mut kept = 0i64;
    let mut bytes = 0i64;
    let mut last_old_day: Option<String> = None;
    for (i, (id, day, size, at)) in rows.iter().enumerate() {
        let newest = i == 0; // the newest automatic version always stays
        let old = at.as_str() < cutoff.as_str();
        let mut keep = true;
        if !newest {
            if old {
                // one per day: the newest of each day (rows are newest first) survives
                if last_old_day.as_deref() == Some(day.as_str()) {
                    keep = false;
                }
            }
            if keep && (kept >= keep_last || bytes + size > max_bytes) {
                keep = false;
            }
        }
        if old && keep {
            last_old_day = Some(day.clone());
        }
        if keep {
            kept += 1;
            bytes += size;
        } else {
            drop.push(*id);
        }
    }
    for id in drop {
        conn.execute("DELETE FROM snapshots WHERE id = ?1", params![id])?;
    }
    Ok(())
}

/// Creates a version. Automatic causes (anything but a manual, named or conflict version) are
/// skipped when the newest version already has the same text. Returns `None` when skipped.
pub fn create(db: &Db, path: &str, content: &str, cause: &str, name: Option<&str>) -> AppResult<Option<SnapshotMeta>> {
    let doc = store::document_id_for_path(db, path)?;
    let conn = db.conn();
    let name = name.map(str::trim).filter(|n| !n.is_empty());
    if !is_protected(cause, name) {
        let latest: Option<String> = conn
            .query_row("SELECT content FROM snapshots WHERE document_id = ?1 ORDER BY id DESC LIMIT 1", params![doc], |r| r.get(0))
            .optional()?;
        if latest.as_deref() == Some(content) {
            return Ok(None);
        }
    }
    let t = now();
    conn.execute(
        "INSERT INTO snapshots (document_id, content, cause, name, inserted_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![doc, content, cause, name, t],
    )?;
    let new_id = conn.last_insert_rowid();
    if !is_protected(cause, name) {
        prune_automatic(&conn, &doc)?;
    }
    Ok(Some(SnapshotMeta {
        id: new_id,
        cause: cause.to_string(),
        name: name.map(str::to_string),
        inserted_at: t,
        size: content.len() as i64,
    }))
}

pub fn list(db: &Db, path: &str) -> AppResult<Vec<SnapshotMeta>> {
    let doc = store::document_id_for_path(db, path)?;
    let conn = db.conn();
    let mut stmt = conn.prepare(
        "SELECT id, cause, name, inserted_at, length(CAST(content AS BLOB)) FROM snapshots WHERE document_id = ?1 ORDER BY id DESC",
    )?;
    let rows = stmt
        .query_map(params![doc], |r| Ok(SnapshotMeta { id: r.get(0)?, cause: r.get(1)?, name: r.get(2)?, inserted_at: r.get(3)?, size: r.get(4)? }))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn get(db: &Db, id: i64) -> AppResult<Snapshot> {
    let conn = db.conn();
    conn.query_row(
        "SELECT id, cause, name, inserted_at, length(CAST(content AS BLOB)), content FROM snapshots WHERE id = ?1",
        params![id],
        |r| {
            Ok(Snapshot {
                meta: SnapshotMeta { id: r.get(0)?, cause: r.get(1)?, name: r.get(2)?, inserted_at: r.get(3)?, size: r.get(4)? },
                content: r.get(5)?,
            })
        },
    )
    .optional()?
    .ok_or_else(|| AppError::NotFound(format!("version {id}")))
}

/// Naming a version makes it permanent; un-naming leaves it as it is (it may be pruned later if automatic).
pub fn rename(db: &Db, id: i64, name: Option<&str>) -> AppResult<()> {
    let name = name.map(str::trim).filter(|n| !n.is_empty());
    let n = db.conn().execute("UPDATE snapshots SET name = ?2 WHERE id = ?1", params![id, name])?;
    if n == 0 {
        return Err(AppError::NotFound(format!("version {id}")));
    }
    Ok(())
}

pub fn delete(db: &Db, id: i64) -> AppResult<()> {
    db.conn().execute("DELETE FROM snapshots WHERE id = ?1", params![id])?;
    Ok(())
}

#[tauri::command]
pub fn snapshot_create(db: State<'_, Db>, path: String, content: String, cause: String, name: Option<String>) -> AppResult<Option<SnapshotMeta>> {
    create(&db, &path, &content, &cause, name.as_deref())
}

#[tauri::command]
pub fn snapshot_list(db: State<'_, Db>, path: String) -> AppResult<Vec<SnapshotMeta>> {
    list(&db, &path)
}

#[tauri::command]
pub fn snapshot_get(db: State<'_, Db>, id: i64) -> AppResult<Snapshot> {
    get(&db, id)
}

#[tauri::command]
pub fn snapshot_rename(db: State<'_, Db>, id: i64, name: Option<String>) -> AppResult<()> {
    rename(&db, id, name.as_deref())
}

#[tauri::command]
pub fn snapshot_delete(db: State<'_, Db>, id: i64) -> AppResult<()> {
    delete(&db, id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::open_in_memory;

    #[test]
    fn create_list_rename_get() {
        let db = open_in_memory().unwrap();
        let a = create(&db, "/x/a.md", "one", "manual", Some("  First  ")).unwrap().unwrap();
        assert_eq!(a.name.as_deref(), Some("First"));
        let b = create(&db, "/x/a.md", "two", "manual", None).unwrap().unwrap();
        let l = list(&db, "/x/a.md").unwrap();
        assert_eq!(l.iter().map(|m| m.id).collect::<Vec<_>>(), vec![b.id, a.id], "newest first");
        rename(&db, b.id, Some("Draft 2")).unwrap();
        assert_eq!(get(&db, b.id).unwrap().meta.name.as_deref(), Some("Draft 2"));
        assert_eq!(get(&db, a.id).unwrap().content, "one");
        rename(&db, b.id, Some("  ")).unwrap();
        assert_eq!(get(&db, b.id).unwrap().meta.name, None);
        assert!(get(&db, 999).is_err());
        assert!(rename(&db, 999, Some("x")).is_err());
        delete(&db, a.id).unwrap();
        assert_eq!(list(&db, "/x/a.md").unwrap().len(), 1);
    }

    #[test]
    fn automatic_snapshots_skip_duplicates_but_manual_ones_do_not() {
        let db = open_in_memory().unwrap();
        assert!(create(&db, "/x/a.md", "same", "open", None).unwrap().is_some());
        assert!(create(&db, "/x/a.md", "same", "open", None).unwrap().is_none());
        assert!(create(&db, "/x/a.md", "same", "manual", None).unwrap().is_some());
        assert!(create(&db, "/x/a.md", "other", "restore", None).unwrap().is_some());
        assert_eq!(list(&db, "/x/b.md").unwrap().len(), 0, "versions are per document");
    }

    fn seed(conn: &rusqlite::Connection, doc: &str, cause: &str, name: Option<&str>, at: &str, content: &str) -> i64 {
        conn.execute(
            "INSERT INTO snapshots (document_id, content, cause, name, inserted_at) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![doc, content, cause, name, at],
        )
        .unwrap();
        conn.last_insert_rowid()
    }

    #[test]
    fn automatic_versions_are_bounded_but_manual_named_and_conflict_ones_survive() {
        let db = open_in_memory().unwrap();
        let doc = store::document_id_for_path(&db, "/x/a.md").unwrap();
        let m = create(&db, "/x/a.md", "manual text", "manual", None).unwrap().unwrap();
        let c = create(&db, "/x/a.md", "foreign", CONFLICT_CAUSE, None).unwrap().unwrap();
        let named = create(&db, "/x/a.md", "named", "outside write", Some("keep me")).unwrap().unwrap();
        for i in 0..120 {
            create(&db, "/x/a.md", &format!("auto {i}"), "outside write", None).unwrap();
        }
        let l = list(&db, "/x/a.md").unwrap();
        let auto = l.iter().filter(|v| v.name.is_none() && v.cause == "outside write").count();
        assert_eq!(auto, 50);
        for id in [m.id, c.id, named.id] {
            assert!(l.iter().any(|v| v.id == id), "protected version {id} was pruned");
        }
        // the newest is always present
        assert_eq!(get(&db, l[0].id).unwrap().content, "auto 119");
        let _ = doc;
    }

    #[test]
    fn a_conflict_version_is_kept_even_when_the_newest_text_is_identical() {
        let db = open_in_memory().unwrap();
        create(&db, "/x/a.md", "same", "outside write", None).unwrap();
        assert!(create(&db, "/x/a.md", "same", CONFLICT_CAUSE, None).unwrap().is_some());
    }

    #[test]
    fn byte_budget_and_thinning_of_old_automatic_versions() {
        let db = open_in_memory().unwrap();
        let doc = store::document_id_for_path(&db, "/x/a.md").unwrap();
        let conn = db.conn();
        // 3 versions on one old day, 2 on another: one per day survives
        for (i, at) in ["2020-01-01T08:00:00.000Z", "2020-01-01T09:00:00.000Z", "2020-01-01T10:00:00.000Z", "2020-01-02T08:00:00.000Z", "2020-01-02T09:00:00.000Z"].iter().enumerate() {
            seed(&conn, &doc, "outside write", None, at, &format!("old {i}"));
        }
        let manual = seed(&conn, &doc, "manual", None, "2020-01-01T07:00:00.000Z", "m");
        prune_automatic(&conn, &doc).unwrap();
        let left: Vec<String> = conn
            .prepare("SELECT content FROM snapshots WHERE document_id = ?1 ORDER BY id")
            .unwrap()
            .query_map(params![doc], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(left, vec!["old 2", "old 4", "m"]);
        let _ = manual;
        // byte budget: newest always stays even when it alone exceeds the budget
        prune_automatic_with(&conn, &doc, 50, 1, 30).unwrap();
        let n: i64 = conn.query_row("SELECT count(*) FROM snapshots WHERE document_id = ?1 AND cause = 'outside write'", params![doc], |r| r.get(0)).unwrap();
        assert_eq!(n, 1);
    }
}
