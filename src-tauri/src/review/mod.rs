//! Review storage (M3a): per-document baseline + provenance, outside-write bookkeeping
//! (`overwritten_texts`, `review_conflicts`) and the reviewer name. The review logic itself (diff,
//! accept/reject, merge) is pure TypeScript in `src/features/review`.
//!
//! Tables are created here with `IF NOT EXISTS` (called from `db::init`) instead of the numbered
//! migration list, so milestones that add migrations in parallel cannot collide with them.

use crate::db::{now, store, Db};
use crate::error::AppResult;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::State;

/// Overwritten texts are kept 30 days, at most 32 MiB in total.
const OVERWRITTEN_MAX_AGE_DAYS: i64 = 30;
const OVERWRITTEN_MAX_BYTES: i64 = 32 * 1024 * 1024;

// ---- baselines ----

#[derive(Serialize, Debug, PartialEq)]
pub struct BaselineRow {
    pub document_id: String,
    pub content: String,
    pub origin_kind: String,
    pub origin_ref: Option<String>,
    pub origin_label: Option<String>,
    pub lanes: Option<String>,
    pub disk_text: Option<String>,
}

#[derive(Deserialize, Default, Debug)]
pub struct BaselinePatch {
    pub content: Option<String>,
    pub origin_kind: Option<String>,
    pub origin_ref: Option<String>,
    pub origin_label: Option<String>,
    pub lanes: Option<String>,
    pub disk_text: Option<String>,
}

pub fn baseline_get(db: &Db, path: &str) -> AppResult<Option<BaselineRow>> {
    let id = store::document_id_for_path(db, path)?;
    let conn = db.conn();
    Ok(conn
        .query_row(
            "SELECT document_id, content, origin_kind, origin_ref, origin_label, lanes, disk_text
             FROM working_baselines WHERE document_id = ?1",
            params![id],
            |r| {
                Ok(BaselineRow {
                    document_id: r.get(0)?,
                    content: r.get(1)?,
                    origin_kind: r.get(2)?,
                    origin_ref: r.get(3)?,
                    origin_label: r.get(4)?,
                    lanes: r.get(5)?,
                    disk_text: r.get(6)?,
                })
            },
        )
        .optional()?)
}

/// Upsert: fields that are `None` keep their stored value; `content` is required for the first write.
pub fn baseline_set(db: &Db, path: &str, p: &BaselinePatch) -> AppResult<String> {
    let id = store::document_id_for_path(db, path)?;
    let conn = db.conn();
    let t = now();
    let exists: bool = conn.query_row("SELECT count(*) FROM working_baselines WHERE document_id = ?1", params![id], |r| r.get::<_, i64>(0))? > 0;
    if !exists {
        let content = p.content.clone().unwrap_or_default();
        conn.execute(
            "INSERT INTO working_baselines (document_id, content, origin_kind, origin_ref, origin_label, lanes, disk_text, inserted_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)",
            params![id, content, p.origin_kind.as_deref().unwrap_or("file"), p.origin_ref, p.origin_label, p.lanes, p.disk_text, t],
        )?;
    } else {
        conn.execute(
            "UPDATE working_baselines SET
               content = COALESCE(?2, content),
               origin_kind = COALESCE(?3, origin_kind),
               origin_ref = CASE WHEN ?3 IS NOT NULL THEN ?4 ELSE origin_ref END,
               origin_label = CASE WHEN ?3 IS NOT NULL THEN ?5 ELSE origin_label END,
               lanes = COALESCE(?6, lanes),
               disk_text = COALESCE(?7, disk_text),
               updated_at = ?8
             WHERE document_id = ?1",
            params![id, p.content, p.origin_kind, p.origin_ref, p.origin_label, p.lanes, p.disk_text, t],
        )?;
    }
    Ok(id)
}

// ---- overwritten texts ----

#[derive(Serialize, Debug)]
pub struct OverwrittenMeta {
    pub id: i64,
    pub inserted_at: String,
    pub size: i64,
}

pub fn overwritten_add(db: &Db, path: &str, body: &str) -> AppResult<()> {
    let id = store::document_id_for_path(db, path)?;
    let conn = db.conn();
    conn.execute("INSERT INTO overwritten_texts (document_id, body, inserted_at) VALUES (?1, ?2, ?3)", params![id, body, now()])?;
    prune_overwritten(&conn, OVERWRITTEN_MAX_AGE_DAYS, OVERWRITTEN_MAX_BYTES)
}

pub fn prune_overwritten(conn: &Connection, max_age_days: i64, max_bytes: i64) -> AppResult<()> {
    let cutoff = (chrono::Utc::now() - chrono::Duration::days(max_age_days)).format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string();
    // The newest row of every document is never pruned: it may be the only copy of foreign text.
    conn.execute(
        "DELETE FROM overwritten_texts WHERE inserted_at < ?1 AND id NOT IN (SELECT MAX(id) FROM overwritten_texts GROUP BY document_id)",
        params![cutoff],
    )?;
    let mut total: i64 = conn.query_row("SELECT COALESCE(SUM(length(CAST(body AS BLOB))), 0) FROM overwritten_texts", [], |r| r.get(0))?;
    if total > max_bytes {
        let mut stmt = conn.prepare(
            "SELECT id, length(CAST(body AS BLOB)) FROM overwritten_texts
             WHERE id NOT IN (SELECT MAX(id) FROM overwritten_texts GROUP BY document_id) ORDER BY inserted_at ASC, id ASC",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?.collect::<Result<Vec<_>, _>>()?;
        for (id, size) in rows {
            if total <= max_bytes {
                break;
            }
            conn.execute("DELETE FROM overwritten_texts WHERE id = ?1", params![id])?;
            total -= size;
        }
    }
    Ok(())
}

pub fn overwritten_list(db: &Db, path: &str) -> AppResult<Vec<OverwrittenMeta>> {
    let id = store::document_id_for_path(db, path)?;
    let conn = db.conn();
    let mut stmt = conn.prepare(
        "SELECT id, inserted_at, length(CAST(body AS BLOB)) FROM overwritten_texts WHERE document_id = ?1 ORDER BY inserted_at DESC, id DESC LIMIT 50",
    )?;
    let rows = stmt
        .query_map(params![id], |r| Ok(OverwrittenMeta { id: r.get(0)?, inserted_at: r.get(1)?, size: r.get(2)? }))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn overwritten_get(db: &Db, id: i64) -> AppResult<Option<String>> {
    let conn = db.conn();
    Ok(conn.query_row("SELECT body FROM overwritten_texts WHERE id = ?1", params![id], |r| r.get(0)).optional()?)
}

// ---- conflicts ----

pub fn conflict_get(db: &Db, path: &str) -> AppResult<Option<String>> {
    let id = store::document_id_for_path(db, path)?;
    let conn = db.conn();
    Ok(conn.query_row("SELECT conflicts FROM review_conflicts WHERE document_id = ?1", params![id], |r| r.get(0)).optional()?)
}

pub fn conflict_set(db: &Db, path: &str, json: Option<&str>) -> AppResult<()> {
    let id = store::document_id_for_path(db, path)?;
    let conn = db.conn();
    match json {
        Some(j) => {
            let t = now();
            conn.execute(
                "INSERT INTO review_conflicts (document_id, conflicts, inserted_at, updated_at) VALUES (?1, ?2, ?3, ?3)
                 ON CONFLICT(document_id) DO UPDATE SET conflicts = excluded.conflicts, updated_at = excluded.updated_at",
                params![id, j, t],
            )?;
        }
        None => {
            conn.execute("DELETE FROM review_conflicts WHERE document_id = ?1", params![id])?;
        }
    }
    Ok(())
}

// ---- reviewer name ----

/// The OS account's full name (macOS `id -F`), falling back to the login name.
pub fn os_user_name() -> String {
    let try_cmd = |cmd: &str, args: &[&str]| -> Option<String> {
        let out = std::process::Command::new(cmd).args(args).output().ok()?;
        if !out.status.success() {
            return None;
        }
        let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
        (!s.is_empty()).then_some(s)
    };
    try_cmd("id", &["-F"])
        .or_else(|| std::env::var("USER").ok().filter(|s| !s.is_empty()))
        .or_else(|| try_cmd("whoami", &[]))
        .unwrap_or_else(|| "Reviewer".to_string())
}

// ---- commands ----

// ---- agent edit reasons (M6; were in the webview's localStorage) ----

const REASONS_PER_DOC: i64 = 500;
const REASON_MAX_AGE_DAYS: i64 = 180;

#[derive(Serialize, Debug, PartialEq)]
pub struct ReasonRow {
    pub id: String,
    pub reason: String,
}

/// Stores the reason of agent edit `edit_id` (its `a:<id>` provenance lane) for the document at
/// `path`. Old and surplus reasons of the document are pruned.
pub fn reason_set(db: &Db, path: &str, edit_id: &str, reason: &str) -> AppResult<()> {
    if edit_id.is_empty() || edit_id.len() > 64 || !edit_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err(crate::error::AppError::Other("invalid edit id".into()));
    }
    let reason: String = reason.trim().chars().take(500).collect();
    if reason.is_empty() {
        return Ok(());
    }
    let doc = store::document_id_for_path(db, path)?;
    let c = db.conn();
    c.execute(
        "INSERT INTO agent_reasons (document_id, anchor, reason, inserted_at) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(document_id, anchor) DO UPDATE SET reason = excluded.reason, inserted_at = excluded.inserted_at",
        params![doc, edit_id, reason, now()],
    )?;
    let cutoff = (chrono::Utc::now() - chrono::Duration::days(REASON_MAX_AGE_DAYS)).format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string();
    c.execute(
        "DELETE FROM agent_reasons WHERE document_id = ?1 AND (inserted_at < ?2 OR id NOT IN (SELECT id FROM agent_reasons WHERE document_id = ?1 ORDER BY id DESC LIMIT ?3))",
        params![doc, cutoff, REASONS_PER_DOC],
    )?;
    Ok(())
}

pub fn reasons_get(db: &Db, path: &str) -> AppResult<Vec<ReasonRow>> {
    let c = db.conn();
    let mut st = c.prepare("SELECT r.anchor, r.reason FROM agent_reasons r JOIN documents d ON d.id = r.document_id WHERE d.current_path = ?1 ORDER BY r.id")?;
    let rows = st.query_map(params![path], |r| Ok(ReasonRow { id: r.get(0)?, reason: r.get(1)? }))?.collect::<Result<_, _>>()?;
    Ok(rows)
}

#[tauri::command]
pub fn agent_reason_set(db: State<'_, Db>, path: String, edit_id: String, reason: String) -> AppResult<()> {
    reason_set(&db, &path, &edit_id, &reason)
}

#[tauri::command]
pub fn agent_reasons_get(db: State<'_, Db>, path: String) -> AppResult<Vec<ReasonRow>> {
    reasons_get(&db, &path)
}

#[tauri::command]
pub fn os_user_name_cmd() -> String {
    os_user_name()
}

#[tauri::command]
pub fn review_get(db: State<'_, Db>, path: String) -> AppResult<Option<BaselineRow>> {
    baseline_get(&db, &path)
}

#[tauri::command]
pub fn review_set(db: State<'_, Db>, path: String, patch: BaselinePatch) -> AppResult<String> {
    baseline_set(&db, &path, &patch)
}

#[tauri::command]
pub fn overwritten_add_cmd(db: State<'_, Db>, path: String, body: String) -> AppResult<()> {
    overwritten_add(&db, &path, &body)
}

#[tauri::command]
pub fn overwritten_list_cmd(db: State<'_, Db>, path: String) -> AppResult<Vec<OverwrittenMeta>> {
    overwritten_list(&db, &path)
}

#[tauri::command]
pub fn overwritten_get_cmd(db: State<'_, Db>, id: i64) -> AppResult<Option<String>> {
    overwritten_get(&db, id)
}

#[tauri::command]
pub fn conflict_get_cmd(db: State<'_, Db>, path: String) -> AppResult<Option<String>> {
    conflict_get(&db, &path)
}

#[tauri::command]
pub fn conflict_set_cmd(db: State<'_, Db>, path: String, json: Option<String>) -> AppResult<()> {
    conflict_set(&db, &path, json.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::open_in_memory;

    #[test]
    fn baseline_upsert_keeps_unset_fields() {
        let db = open_in_memory().unwrap();
        assert!(baseline_get(&db, "/x/a.md").unwrap().is_none());
        baseline_set(&db, "/x/a.md", &BaselinePatch { content: Some("one".into()), disk_text: Some("one".into()), ..Default::default() }).unwrap();
        let b = baseline_get(&db, "/x/a.md").unwrap().unwrap();
        assert_eq!((b.content.as_str(), b.origin_kind.as_str()), ("one", "file"));
        baseline_set(&db, "/x/a.md", &BaselinePatch { lanes: Some("L".into()), ..Default::default() }).unwrap();
        baseline_set(&db, "/x/a.md", &BaselinePatch { content: Some("two".into()), origin_kind: Some("version".into()), origin_ref: Some("3".into()), ..Default::default() }).unwrap();
        let b = baseline_get(&db, "/x/a.md").unwrap().unwrap();
        assert_eq!(b.content, "two");
        assert_eq!(b.origin_kind, "version");
        assert_eq!(b.origin_ref.as_deref(), Some("3"));
        assert_eq!(b.lanes.as_deref(), Some("L"));
        assert_eq!(b.disk_text.as_deref(), Some("one"));
    }

    #[test]
    fn overwritten_texts_are_pruned_by_age_and_size() {
        let db = open_in_memory().unwrap();
        let doc = store::document_id_for_path(&db, "/x/a.md").unwrap();
        db.conn().execute("INSERT INTO overwritten_texts (document_id, body, inserted_at) VALUES (?1, 'old', '2020-01-01T00:00:00.000Z')", params![doc]).unwrap();
        overwritten_add(&db, "/x/a.md", "recent").unwrap();
        {
            let conn = db.conn();
            prune_overwritten(&conn, 30, 1_000_000).unwrap();
            let n: i64 = conn.query_row("SELECT count(*) FROM overwritten_texts", [], |r| r.get(0)).unwrap();
            assert_eq!(n, 1, "the 2020 entry is older than 30 days");
        }
        for i in 0..5 {
            overwritten_add(&db, "/x/a.md", &format!("{i}{}", "x".repeat(99))).unwrap();
        }
        let conn = db.conn();
        prune_overwritten(&conn, 30, 250).unwrap();
        let total: i64 = conn.query_row("SELECT SUM(length(body)) FROM overwritten_texts", [], |r| r.get(0)).unwrap();
        assert!(total <= 250, "{total}");
        let newest: String = conn.query_row("SELECT body FROM overwritten_texts ORDER BY id DESC LIMIT 1", [], |r| r.get(0)).unwrap();
        assert!(newest.starts_with('4'), "oldest are dropped first");
    }

    #[test]
    fn the_newest_overwritten_text_of_a_document_is_never_pruned() {
        let db = open_in_memory().unwrap();
        // a single text bigger than the whole budget, and an old one: both are the newest of their document
        overwritten_add(&db, "/x/a.md", &"y".repeat(5000)).unwrap();
        let conn = db.conn();
        prune_overwritten(&conn, 30, 100).unwrap();
        let n: i64 = conn.query_row("SELECT count(*) FROM overwritten_texts", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 1);
        conn.execute("UPDATE overwritten_texts SET inserted_at = '2020-01-01T00:00:00.000Z'", []).unwrap();
        prune_overwritten(&conn, 30, 100).unwrap();
        let n: i64 = conn.query_row("SELECT count(*) FROM overwritten_texts", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 1, "even when old: it is the only copy");
    }

    #[test]
    fn conflicts_round_trip() {
        let db = open_in_memory().unwrap();
        assert!(conflict_get(&db, "/x/a.md").unwrap().is_none());
        conflict_set(&db, "/x/a.md", Some("{\"theirs\":\"t\"}")).unwrap();
        conflict_set(&db, "/x/a.md", Some("{\"theirs\":\"u\"}")).unwrap();
        assert_eq!(conflict_get(&db, "/x/a.md").unwrap().as_deref(), Some("{\"theirs\":\"u\"}"));
        conflict_set(&db, "/x/a.md", None).unwrap();
        assert!(conflict_get(&db, "/x/a.md").unwrap().is_none());
    }

    #[test]
    fn user_name_is_never_empty() {
        assert!(!os_user_name().is_empty());
    }

    #[test]
    fn agent_reasons_are_keyed_by_edit_and_follow_a_move() {
        let db = crate::db::open_in_memory().unwrap();
        reason_set(&db, "/r/a.md", "e1", "Fix the date").unwrap();
        reason_set(&db, "/r/a.md", "e2", "Same text, other reason").unwrap();
        reason_set(&db, "/r/a.md", "e1", "Fix the date (again)").unwrap();
        reason_set(&db, "/r/a.md", "e3", "   ").unwrap();
        assert!(reason_set(&db, "/r/a.md", "bad id!", "x").is_err());
        let got = reasons_get(&db, "/r/a.md").unwrap();
        assert_eq!(got, vec![ReasonRow { id: "e1".into(), reason: "Fix the date (again)".into() }, ReasonRow { id: "e2".into(), reason: "Same text, other reason".into() }]);
        crate::db::store::document_move(&db, "/r/a.md", "/r/b.md").unwrap();
        assert!(reasons_get(&db, "/r/a.md").unwrap().is_empty());
        assert_eq!(reasons_get(&db, "/r/b.md").unwrap().len(), 2);
        for i in 0..(REASONS_PER_DOC + 5) {
            reason_set(&db, "/r/b.md", &format!("x{i}"), "r").unwrap();
        }
        assert_eq!(reasons_get(&db, "/r/b.md").unwrap().len() as i64, REASONS_PER_DOC);
    }

}
