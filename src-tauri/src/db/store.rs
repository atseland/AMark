//! Queries over the app database.

use super::{now, Db};
use crate::error::{AppError, AppResult};
use rusqlite::{params, OptionalExtension};
use serde::Serialize;
use serde_json::{Map, Value};

// ---- preferences ----

pub fn prefs_get(db: &Db) -> AppResult<Value> {
    let conn = db.conn();
    let raw: String = conn.query_row("SELECT preferences FROM app_settings WHERE id = 1", [], |r| r.get(0))?;
    Ok(serde_json::from_str(&raw).unwrap_or(Value::Object(Map::new())))
}

/// Shallow-merge `patch` into the stored preferences. A `null` value removes the key.
pub fn prefs_set(db: &Db, patch: &Value) -> AppResult<Value> {
    let patch = patch.as_object().ok_or_else(|| AppError::Invalid("preferences patch must be an object".into()))?;
    let mut current = match prefs_get(db)? {
        Value::Object(m) => m,
        _ => Map::new(),
    };
    for (k, v) in patch {
        if v.is_null() {
            current.remove(k);
        } else {
            current.insert(k.clone(), v.clone());
        }
    }
    let out = Value::Object(current);
    let conn = db.conn();
    conn.execute(
        "UPDATE app_settings SET preferences = ?1, updated_at = ?2 WHERE id = 1",
        params![serde_json::to_string(&out)?, now()],
    )?;
    Ok(out)
}

// ---- recents ----

#[derive(Serialize, Debug, PartialEq)]
pub struct Recent {
    pub path: String,
    pub kind: String,
    pub opened_at: String,
}

pub fn recents_add(db: &Db, path: &str, kind: &str) -> AppResult<()> {
    if kind != "file" && kind != "folder" {
        return Err(AppError::Invalid(format!("bad recent kind: {kind}")));
    }
    let conn = db.conn();
    conn.execute(
        "INSERT INTO recents (path, kind, opened_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(path) DO UPDATE SET opened_at = excluded.opened_at, kind = excluded.kind",
        params![path, kind, now()],
    )?;
    conn.execute(
        "DELETE FROM recents WHERE kind = ?1 AND path NOT IN
           (SELECT path FROM recents WHERE kind = ?1 ORDER BY opened_at DESC LIMIT 50)",
        params![kind],
    )?;
    Ok(())
}

pub fn recents_list(db: &Db, kind: &str, limit: usize) -> AppResult<Vec<Recent>> {
    let conn = db.conn();
    let mut stmt =
        conn.prepare("SELECT path, kind, opened_at FROM recents WHERE kind = ?1 ORDER BY opened_at DESC LIMIT ?2")?;
    let rows = stmt
        .query_map(params![kind, limit as i64], |r| {
            Ok(Recent { path: r.get(0)?, kind: r.get(1)?, opened_at: r.get(2)? })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn recents_remove(db: &Db, path: &str) -> AppResult<()> {
    db.conn().execute("DELETE FROM recents WHERE path = ?1", params![path])?;
    Ok(())
}

pub fn recents_clear(db: &Db, kind: &str) -> AppResult<()> {
    db.conn().execute("DELETE FROM recents WHERE kind = ?1", params![kind])?;
    Ok(())
}

// ---- documents ----

/// Returns the stable id of the document tracked at `path`, creating it when new.
pub fn document_id_for_path(db: &Db, path: &str) -> AppResult<String> {
    let conn = db.conn();
    let existing: Option<String> = conn
        .query_row("SELECT id FROM documents WHERE current_path = ?1", params![path], |r| r.get(0))
        .optional()?;
    if let Some(id) = existing {
        conn.execute("UPDATE documents SET updated_at = ?2, discarded_at = NULL WHERE id = ?1", params![id, now()])?;
        return Ok(id);
    }
    let id = uuid::Uuid::new_v4().to_string();
    let t = now();
    conn.execute(
        "INSERT INTO documents (id, current_path, inserted_at, updated_at) VALUES (?1, ?2, ?3, ?3)",
        params![id, path, t],
    )?;
    Ok(id)
}

/// Keeps the document ids (and with them versions, baselines, comments' history) when a file or a
/// whole directory moves: the row at `from` and every row below it are repointed in one
/// transaction. A row that already owns a destination path (a file that was deleted earlier; the
/// rename itself refuses to overwrite a live file) is archived, never deleted: its path becomes the
/// tombstone `deleted:<id>:<path>` and it is marked discarded, so its history stays on disk.
pub fn document_move(db: &Db, from: &str, to: &str) -> AppResult<()> {
    let mut conn = db.conn();
    let tx = conn.transaction()?;
    let prefix = format!("{}/", from.trim_end_matches('/'));
    let mut moved: Vec<(String, String)> = Vec::new();
    {
        let mut stmt = tx.prepare("SELECT id, current_path FROM documents WHERE current_path = ?1 OR substr(current_path, 1, ?3) = ?2")?;
        let rows = stmt.query_map(params![from, prefix, prefix.chars().count() as i64], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        for row in rows {
            let (id, old) = row?;
            let new = if old == from { to.to_string() } else { format!("{}/{}", to.trim_end_matches('/'), &old[prefix.len()..]) };
            moved.push((id, new));
        }
    }
    let t = now();
    for (id, new) in &moved {
        let owner: Option<String> = tx.query_row("SELECT id FROM documents WHERE current_path = ?1 AND id != ?2", params![new, id], |r| r.get(0)).optional()?;
        if let Some(old_id) = owner {
            tx.execute(
                "UPDATE documents SET current_path = ?3, discarded_at = ?2, updated_at = ?2 WHERE id = ?1",
                params![old_id, t, format!("deleted:{old_id}:{new}")],
            )?;
        }
    }
    for (id, new) in &moved {
        tx.execute("UPDATE documents SET current_path = ?2, updated_at = ?3 WHERE id = ?1", params![id, new, t])?;
    }
    tx.commit()?;
    Ok(())
}

// ---- drafts ----

#[derive(Serialize, Debug)]
pub struct Draft {
    pub id: String,
    pub raw: String,
    pub updated_at: String,
}

pub fn draft_create(db: &Db) -> AppResult<Draft> {
    let id = uuid::Uuid::new_v4().to_string();
    let t = now();
    db.conn().execute(
        "INSERT INTO drafts (id, raw, inserted_at, updated_at) VALUES (?1, '', ?2, ?2)",
        params![id, t],
    )?;
    Ok(Draft { id, raw: String::new(), updated_at: t })
}

pub fn draft_save(db: &Db, id: &str, raw: &str) -> AppResult<()> {
    let t = now();
    let n = db.conn().execute(
        "INSERT INTO drafts (id, raw, inserted_at, updated_at) VALUES (?1, ?2, ?3, ?3)
         ON CONFLICT(id) DO UPDATE SET raw = excluded.raw, updated_at = excluded.updated_at",
        params![id, raw, t],
    )?;
    debug_assert!(n == 1);
    Ok(())
}

pub fn draft_get(db: &Db, id: &str) -> AppResult<Option<Draft>> {
    let conn = db.conn();
    Ok(conn
        .query_row("SELECT id, raw, updated_at FROM drafts WHERE id = ?1", params![id], |r| {
            Ok(Draft { id: r.get(0)?, raw: r.get(1)?, updated_at: r.get(2)? })
        })
        .optional()?)
}

pub fn draft_list(db: &Db) -> AppResult<Vec<Draft>> {
    let conn = db.conn();
    let mut stmt = conn.prepare("SELECT id, raw, updated_at FROM drafts ORDER BY updated_at DESC")?;
    let rows = stmt
        .query_map([], |r| Ok(Draft { id: r.get(0)?, raw: r.get(1)?, updated_at: r.get(2)? }))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn draft_delete(db: &Db, id: &str) -> AppResult<()> {
    db.conn().execute("DELETE FROM drafts WHERE id = ?1", params![id])?;
    Ok(())
}

// ---- windows ----

pub fn window_state_get(db: &Db, window_id: &str) -> AppResult<(Value, Value)> {
    let conn = db.conn();
    let row: Option<(String, String)> = conn
        .query_row("SELECT workspace, chrome FROM windows WHERE window_id = ?1", params![window_id], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .optional()?;
    let parse = |s: &str| serde_json::from_str(s).unwrap_or(Value::Object(Map::new()));
    Ok(match row {
        Some((w, c)) => (parse(&w), parse(&c)),
        None => (Value::Object(Map::new()), Value::Object(Map::new())),
    })
}

fn window_upsert(db: &Db, window_id: &str, column: &str, value: &Value) -> AppResult<()> {
    let t = now();
    let sql = format!(
        "INSERT INTO windows (window_id, {column}, last_focused_at, inserted_at, updated_at) VALUES (?1, ?2, ?3, ?3, ?3)
         ON CONFLICT(window_id) DO UPDATE SET {column} = excluded.{column}, updated_at = excluded.updated_at"
    );
    db.conn().execute(&sql, params![window_id, serde_json::to_string(value)?, t])?;
    Ok(())
}

pub fn window_workspace_set(db: &Db, window_id: &str, workspace: &Value) -> AppResult<()> {
    window_upsert(db, window_id, "workspace", workspace)
}

pub fn window_chrome_set(db: &Db, window_id: &str, chrome: &Value) -> AppResult<()> {
    window_upsert(db, window_id, "chrome", chrome)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::open_in_memory;
    use serde_json::json;

    #[test]
    fn prefs_merge_and_null_removes() {
        let db = open_in_memory().unwrap();
        assert_eq!(prefs_get(&db).unwrap(), json!({}));
        prefs_set(&db, &json!({"theme": "dark", "zoom": 1.1})).unwrap();
        let p = prefs_set(&db, &json!({"zoom": null, "x": 1})).unwrap();
        assert_eq!(p, json!({"theme": "dark", "x": 1}));
        assert!(prefs_set(&db, &json!([1])).is_err());
    }

    #[test]
    fn renaming_onto_an_old_path_archives_its_history_and_keeps_the_moved_one() {
        let db = open_in_memory().unwrap();
        let old = document_id_for_path(&db, "/d/b.md").unwrap(); // a file that was deleted earlier
        let a = document_id_for_path(&db, "/d/a.md").unwrap();
        crate::versions::create(&db, "/d/b.md", "history of old b", "manual", None).unwrap();
        document_move(&db, "/d/a.md", "/d/b.md").unwrap();
        assert_eq!(document_id_for_path(&db, "/d/b.md").unwrap(), a, "the moved document owns the path");
        // the old row survives under a tombstone, with its versions
        let conn = db.conn();
        let (path, discarded): (String, Option<String>) =
            conn.query_row("SELECT current_path, discarded_at FROM documents WHERE id = ?1", params![old], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(path, format!("deleted:{old}:/d/b.md"));
        assert!(discarded.is_some());
        let n: i64 = conn.query_row("SELECT count(*) FROM snapshots WHERE document_id = ?1", params![old], |r| r.get(0)).unwrap();
        assert_eq!(n, 1);
    }

    #[test]
    fn directory_rename_moves_every_descendant_document() {
        let db = open_in_memory().unwrap();
        let a = document_id_for_path(&db, "/w/docs/a.md").unwrap();
        let c = document_id_for_path(&db, "/w/docs/sub/c.md").unwrap();
        let other = document_id_for_path(&db, "/w/docs2/x.md").unwrap();
        document_move(&db, "/w/docs", "/w/guide").unwrap();
        assert_eq!(document_id_for_path(&db, "/w/guide/a.md").unwrap(), a);
        assert_eq!(document_id_for_path(&db, "/w/guide/sub/c.md").unwrap(), c);
        assert_eq!(document_id_for_path(&db, "/w/docs2/x.md").unwrap(), other, "a sibling with a common prefix is untouched");
    }

    #[test]
    fn recents_order_and_upsert() {
        let db = open_in_memory().unwrap();
        recents_add(&db, "/a.md", "file").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(3));
        recents_add(&db, "/b.md", "file").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(3));
        recents_add(&db, "/a.md", "file").unwrap();
        let l = recents_list(&db, "file", 10).unwrap();
        assert_eq!(l.iter().map(|r| r.path.as_str()).collect::<Vec<_>>(), vec!["/a.md", "/b.md"]);
        assert!(recents_add(&db, "/c", "nope").is_err());
        recents_clear(&db, "file").unwrap();
        assert!(recents_list(&db, "file", 10).unwrap().is_empty());
    }

    #[test]
    fn drafts_roundtrip() {
        let db = open_in_memory().unwrap();
        let d = draft_create(&db).unwrap();
        draft_save(&db, &d.id, "hello").unwrap();
        assert_eq!(draft_get(&db, &d.id).unwrap().unwrap().raw, "hello");
        assert_eq!(draft_list(&db).unwrap().len(), 1);
        draft_delete(&db, &d.id).unwrap();
        assert!(draft_get(&db, &d.id).unwrap().is_none());
    }

    #[test]
    fn document_ids_are_stable_across_moves() {
        let db = open_in_memory().unwrap();
        let a = document_id_for_path(&db, "/x/a.md").unwrap();
        assert_eq!(a, document_id_for_path(&db, "/x/a.md").unwrap());
        document_move(&db, "/x/a.md", "/x/b.md").unwrap();
        assert_eq!(a, document_id_for_path(&db, "/x/b.md").unwrap());
    }

    #[test]
    fn window_state_roundtrip() {
        let db = open_in_memory().unwrap();
        window_workspace_set(&db, "main", &json!({"tabs": [1]})).unwrap();
        window_chrome_set(&db, "main", &json!({"w": 900})).unwrap();
        let (w, c) = window_state_get(&db, "main").unwrap();
        assert_eq!(w, json!({"tabs": [1]}));
        assert_eq!(c, json!({"w": 900}));
    }
}
