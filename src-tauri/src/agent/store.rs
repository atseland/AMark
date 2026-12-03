//! SQLite persistence for chat sessions and their display items.

use super::items::Item;
use super::provider::{ConsentPath, ProviderId};
use crate::db::{now, Db};
use crate::error::{AppError, AppResult};
use rusqlite::{params, OptionalExtension};
use serde::Serialize;

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionRow {
    pub id: String,
    /// The id the chat's agent resumes its conversation by (the column kept its first name; every
    /// provider uses it).
    pub claude_session_id: Option<String>,
    pub title: String,
    pub cwd: String,
    pub model: Option<String>,
    pub total_cost_usd: f64,
    pub last_usage: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    /// The agent of the chat, for good. A name this build does not know (a newer AMark wrote the
    /// database) reads as `None`: the chat shows, and says it cannot be run.
    pub provider: Option<ProviderId>,
    /// Who asks the user about AMark's tools in this chat.
    pub consent_path: ConsentPath,
}

fn map_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<SessionRow> {
    Ok(SessionRow {
        id: r.get(0)?,
        claude_session_id: r.get(1)?,
        title: r.get(2)?,
        cwd: r.get(3)?,
        model: r.get(4)?,
        total_cost_usd: r.get(5)?,
        last_usage: r.get(6)?,
        created_at: r.get(7)?,
        updated_at: r.get(8)?,
        provider: ProviderId::parse(&r.get::<_, String>(9)?),
        consent_path: ConsentPath::parse(&r.get::<_, String>(10)?).unwrap_or_default(),
    })
}

const COLS: &str = "id, claude_session_id, title, cwd, model, total_cost_usd, last_usage, created_at, updated_at, provider, consent_path";

/// Returns the new image's id.
pub fn image_insert(db: &Db, session_id: &str, mime: &str, data: &[u8]) -> AppResult<String> {
    let id = uuid::Uuid::new_v4().to_string();
    let conn = db.conn();
    conn.execute("INSERT INTO agent_images (id, session_id, mime, data, created_at) VALUES (?1, ?2, ?3, ?4, ?5)", params![id, session_id, mime, data, now()])?;
    Ok(id)
}

/// `(mime, bytes)` of an image of this session.
pub fn image_get(db: &Db, session_id: &str, id: &str) -> AppResult<Option<(String, Vec<u8>)>> {
    let conn = db.conn();
    Ok(conn.query_row("SELECT mime, data FROM agent_images WHERE session_id = ?1 AND id = ?2", params![session_id, id], |r| Ok((r.get(0)?, r.get(1)?))).optional()?)
}

/// A Claude chat (tests; the app names the provider).
#[cfg(test)]
pub fn session_create(db: &Db, cwd: &str, model: Option<&str>) -> AppResult<SessionRow> {
    session_create_for(db, ProviderId::Claude, ConsentPath::PermissionHook, cwd, model)
}

pub fn session_create_for(db: &Db, provider: ProviderId, consent: ConsentPath, cwd: &str, model: Option<&str>) -> AppResult<SessionRow> {
    let id = uuid::Uuid::new_v4().to_string();
    let t = now();
    let conn = db.conn();
    conn.execute(
        "INSERT INTO agent_sessions (id, title, cwd, model, created_at, updated_at, provider, consent_path) VALUES (?1, '', ?2, ?3, ?4, ?4, ?5, ?6)",
        params![id, cwd, model, t, provider.as_str(), consent.as_str()],
    )?;
    Ok(conn.query_row(&format!("SELECT {COLS} FROM agent_sessions WHERE id = ?1"), [&id], map_row)?)
}

pub fn session_get(db: &Db, id: &str) -> AppResult<Option<SessionRow>> {
    let conn = db.conn();
    Ok(conn.query_row(&format!("SELECT {COLS} FROM agent_sessions WHERE id = ?1"), [id], map_row).optional()?)
}

pub fn session_list(db: &Db) -> AppResult<Vec<SessionRow>> {
    let conn = db.conn();
    let mut st = conn.prepare(&format!("SELECT {COLS} FROM agent_sessions ORDER BY updated_at DESC LIMIT 200"))?;
    let rows = st.query_map([], map_row)?.collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn session_delete(db: &Db, id: &str) -> AppResult<()> {
    let conn = db.conn();
    conn.execute("DELETE FROM agent_messages WHERE session_id = ?1", [id])?;
    conn.execute("DELETE FROM agent_images WHERE session_id = ?1", [id])?;
    conn.execute("DELETE FROM agent_sessions WHERE id = ?1", [id])?;
    Ok(())
}

pub fn session_set_claude_id(db: &Db, id: &str, claude_id: &str) -> AppResult<()> {
    let conn = db.conn();
    conn.execute(
        "UPDATE agent_sessions SET claude_session_id = ?2, updated_at = ?3 WHERE id = ?1",
        params![id, claude_id, now()],
    )?;
    Ok(())
}

pub fn session_set_model(db: &Db, id: &str, model: Option<&str>) -> AppResult<()> {
    let conn = db.conn();
    conn.execute("UPDATE agent_sessions SET model = ?2 WHERE id = ?1", params![id, model])?;
    Ok(())
}

pub fn session_set_title(db: &Db, id: &str, title: &str) -> AppResult<()> {
    let conn = db.conn();
    conn.execute("UPDATE agent_sessions SET title = ?2, updated_at = ?3 WHERE id = ?1", params![id, title, now()])?;
    Ok(())
}

/// A title the user typed: the chat keeps its place in the list (`updated_at` is about use).
pub fn session_rename(db: &Db, id: &str, title: &str) -> AppResult<()> {
    let conn = db.conn();
    conn.execute("UPDATE agent_sessions SET title = ?2 WHERE id = ?1", params![id, title])?;
    Ok(())
}

/// Forgets the CLI conversation of a chat: the next message starts a new one.
pub fn session_clear_claude_id(db: &Db, id: &str) -> AppResult<()> {
    let conn = db.conn();
    conn.execute("UPDATE agent_sessions SET claude_session_id = NULL WHERE id = ?1", [id])?;
    Ok(())
}

/// `usage_json`: the last turn's numbers; `None` (a stopped turn reports no tokens) keeps the previous ones.
pub fn session_add_usage(db: &Db, id: &str, cost: f64, usage_json: Option<&str>) -> AppResult<()> {
    let conn = db.conn();
    conn.execute(
        "UPDATE agent_sessions SET total_cost_usd = total_cost_usd + ?2, last_usage = COALESCE(?3, last_usage), updated_at = ?4 WHERE id = ?1",
        params![id, cost, usage_json, now()],
    )?;
    Ok(())
}

pub fn item_upsert(db: &Db, session_id: &str, item: &Item) -> AppResult<()> {
    let data = serde_json::to_string(item)?;
    let kind = serde_json::to_value(item.kind)?.as_str().unwrap_or("text").to_owned();
    let conn = db.conn();
    conn.execute(
        "INSERT INTO agent_messages (session_id, seq, kind, data, created_at) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(session_id, seq) DO UPDATE SET kind = excluded.kind, data = excluded.data",
        params![session_id, item.id, kind, data, now()],
    )?;
    Ok(())
}

/// The chats in which a message of the user's carries `needle` (the key of something it was asked
/// about), the most recently used first.
pub fn sessions_mentioning(db: &Db, needle: &str) -> AppResult<Vec<String>> {
    if needle.len() < 8 || needle.len() > 80 {
        return Ok(vec![]);
    }
    let conn = db.conn();
    let mut st = conn.prepare(
        "SELECT s.id FROM agent_sessions s WHERE EXISTS
           (SELECT 1 FROM agent_messages m WHERE m.session_id = s.id AND m.kind = 'user' AND instr(m.data, ?1) > 0)
         ORDER BY s.updated_at DESC LIMIT 8",
    )?;
    let rows = st.query_map([needle], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn items_list(db: &Db, session_id: &str) -> AppResult<Vec<Item>> {
    let conn = db.conn();
    let mut st = conn.prepare("SELECT data FROM agent_messages WHERE session_id = ?1 ORDER BY seq")?;
    let rows = st.query_map([session_id], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
    rows.iter().map(|s| serde_json::from_str(s).map_err(AppError::from)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::items::Reducer;

    #[test]
    fn a_chat_keeps_its_agent_and_consent_path() {
        let db = crate::db::open_in_memory().unwrap();
        let claude = session_create(&db, "/tmp", None).unwrap();
        assert_eq!((claude.provider, claude.consent_path), (Some(ProviderId::Claude), ConsentPath::PermissionHook));
        let other = session_create_for(&db, ProviderId::Codex, ConsentPath::ServerSide, "/tmp", None).unwrap();
        assert_eq!((other.provider, other.consent_path), (Some(ProviderId::Codex), ConsentPath::ServerSide));
        let json = serde_json::to_value(&other).unwrap();
        assert_eq!((&json["provider"], &json["consentPath"]), (&serde_json::json!("codex"), &serde_json::json!("server_side")));
        // A row a newer AMark wrote with an agent this build does not know is not run as Claude.
        db.conn().execute("UPDATE agent_sessions SET provider = 'future' WHERE id = ?1", [&other.id]).unwrap();
        assert_eq!(session_get(&db, &other.id).unwrap().unwrap().provider, None);
    }

    #[test]
    fn session_and_items_roundtrip() {
        let db = crate::db::open_in_memory().unwrap();
        let s = session_create(&db, "/tmp", Some("haiku")).unwrap();
        assert_eq!(s.cwd, "/tmp");
        session_set_claude_id(&db, &s.id, "abc").unwrap();
        session_set_title(&db, &s.id, "Hello").unwrap();
        session_add_usage(&db, &s.id, 0.5, Some("{}")).unwrap();
        session_add_usage(&db, &s.id, 0.25, None).unwrap();
        let got = session_get(&db, &s.id).unwrap().unwrap();
        assert_eq!(got.last_usage.as_deref(), Some("{}"), "a turn without numbers keeps the last ones");
        assert_eq!(got.claude_session_id.as_deref(), Some("abc"));
        assert_eq!(got.title, "Hello");
        assert!((got.total_cost_usd - 0.75).abs() < 1e-9);

        let mut r = Reducer::default();
        let ch = r.add_user("hi");
        for c in ch {
            if let crate::agent::items::Change::Upsert(i) = c {
                item_upsert(&db, &s.id, &i).unwrap();
            }
        }
        let mut again = r.items[0].clone();
        again.text = Some("edited".into());
        item_upsert(&db, &s.id, &again).unwrap();
        let items = items_list(&db, &s.id).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].text.as_deref(), Some("edited"));

        assert_eq!(session_list(&db).unwrap().len(), 1);
        let before = session_get(&db, &s.id).unwrap().unwrap().updated_at;
        session_rename(&db, &s.id, "Renamed").unwrap();
        let renamed = session_get(&db, &s.id).unwrap().unwrap();
        assert_eq!((renamed.title.as_str(), renamed.updated_at), ("Renamed", before), "renaming does not reorder the list");
        session_clear_claude_id(&db, &s.id).unwrap();
        assert_eq!(session_get(&db, &s.id).unwrap().unwrap().claude_session_id, None);

        let img = image_insert(&db, &s.id, "image/png", b"abc").unwrap();
        assert_eq!(image_get(&db, &s.id, &img).unwrap(), Some(("image/png".into(), b"abc".to_vec())));
        assert_eq!(image_get(&db, "other", &img).unwrap(), None, "only through its own chat");
        session_delete(&db, &s.id).unwrap();
        assert_eq!(image_get(&db, &s.id, &img).unwrap(), None, "images go with the chat");
        assert!(session_get(&db, &s.id).unwrap().is_none());
        assert!(items_list(&db, &s.id).unwrap().is_empty());
    }

    #[test]
    fn the_chats_that_asked_about_a_change_are_found_by_its_key() {
        let db = crate::db::open_in_memory().unwrap();
        let a = session_create(&db, "/tmp", None).unwrap();
        let b = session_create(&db, "/tmp", None).unwrap();
        let mut r = Reducer::new(vec![]);
        for c in r.add_user_message("Why 40k?", vec![], vec![crate::agent::items::Attachment { label: "Change A3".into(), text: "AMark key: change-0123456789".into() }]) {
            if let crate::agent::items::Change::Upsert(i) = c {
                item_upsert(&db, &a.id, &i).unwrap();
            }
        }
        assert_eq!(sessions_mentioning(&db, "change-0123456789").unwrap(), vec![a.id.clone()]);
        assert!(sessions_mentioning(&db, "change-9999999999").unwrap().is_empty());
        assert!(sessions_mentioning(&db, "a").unwrap().is_empty(), "too short to be a key");
        let _ = b;
    }
}
