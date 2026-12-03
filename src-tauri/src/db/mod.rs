//! SQLite storage: one connection behind a mutex, schema managed by numbered migrations recorded
//! in `PRAGMA user_version`.
//!
//! Every table lives in [`MIGRATIONS`]. Up to M6 some feature modules created their tables with
//! `CREATE TABLE IF NOT EXISTS` on every start, outside the numbered list (databases from those
//! versions are at `user_version` 2 and may or may not have them). Migration 3 adopts all of them
//! with `IF NOT EXISTS` and conditional columns, so it is idempotent from any earlier state.

use crate::error::AppResult;
use rusqlite::Connection;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

pub mod store;

pub struct Db(pub Mutex<Connection>);

impl Db {
    /// The connection; a lock poisoned by a panic elsewhere is recovered (SQLite rolled back what
    /// that thread left unfinished when its transaction was dropped).
    pub fn conn(&self) -> MutexGuard<'_, Connection> {
        crate::sync::LockExt::lock_safe(&self.0)
    }
}

/// One schema step: plain SQL, or Rust for steps that must look at the existing schema.
enum Step {
    Sql(&'static str),
    Rust(fn(&Connection) -> rusqlite::Result<()>),
}

/// Each entry is applied once, in order. Never edit an applied entry; append a new one.
const MIGRATIONS: &[Step] = &[
    // 1: core tables
    Step::Sql(r#"
    CREATE TABLE app_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        preferences TEXT NOT NULL DEFAULT '{}',
        inserted_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    ) STRICT;
    INSERT INTO app_settings (id, preferences, inserted_at, updated_at)
        VALUES (1, '{}', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now'));

    CREATE TABLE documents (
        id TEXT PRIMARY KEY,
        current_path TEXT UNIQUE,
        inserted_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        discarded_at TEXT,
        unlisted_at TEXT
    ) STRICT;

    CREATE TABLE drafts (
        id TEXT PRIMARY KEY,
        raw TEXT NOT NULL DEFAULT '',
        inserted_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE recents (
        path TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('file','folder')),
        opened_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX recents_opened_at ON recents (kind, opened_at);

    CREATE TABLE windows (
        window_id TEXT PRIMARY KEY,
        workspace TEXT NOT NULL DEFAULT '{}',
        chrome TEXT NOT NULL DEFAULT '{}',
        last_focused_at TEXT,
        closed_at TEXT,
        inserted_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    ) STRICT;
    "#),
    // 2: agent chat (M2). Sessions plus the display items of each conversation.
    Step::Sql(r#"
    CREATE TABLE agent_sessions (
        id TEXT PRIMARY KEY,
        claude_session_id TEXT,
        title TEXT NOT NULL DEFAULT '',
        cwd TEXT NOT NULL,
        model TEXT,
        total_cost_usd REAL NOT NULL DEFAULT 0,
        last_usage TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE agent_messages (
        session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        data TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (session_id, seq)
    ) STRICT;
    "#),
    // 3: the feature tables M3-M6 created on every start (review, versions, git, audit, renames,
    // chat images), adopted into the numbered list. Idempotent: older databases have some of them.
    Step::Rust(adopt_feature_tables),
    // 4: reasons the agent gave for its edits (were in the webview's localStorage until M6).
    Step::Sql(r#"
    CREATE TABLE IF NOT EXISTS agent_reasons (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        anchor TEXT NOT NULL,
        reason TEXT NOT NULL,
        inserted_at TEXT NOT NULL,
        UNIQUE (document_id, anchor)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS agent_reasons_doc ON agent_reasons (document_id, inserted_at);
    "#),
    // 5: more than one agent (M8): which one a chat talks to, and who asks the user about AMark's
    // tools in it. Every chat from before is Claude's.
    Step::Rust(add_agent_provider),
    // 6: review in the margin (M9): the numbering of a review (so a tag stays the same tag), and
    // the agent turn an edit came from (so changes of one turn in several files find each other).
    Step::Rust(add_review_margin),
];

fn add_review_margin(c: &Connection) -> rusqlite::Result<()> {
    add_column_if_missing(c, "working_baselines", "ledger", "TEXT")?;
    add_column_if_missing(c, "agent_reasons", "turn", "TEXT")
}

fn add_agent_provider(c: &Connection) -> rusqlite::Result<()> {
    add_column_if_missing(c, "agent_sessions", "provider", "TEXT NOT NULL DEFAULT 'claude'")?;
    add_column_if_missing(c, "agent_sessions", "consent_path", "TEXT NOT NULL DEFAULT 'permission_hook'")
}

fn adopt_feature_tables(c: &Connection) -> rusqlite::Result<()> {
    c.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS snapshots (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
            content TEXT NOT NULL,
            cause TEXT NOT NULL,
            name TEXT,
            inserted_at TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS snapshots_doc_time ON snapshots (document_id, inserted_at);

        CREATE TABLE IF NOT EXISTS working_baselines (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            document_id TEXT NOT NULL UNIQUE REFERENCES documents(id) ON DELETE CASCADE,
            content TEXT NOT NULL,
            origin_kind TEXT NOT NULL DEFAULT 'file',
            origin_ref TEXT,
            origin_label TEXT,
            lanes TEXT,
            disk_text TEXT,
            inserted_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE IF NOT EXISTS overwritten_texts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
            body TEXT NOT NULL,
            inserted_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE IF NOT EXISTS review_conflicts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            document_id TEXT NOT NULL UNIQUE REFERENCES documents(id) ON DELETE CASCADE,
            conflicts TEXT NOT NULL,
            inserted_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE IF NOT EXISTS git_repo_settings (
            repo_root TEXT PRIMARY KEY,
            base_branch TEXT,
            updated_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE IF NOT EXISTS audit_reviewed (
            path TEXT PRIMARY KEY,
            repo_root TEXT NOT NULL,
            reviewed TEXT NOT NULL,
            updated_at TEXT NOT NULL
        ) STRICT;

        CREATE TABLE IF NOT EXISTS agent_images (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
            mime TEXT NOT NULL,
            data BLOB NOT NULL,
            created_at TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS agent_images_session ON agent_images (session_id);
        "#,
    )?;
    // Names files had before a not yet committed `amark mv` (see `history`; the CLI may also create it).
    c.execute_batch(crate::history::RENAMES_TABLE)?;
    // `trusted` arrived after the first git release (M4 review fixes).
    add_column_if_missing(c, "git_repo_settings", "trusted", "INTEGER NOT NULL DEFAULT 0")?;
    // Overwritten texts were capped by age and size from M3 on; the index makes the pruning cheap.
    c.execute_batch("CREATE INDEX IF NOT EXISTS overwritten_doc_time ON overwritten_texts (document_id, inserted_at);")?;
    Ok(())
}

fn add_column_if_missing(c: &Connection, table: &str, column: &str, decl: &str) -> rusqlite::Result<()> {
    let has = c.prepare(&format!("PRAGMA table_info({table})"))?.query_map([], |r| r.get::<_, String>(1))?.filter_map(Result::ok).any(|n| n == column);
    if !has {
        c.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {column} {decl};"))?;
    }
    Ok(())
}

pub fn open(path: &Path) -> AppResult<Db> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
        make_private(dir, 0o700);
    }
    let mut conn = Connection::open(path)?;
    // Versions, chat transcripts and the git trust flags are the user's alone. SQLite creates the
    // `-wal` / `-shm` files with the database's own mode.
    make_private(path, 0o600);
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    let current = version(&conn)?;
    if current > 0 && current < MIGRATIONS.len() {
        // Upgrading a database that has data: keep a copy of it as it was, once per version.
        let backup = path.with_file_name(format!("amark.db.v{current}.bak"));
        if !backup.exists() {
            match conn.execute("VACUUM INTO ?1", [backup.to_string_lossy()]) {
                Ok(_) => {
                    make_private(&backup, 0o600);
                    crate::diag::info(&format!("database v{current} backed up before migrating"))
                }
                Err(e) => crate::diag::warn(&format!("could not back up the database before migrating: {e}")),
            }
        }
    }
    init(&mut conn)?;
    Ok(Db(Mutex::new(conn)))
}

/// Owner-only permissions for AMark's data (best effort: a failure here must not stop the app).
fn make_private(path: &Path, mode: u32) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if std::fs::metadata(path).is_ok_and(|m| m.permissions().mode() & 0o777 != mode) {
            let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode));
        }
    }
    #[cfg(not(unix))]
    let _ = (path, mode);
}

#[cfg(test)]
pub fn open_in_memory() -> AppResult<Db> {
    let mut conn = Connection::open_in_memory()?;
    init(&mut conn)?;
    Ok(Db(Mutex::new(conn)))
}

/// A bare connection with the full schema (tests of modules that take a `&Connection`).
#[cfg(test)]
pub fn migrated_conn() -> Connection {
    let mut conn = Connection::open_in_memory().expect("in-memory db");
    init(&mut conn).expect("migrations");
    conn
}

fn init(conn: &mut Connection) -> AppResult<()> {
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    migrate(conn)
}

fn version(conn: &Connection) -> rusqlite::Result<usize> {
    Ok(conn.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))?.max(0) as usize)
}

/// The schema version this build writes.
pub fn schema_version() -> usize {
    MIGRATIONS.len()
}

fn migrate(conn: &mut Connection) -> AppResult<()> {
    let current = version(conn)?;
    if current > MIGRATIONS.len() {
        // A newer AMark wrote this database. Its extra tables are left alone; the ones this
        // build knows are still there (migrations only ever add).
        crate::diag::warn(&format!("database schema v{current} is newer than this build (v{}); continuing", MIGRATIONS.len()));
        return Ok(());
    }
    for (i, step) in MIGRATIONS.iter().enumerate().skip(current) {
        let tx = conn.transaction()?;
        match step {
            Step::Sql(sql) => tx.execute_batch(sql)?,
            Step::Rust(f) => f(&tx)?,
        }
        tx.pragma_update(None, "user_version", (i + 1) as i64)?;
        tx.commit()?;
        crate::diag::info(&format!("database migrated to v{}", i + 1));
    }
    Ok(())
}

pub fn now() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn the_database_and_its_folder_are_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let dir = d.path().join("com.atseland.amark");
        // An install from before this rule: world-readable folder and file.
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        let path = dir.join("amark.db");
        std::fs::write(&path, b"").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        let db = open(&path).unwrap();
        db.0.lock().unwrap().execute("INSERT INTO recents (path, kind, opened_at) VALUES ('/x', 'file', 'now')", []).unwrap();
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&dir), 0o700);
        assert_eq!(mode(&path), 0o600);
        for side in ["amark.db-wal", "amark.db-shm"] {
            let p = dir.join(side);
            if p.exists() {
                assert_eq!(mode(&p), 0o600, "{side}");
            }
        }
    }

    fn table_names(c: &Connection) -> Vec<String> {
        let mut v: Vec<String> = c.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").unwrap().query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
        v.sort();
        v
    }

    fn columns(c: &Connection, t: &str) -> Vec<String> {
        c.prepare(&format!("PRAGMA table_info({t})")).unwrap().query_map([], |r| r.get(1)).unwrap().map(Result::unwrap).collect()
    }

    #[test]
    fn migrations_apply_and_are_idempotent() {
        let db = open_in_memory().unwrap();
        let mut conn = db.conn();
        migrate(&mut conn).unwrap();
        assert_eq!(version(&conn).unwrap(), MIGRATIONS.len());
        let n: i64 = conn.query_row("SELECT count(*) FROM app_settings", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 1);
        // Running every step again on a complete schema changes nothing and does not fail.
        let before = table_names(&conn);
        conn.pragma_update(None, "user_version", 2).unwrap();
        migrate(&mut conn).unwrap();
        assert_eq!(table_names(&conn), before);
    }

    /// The schema as a pre-M6 build left it: migrations 1 and 2 in `user_version`, the feature
    /// tables made by the old `ensure_schema` calls (git settings from before `trusted`), data in them.
    const PRE_M6_FEATURES: &str = r#"
        CREATE TABLE IF NOT EXISTS snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE, content TEXT NOT NULL, cause TEXT NOT NULL, name TEXT, inserted_at TEXT NOT NULL) STRICT;
        CREATE INDEX IF NOT EXISTS snapshots_doc_time ON snapshots (document_id, inserted_at);
        CREATE TABLE IF NOT EXISTS working_baselines (id INTEGER PRIMARY KEY AUTOINCREMENT, document_id TEXT NOT NULL UNIQUE REFERENCES documents(id) ON DELETE CASCADE, content TEXT NOT NULL, origin_kind TEXT NOT NULL DEFAULT 'file', origin_ref TEXT, origin_label TEXT, lanes TEXT, disk_text TEXT, inserted_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS overwritten_texts (id INTEGER PRIMARY KEY AUTOINCREMENT, document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE, body TEXT NOT NULL, inserted_at TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS review_conflicts (id INTEGER PRIMARY KEY AUTOINCREMENT, document_id TEXT NOT NULL UNIQUE REFERENCES documents(id) ON DELETE CASCADE, conflicts TEXT NOT NULL, inserted_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS git_repo_settings (repo_root TEXT PRIMARY KEY, base_branch TEXT, updated_at TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS audit_reviewed (path TEXT PRIMARY KEY, repo_root TEXT NOT NULL, reviewed TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
        INSERT INTO documents (id, current_path, inserted_at, updated_at) VALUES ('d1', '/r/a.md', 't', 't');
        INSERT INTO snapshots (document_id, content, cause, name, inserted_at) VALUES ('d1', 'v1 text', 'manual', 'first', 't');
        INSERT INTO working_baselines (document_id, content, inserted_at, updated_at) VALUES ('d1', 'base', 't', 't');
        INSERT INTO git_repo_settings (repo_root, base_branch, updated_at) VALUES ('/r', 'main', 't');
        INSERT INTO audit_reviewed (path, repo_root, reviewed, updated_at) VALUES ('/r/a.md', '/r', 'abc', 't');
    "#;

    fn old_db(dir: &Path, up_to: usize, features: bool) -> std::path::PathBuf {
        let p = dir.join("amark.db");
        let c = Connection::open(&p).unwrap();
        for step in &MIGRATIONS[..up_to] {
            let Step::Sql(sql) = step else { panic!("old steps are SQL") };
            c.execute_batch(sql).unwrap();
        }
        if features {
            c.execute_batch(PRE_M6_FEATURES).unwrap();
        }
        c.pragma_update(None, "user_version", up_to as i64).unwrap();
        p
    }

    #[test]
    fn chats_from_before_m8_are_claudes() {
        let d = tempfile::tempdir().unwrap();
        let p = old_db(d.path(), 2, true);
        let c = Connection::open(&p).unwrap();
        c.execute("INSERT INTO agent_sessions (id, title, cwd, created_at, updated_at) VALUES ('s1', 'Old chat', '/r', 't', 't')", []).unwrap();
        drop(c);
        let db = open(&p).unwrap();
        let row = crate::agent::store::session_get(&db, "s1").unwrap().unwrap();
        assert_eq!(row.title, "Old chat");
        assert_eq!(row.provider, Some(crate::agent::provider::ProviderId::Claude));
        assert_eq!(row.consent_path, crate::agent::provider::ConsentPath::PermissionHook);
    }

    #[test]
    fn a_pre_m6_database_upgrades_with_its_data() {
        let d = tempfile::tempdir().unwrap();
        let p = old_db(d.path(), 2, true);
        let db = open(&p).unwrap();
        let c = db.conn();
        assert_eq!(version(&c).unwrap(), MIGRATIONS.len());
        assert!(columns(&c, "git_repo_settings").contains(&"trusted".to_string()));
        let snap: String = c.query_row("SELECT content FROM snapshots WHERE document_id = 'd1'", [], |r| r.get(0)).unwrap();
        assert_eq!(snap, "v1 text");
        let (branch, trusted): (String, i64) = c.query_row("SELECT base_branch, trusted FROM git_repo_settings", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!((branch.as_str(), trusted), ("main", 0));
        let reviewed: String = c.query_row("SELECT reviewed FROM audit_reviewed", [], |r| r.get(0)).unwrap();
        assert_eq!(reviewed, "abc");
        for t in ["agent_images", "file_renames", "agent_reasons", "review_conflicts", "overwritten_texts"] {
            assert!(table_names(&c).contains(&t.to_string()), "{t} missing");
        }
        // A backup of the old file was taken first, and it is still at v2.
        let bak = Connection::open(d.path().join("amark.db.v2.bak")).unwrap();
        assert_eq!(version(&bak).unwrap(), 2);
        drop(c);
        drop(db);
        // Opening again is a no-op.
        let db = open(&p).unwrap();
        assert_eq!(version(&db.conn()).unwrap(), MIGRATIONS.len());
    }

    #[test]
    fn older_databases_upgrade_too() {
        for (up_to, features) in [(1, false), (2, false)] {
            let d = tempfile::tempdir().unwrap();
            let p = old_db(d.path(), up_to, features);
            let db = open(&p).unwrap();
            let c = db.conn();
            assert_eq!(version(&c).unwrap(), MIGRATIONS.len());
            assert!(columns(&c, "git_repo_settings").contains(&"trusted".to_string()));
            assert!(table_names(&c).contains(&"agent_sessions".to_string()));
        }
    }

    #[test]
    fn a_database_with_the_trusted_column_already_is_left_alone() {
        let d = tempfile::tempdir().unwrap();
        let p = old_db(d.path(), 2, true);
        Connection::open(&p).unwrap().execute_batch("ALTER TABLE git_repo_settings ADD COLUMN trusted INTEGER NOT NULL DEFAULT 0; UPDATE git_repo_settings SET trusted = 1;").unwrap();
        let db = open(&p).unwrap();
        let t: i64 = db.conn().query_row("SELECT trusted FROM git_repo_settings", [], |r| r.get(0)).unwrap();
        assert_eq!(t, 1);
    }

    #[test]
    fn a_newer_database_still_opens() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("amark.db");
        drop(open(&p).unwrap());
        Connection::open(&p).unwrap().pragma_update(None, "user_version", 99).unwrap();
        let db = open(&p).unwrap();
        assert_eq!(version(&db.conn()).unwrap(), 99);
    }
}
