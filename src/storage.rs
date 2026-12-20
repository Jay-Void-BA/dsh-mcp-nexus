use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, Weak};

use rusqlite::types::Value as SqlValue;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

use crate::models::{
    BatchSummary, SessionMode, SessionSummary, SessionsQuery, WorkerStatus, WsEnvelope,
};

const MAX_SEARCH_TEXT_CHARS: usize = 16_384;
const DEFAULT_SESSION_LIMIT: usize = 50;
const MAX_SESSION_LIMIT: usize = 200;
const MS_PER_DAY: i64 = 86_400_000;

const SCHEMA_SQL: &str = "
CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY,
    acp_session_id TEXT,
    batch_id TEXT,
    label TEXT,
    status TEXT NOT NULL,
    mode TEXT NOT NULL,
    cwd TEXT NOT NULL,
    workspace_key TEXT NOT NULL,
    worktree_path TEXT,
    worktree_branch TEXT,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    started_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    ended_at_ms INTEGER,
    duration_ms INTEGER NOT NULL,
    prompt_preview TEXT NOT NULL,
    last_summary TEXT NOT NULL,
    last_thought_preview TEXT,
    stop_reason TEXT,
    truncated_incomplete INTEGER NOT NULL DEFAULT 0,
    continuation_rounds INTEGER NOT NULL DEFAULT 0,
    auto_continue_rounds INTEGER NOT NULL DEFAULT 0,
    auto_continue_active INTEGER NOT NULL DEFAULT 0,
    thought_chars INTEGER NOT NULL DEFAULT 0,
    message_chars INTEGER NOT NULL DEFAULT 0,
    auth_enabled INTEGER NOT NULL DEFAULT 0,
    tool_call_count INTEGER NOT NULL,
    context_tokens INTEGER NOT NULL,
    context_limit INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    exit_reason TEXT,
    summary_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS batches (
    batch_id TEXT PRIMARY KEY,
    created_at_ms INTEGER NOT NULL,
    summary_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
    seq_id INTEGER PRIMARY KEY,
    ts_ms INTEGER NOT NULL,
    event_type TEXT NOT NULL,
    session_id TEXT,
    batch_id TEXT,
    payload_json TEXT NOT NULL,
    search_text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_session_seq ON events (session_id, seq_id);
CREATE INDEX IF NOT EXISTS idx_events_batch_seq ON events (batch_id, seq_id);
CREATE INDEX IF NOT EXISTS idx_events_ts_ms ON events (ts_ms);
CREATE TABLE IF NOT EXISTS permissions (
    request_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    decision TEXT NOT NULL,
    resolved_by TEXT NOT NULL,
    client_action_id TEXT,
    resolved_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_updated_at ON sessions (updated_at_ms);
CREATE INDEX IF NOT EXISTS idx_sessions_started_at ON sessions (started_at_ms);
CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions (status);
CREATE INDEX IF NOT EXISTS idx_sessions_status_updated_at
    ON sessions (status, updated_at_ms);
CREATE INDEX IF NOT EXISTS idx_permissions_action ON permissions (client_action_id);
";

/// Columns added after the first `nexus.db` schema shipped.
///
/// Existing databases are upgraded in place by [`ensure_session_columns`], so
/// `CREATE TABLE IF NOT EXISTS` alone is never enough for old files.
const SESSION_ADDED_COLUMNS: &[(&str, &str)] = &[
    ("last_thought_preview", "TEXT"),
    ("stop_reason", "TEXT"),
    ("truncated_incomplete", "INTEGER NOT NULL DEFAULT 0"),
    ("continuation_rounds", "INTEGER NOT NULL DEFAULT 0"),
    ("auto_continue_rounds", "INTEGER NOT NULL DEFAULT 0"),
    ("auto_continue_active", "INTEGER NOT NULL DEFAULT 0"),
    ("thought_chars", "INTEGER NOT NULL DEFAULT 0"),
    ("message_chars", "INTEGER NOT NULL DEFAULT 0"),
    ("auth_enabled", "INTEGER NOT NULL DEFAULT 0"),
    ("acp_session_id", "TEXT"),
];

const UPSERT_SESSION_SQL: &str = "
INSERT INTO sessions (
    session_id, batch_id, label, status, mode, cwd, workspace_key,
    worktree_path, worktree_branch, provider, model, started_at_ms,
    updated_at_ms, ended_at_ms, duration_ms, prompt_preview, last_summary,
    last_thought_preview, stop_reason, truncated_incomplete, continuation_rounds,
    auto_continue_rounds, auto_continue_active, thought_chars, message_chars,
    auth_enabled, tool_call_count, context_tokens, context_limit, output_tokens,
    exit_reason, summary_json, acp_session_id
) VALUES (
    ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17,
    ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30, ?31, ?32,
    ?33
)
ON CONFLICT(session_id) DO UPDATE SET
    acp_session_id = excluded.acp_session_id,
    batch_id = excluded.batch_id,
    label = excluded.label,
    status = excluded.status,
    mode = excluded.mode,
    cwd = excluded.cwd,
    workspace_key = excluded.workspace_key,
    worktree_path = excluded.worktree_path,
    worktree_branch = excluded.worktree_branch,
    provider = excluded.provider,
    model = excluded.model,
    started_at_ms = excluded.started_at_ms,
    updated_at_ms = excluded.updated_at_ms,
    ended_at_ms = excluded.ended_at_ms,
    duration_ms = excluded.duration_ms,
    prompt_preview = excluded.prompt_preview,
    last_summary = excluded.last_summary,
    last_thought_preview = excluded.last_thought_preview,
    stop_reason = excluded.stop_reason,
    truncated_incomplete = excluded.truncated_incomplete,
    continuation_rounds = excluded.continuation_rounds,
    auto_continue_rounds = excluded.auto_continue_rounds,
    auto_continue_active = excluded.auto_continue_active,
    thought_chars = excluded.thought_chars,
    message_chars = excluded.message_chars,
    auth_enabled = excluded.auth_enabled,
    tool_call_count = excluded.tool_call_count,
    context_tokens = excluded.context_tokens,
    context_limit = excluded.context_limit,
    output_tokens = excluded.output_tokens,
    exit_reason = excluded.exit_reason,
    summary_json = excluded.summary_json
";

const INSERT_EVENT_SQL: &str = "
INSERT OR IGNORE INTO events (
    seq_id, ts_ms, event_type, session_id, batch_id, payload_json, search_text
) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
";

#[derive(Debug, Error)]
pub enum StorageError {
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("storage lock poisoned")]
    LockPoisoned,
    #[error("event writer unavailable")]
    EventWriterUnavailable,
    #[error("event writer failed: {0}")]
    EventWriter(String),
    #[error("invalid cursor: {0}")]
    InvalidCursor(String),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PermissionRecord {
    pub request_id: String,
    pub session_id: String,
    pub decision: String,
    pub resolved_by: String,
    pub client_action_id: Option<String>,
    pub resolved_at_ms: i64,
}

/// Read barrier for asynchronous event writers.
///
/// `EventBus` registers a weak handle so event queries can drain pending
/// writes without `storage` depending on the concrete bus type.
pub(crate) trait EventFlusher: Send + Sync {
    fn flush_events(&self) -> Result<(), StorageError>;
}

#[derive(Clone)]
pub struct Storage {
    conn: Arc<Mutex<Connection>>,
    db_path: PathBuf,
    wal_ok: bool,
    event_flusher: Arc<Mutex<Option<Weak<dyn EventFlusher>>>>,
}

impl fmt::Debug for Storage {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Storage")
            .field("db_path", &self.db_path)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct SessionCursor {
    k: String,
    d: String,
    v: Value,
    id: String,
}

impl Storage {
    pub fn open(path: &Path) -> Result<Self, StorageError> {
        let parent_dir = if path == Path::new(":memory:") {
            None
        } else {
            path.parent()
                .filter(|parent| !parent.as_os_str().is_empty())
        };
        if let Some(parent) = parent_dir {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(path)?;
        Self::from_connection(conn, path.to_path_buf())
    }

    pub fn open_in_memory() -> Result<Self, StorageError> {
        let conn = Connection::open_in_memory()?;
        Self::from_connection(conn, PathBuf::from(":memory:"))
    }

    fn from_connection(conn: Connection, db_path: PathBuf) -> Result<Self, StorageError> {
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA busy_timeout = 5000;
             PRAGMA foreign_keys = ON;",
        )?;
        conn.execute_batch(SCHEMA_SQL)?;
        ensure_session_columns(&conn)?;
        // `:memory:` databases cannot enter WAL mode, so probe once here
        // instead of contending on the global connection mutex on every
        // `/api/health` and `/api/snapshot` request.
        let wal_ok = conn
            .query_row("PRAGMA journal_mode;", [], |row| row.get::<_, String>(0))
            .map(|mode| mode.eq_ignore_ascii_case("wal"))
            .unwrap_or(false);
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
            db_path,
            wal_ok,
            event_flusher: Arc::new(Mutex::new(None)),
        })
    }

    fn lock(&self) -> Result<MutexGuard<'_, Connection>, StorageError> {
        self.conn.lock().map_err(|_| StorageError::LockPoisoned)
    }

    pub(crate) fn register_event_flusher(&self, flusher: Weak<dyn EventFlusher>) {
        let mut slot = self
            .event_flusher
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *slot = Some(flusher);
    }

    fn wait_for_event_flush(&self) {
        let flusher = {
            let slot = self
                .event_flusher
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            slot.as_ref().and_then(Weak::upgrade)
        };
        let Some(flusher) = flusher else {
            return;
        };
        if let Err(err) = flusher.flush_events() {
            tracing::warn!(error = %err, "failed to drain pending events before query");
        }
    }

    pub fn max_seq_id(&self) -> Result<u64, StorageError> {
        let conn = self.lock()?;
        let max_id: i64 =
            conn.query_row("SELECT COALESCE(MAX(seq_id), 0) FROM events", [], |row| {
                row.get(0)
            })?;
        Ok(u64::try_from(max_id).unwrap_or(0))
    }

    pub fn upsert_session(&self, summary: &SessionSummary) -> Result<(), StorageError> {
        let summary_json = serde_json::to_string(summary)?;
        let status = worker_status_as_str(summary.status);
        let mode = session_mode_as_str(summary.mode);
        let conn = self.lock()?;
        conn.execute(
            UPSERT_SESSION_SQL,
            params![
                summary.session_id,
                summary.batch_id,
                summary.label,
                status,
                mode,
                summary.cwd,
                summary.workspace_key,
                summary.worktree_path,
                summary.worktree_branch,
                summary.provider,
                summary.model,
                summary.started_at_ms,
                summary.updated_at_ms,
                summary.ended_at_ms,
                summary.duration_ms,
                summary.prompt_preview,
                summary.last_summary,
                summary.last_thought_preview,
                summary.stop_reason,
                bool_to_i64(summary.truncated_incomplete),
                i64::from(summary.continuation_rounds),
                i64::from(summary.auto_continue_rounds),
                bool_to_i64(summary.auto_continue_active),
                u64_to_i64(summary.thought_chars),
                u64_to_i64(summary.message_chars),
                bool_to_i64(summary.auth_enabled),
                i64::from(summary.tool_call_count),
                u64_to_i64(summary.context_tokens),
                u64_to_i64(summary.context_limit),
                u64_to_i64(summary.output_tokens),
                summary.exit_reason,
                summary_json,
                summary.acp_session_id,
            ],
        )?;
        Ok(())
    }

    pub fn get_session(&self, session_id: &str) -> Result<Option<SessionSummary>, StorageError> {
        let conn = self.lock()?;
        let summary_json: Option<String> = conn
            .query_row(
                "SELECT summary_json FROM sessions WHERE session_id = ?1",
                params![session_id],
                |row| row.get(0),
            )
            .optional()?;
        match summary_json {
            Some(json) => {
                let mut summary: SessionSummary = serde_json::from_str(&json)?;
                hydrate_session_summary(&conn, &mut summary)?;
                Ok(Some(summary))
            }
            None => Ok(None),
        }
    }

    pub fn upsert_batch(&self, batch: &BatchSummary) -> Result<(), StorageError> {
        let summary_json = serde_json::to_string(batch)?;
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO batches (batch_id, created_at_ms, summary_json)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(batch_id) DO UPDATE SET
                 created_at_ms = excluded.created_at_ms,
                 summary_json = excluded.summary_json",
            params![batch.batch_id, batch.created_at_ms, summary_json],
        )?;
        Ok(())
    }

    pub fn insert_event(&self, env: &WsEnvelope) -> Result<(), StorageError> {
        let prepared = prepare_event(env)?;
        let conn = self.lock()?;
        insert_prepared_event(&conn, &prepared)
    }

    /// Persist a batch of envelopes in one transaction.
    ///
    /// Used by the asynchronous event writer so a burst of publishes costs one
    /// lock acquisition and one commit instead of one per event.
    pub fn insert_events_batch(&self, events: &[WsEnvelope]) -> Result<(), StorageError> {
        if events.is_empty() {
            return Ok(());
        }
        let prepared = events
            .iter()
            .map(prepare_event)
            .collect::<Result<Vec<_>, StorageError>>()?;
        let mut conn = self.lock()?;
        let tx = conn.transaction()?;
        for prepared_event in &prepared {
            insert_prepared_event(&tx, prepared_event)?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn query_session_events(
        &self,
        session_id: &str,
        after_seq: Option<u64>,
        before_seq: Option<u64>,
        limit: usize,
    ) -> Result<Vec<WsEnvelope>, StorageError> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        self.wait_for_event_flush();
        let conn = self.lock()?;
        let mut sql = String::from(
            "SELECT seq_id, ts_ms, event_type, session_id, batch_id, payload_json
             FROM events WHERE session_id = ?",
        );
        let mut params_vec: Vec<SqlValue> = vec![SqlValue::Text(session_id.to_string())];
        if let Some(after) = after_seq {
            sql.push_str(" AND seq_id > ?");
            params_vec.push(SqlValue::Integer(u64_to_i64(after)));
        }
        if let Some(before) = before_seq {
            sql.push_str(" AND seq_id < ?");
            params_vec.push(SqlValue::Integer(u64_to_i64(before)));
        }
        // Without an `after_seq` cursor the caller asked for the newest window,
        // so read it newest-first and flip it back to ascending before returning.
        let tail_window = after_seq.is_none();
        if tail_window {
            sql.push_str(" ORDER BY seq_id DESC LIMIT ?");
        } else {
            sql.push_str(" ORDER BY seq_id ASC LIMIT ?");
        }
        params_vec.push(SqlValue::Integer(usize_to_i64(limit)));

        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt
            .query_map(params_from_iter(params_vec.iter()), read_envelope_parts)?
            .collect::<Result<Vec<_>, rusqlite::Error>>()?;
        let mut events = rows
            .into_iter()
            .map(row_parts_to_envelope)
            .collect::<Result<Vec<_>, StorageError>>()?;
        if tail_window {
            events.reverse();
        }
        Ok(events)
    }

    pub fn query_events_after(
        &self,
        after_seq: u64,
        limit: usize,
    ) -> Result<Vec<WsEnvelope>, StorageError> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        self.wait_for_event_flush();
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT seq_id, ts_ms, event_type, session_id, batch_id, payload_json
             FROM events WHERE seq_id > ?1 ORDER BY seq_id ASC LIMIT ?2",
        )?;
        let rows = stmt
            .query_map(
                params![u64_to_i64(after_seq), usize_to_i64(limit)],
                read_envelope_parts,
            )?
            .collect::<Result<Vec<_>, rusqlite::Error>>()?;
        rows.into_iter().map(row_parts_to_envelope).collect()
    }

    pub fn query_sessions(
        &self,
        query: &SessionsQuery,
    ) -> Result<(Vec<SessionSummary>, Option<String>), StorageError> {
        let statuses: Vec<WorkerStatus> = query.status.into_iter().collect();
        self.query_sessions_with_statuses(query, &statuses)
    }

    /// Typed multi-status variant of [`Storage::query_sessions`].
    ///
    /// The wire-level `SessionsQuery.status` in `models` is a single
    /// `WorkerStatus`, so callers that need comma-separated multi-select
    /// semantics can parse the CSV into typed statuses and pass them here.
    pub fn query_sessions_with_statuses(
        &self,
        query: &SessionsQuery,
        statuses: &[WorkerStatus],
    ) -> Result<(Vec<SessionSummary>, Option<String>), StorageError> {
        let sort_col = canonical_sort_column(query.sort_by.as_deref());
        let sort_dir = canonical_sort_dir(query.sort_dir.as_deref());
        let limit = query
            .limit
            .unwrap_or(DEFAULT_SESSION_LIMIT)
            .clamp(1, MAX_SESSION_LIMIT);
        let mut where_parts: Vec<String> = Vec::new();
        let mut params_vec: Vec<SqlValue> = Vec::new();

        if let Some(raw_q) = query.q.as_deref() {
            let needle = raw_q.trim();
            if !needle.is_empty() {
                let pattern = format!("%{}%", escape_like(needle));
                where_parts.push(
                    "(session_id LIKE ? ESCAPE '\\'
                        OR prompt_preview LIKE ? ESCAPE '\\'
                        OR last_summary LIKE ? ESCAPE '\\'
                        OR summary_json LIKE ? ESCAPE '\\'
                        OR cwd LIKE ? ESCAPE '\\'
                        OR EXISTS (
                            SELECT 1 FROM events e
                            WHERE e.session_id = sessions.session_id
                              AND e.search_text LIKE ? ESCAPE '\\'
                        ))"
                    .to_string(),
                );
                for _ in 0..6 {
                    params_vec.push(SqlValue::Text(pattern.clone()));
                }
            }
        }

        if !statuses.is_empty() {
            let placeholders = vec!["?"; statuses.len()].join(", ");
            where_parts.push(format!("status IN ({placeholders})"));
            for status in statuses {
                params_vec.push(SqlValue::Text(worker_status_as_str(*status).to_string()));
            }
        }

        if let Some(mode) = query.mode {
            where_parts.push("mode = ?".to_string());
            params_vec.push(SqlValue::Text(session_mode_as_str(mode).to_string()));
        }

        if let Some(batch_id) = query.batch_id.as_deref() {
            where_parts.push("batch_id = ?".to_string());
            params_vec.push(SqlValue::Text(batch_id.to_string()));
        }

        if let Some(cwd_prefix) = query.cwd.as_deref() {
            where_parts.push("cwd LIKE ? ESCAPE '\\'".to_string());
            params_vec.push(SqlValue::Text(format!("{}%", escape_like(cwd_prefix))));
        }

        let cursor_payload = match query.cursor.as_deref().map(str::trim) {
            Some(raw) if !raw.is_empty() => {
                let parsed: SessionCursor = serde_json::from_str(raw)
                    .map_err(|err| StorageError::InvalidCursor(err.to_string()))?;
                if parsed.k.as_str() != sort_col || parsed.d.as_str() != sort_dir {
                    return Err(StorageError::InvalidCursor(
                        "cursor does not match the requested sort order".to_string(),
                    ));
                }
                Some(parsed)
            }
            _ => None,
        };

        if let Some(cursor) = cursor_payload {
            let cursor_value = cursor_json_to_sql_value(sort_col, &cursor.v)?;
            let comparator = if sort_dir == "asc" { ">" } else { "<" };
            where_parts.push(format!(
                "({sort_col} {comparator} ? OR ({sort_col} = ? AND session_id {comparator} ?))"
            ));
            params_vec.push(cursor_value.clone());
            params_vec.push(cursor_value);
            params_vec.push(SqlValue::Text(cursor.id));
        }

        let mut sql = format!("SELECT summary_json, {sort_col} FROM sessions");
        if !where_parts.is_empty() {
            sql.push_str(" WHERE ");
            sql.push_str(&where_parts.join(" AND "));
        }
        sql.push_str(&format!(
            " ORDER BY {sort_col} {sort_dir}, session_id {sort_dir} LIMIT ?"
        ));
        params_vec.push(SqlValue::Integer(usize_to_i64(limit.saturating_add(1))));

        if query.q.as_deref().is_some_and(|raw| !raw.trim().is_empty()) {
            self.wait_for_event_flush();
        }
        let conn = self.lock()?;
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt
            .query_map(params_from_iter(params_vec.iter()), |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, SqlValue>(1)?))
            })?
            .collect::<Result<Vec<_>, rusqlite::Error>>()?;
        drop(stmt);

        let mut sessions: Vec<(SessionSummary, SqlValue)> = Vec::with_capacity(rows.len());
        for (summary_json, sort_value) in rows {
            let mut summary: SessionSummary = serde_json::from_str(&summary_json)?;
            hydrate_session_summary(&conn, &mut summary)?;
            sessions.push((summary, sort_value));
        }
        drop(conn);
        let has_more = sessions.len() > limit;
        if has_more {
            sessions.truncate(limit);
        }
        let next_cursor = if has_more {
            match sessions.last() {
                Some((summary, sort_value)) => {
                    let payload = SessionCursor {
                        k: sort_col.to_string(),
                        d: sort_dir.to_string(),
                        v: sql_value_to_json(sort_value),
                        id: summary.session_id.clone(),
                    };
                    Some(serde_json::to_string(&payload)?)
                }
                None => None,
            }
        } else {
            None
        };
        let summaries = sessions.into_iter().map(|(summary, _)| summary).collect();
        Ok((summaries, next_cursor))
    }

    pub fn recent_sessions(&self, limit: usize) -> Result<Vec<SessionSummary>, StorageError> {
        let query = SessionsQuery {
            limit: Some(limit),
            ..SessionsQuery::default()
        };
        self.query_sessions(&query)
            .map(|(sessions, _next_cursor)| sessions)
    }

    pub fn record_permission_resolution(
        &self,
        record: &PermissionRecord,
    ) -> Result<(), StorageError> {
        let conn = self.lock()?;
        let action_id = record
            .client_action_id
            .as_deref()
            .filter(|action_id| !action_id.is_empty());
        if let Some(action_id) = action_id {
            let existing: Option<String> = conn
                .query_row(
                    "SELECT request_id FROM permissions
                     WHERE client_action_id = ?1 LIMIT 1",
                    params![action_id],
                    |row| row.get(0),
                )
                .optional()?;
            if existing.is_some() {
                return Ok(());
            }
        }
        conn.execute(
            "INSERT OR IGNORE INTO permissions (
                request_id, session_id, decision, resolved_by, client_action_id, resolved_at_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                record.request_id,
                record.session_id,
                record.decision,
                record.resolved_by,
                record.client_action_id,
                record.resolved_at_ms,
            ],
        )?;
        Ok(())
    }

    pub fn find_permission_by_action_id(
        &self,
        client_action_id: &str,
    ) -> Result<Option<PermissionRecord>, StorageError> {
        let conn = self.lock()?;
        let record = conn
            .query_row(
                "SELECT request_id, session_id, decision, resolved_by, client_action_id, resolved_at_ms
                 FROM permissions WHERE client_action_id = ?1
                 ORDER BY resolved_at_ms ASC, request_id ASC LIMIT 1",
                params![client_action_id],
                |row| {
                    Ok(PermissionRecord {
                        request_id: row.get(0)?,
                        session_id: row.get(1)?,
                        decision: row.get(2)?,
                        resolved_by: row.get(3)?,
                        client_action_id: row.get(4)?,
                        resolved_at_ms: row.get(5)?,
                    })
                },
            )
            .optional()?;
        Ok(record)
    }

    pub fn rotate_and_prune(
        &self,
        max_bytes: u64,
        retention_days: u64,
    ) -> Result<usize, StorageError> {
        let now_ms = chrono::Utc::now().timestamp_millis();
        let retention_ms = i64::try_from(retention_days)
            .unwrap_or(i64::MAX)
            .saturating_mul(MS_PER_DAY);
        let cutoff_ms = now_ms.saturating_sub(retention_ms);
        let mut deleted = 0usize;

        {
            let conn = self.lock()?;
            let events_deleted =
                conn.execute("DELETE FROM events WHERE ts_ms < ?1", params![cutoff_ms])?;
            let sessions_deleted = conn.execute(
                "DELETE FROM sessions
                 WHERE status IN ('completed', 'error', 'cancelled')
                   AND COALESCE(ended_at_ms, updated_at_ms) < ?1",
                params![cutoff_ms],
            )?;
            deleted += events_deleted + sessions_deleted;
        }

        if self.db_size_bytes() > max_bytes {
            let conn = self.lock()?;
            let total_events: i64 =
                conn.query_row("SELECT COUNT(*) FROM events", [], |row| row.get(0))?;
            if total_events > 0 {
                let total = u64::try_from(total_events).unwrap_or(0);
                let to_delete = ((total * 20) / 100).max(1).min(total);
                let removed = conn.execute(
                    "DELETE FROM events WHERE seq_id IN (
                        SELECT seq_id FROM events ORDER BY seq_id ASC LIMIT ?1
                     )",
                    params![u64_to_i64(to_delete)],
                )?;
                deleted += removed;
            }
            conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
        }

        Ok(deleted)
    }

    pub fn db_size_bytes(&self) -> u64 {
        if self.db_path == Path::new(":memory:") {
            return 0;
        }
        let mut total = file_len(&self.db_path);
        total += file_len(&sidecar_path(&self.db_path, "-wal"));
        total += file_len(&sidecar_path(&self.db_path, "-shm"));
        total
    }

    pub fn wal_ok(&self) -> bool {
        self.wal_ok
    }
}

fn ensure_session_columns(conn: &Connection) -> Result<(), StorageError> {
    let existing = session_column_names(conn)?;
    let complete = SESSION_ADDED_COLUMNS
        .iter()
        .all(|&(name, _)| existing.iter().any(|column| column.as_str() == name));
    if complete {
        return Ok(());
    }

    // Serialize concurrent opens from multiple gateway processes: whoever wins
    // the write lock applies every ALTER, the loser re-reads table_info and
    // finds the columns already present.
    conn.execute_batch("BEGIN IMMEDIATE;")?;
    let result = migrate_session_columns(conn);
    match result {
        Ok(()) => {
            conn.execute_batch("COMMIT;")?;
            Ok(())
        }
        Err(err) => {
            let _ = conn.execute_batch("ROLLBACK;");
            Err(err)
        }
    }
}

fn session_column_names(conn: &Connection) -> Result<Vec<String>, StorageError> {
    let mut stmt = conn.prepare("PRAGMA table_info(sessions)")?;
    let columns = stmt
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<Result<Vec<_>, rusqlite::Error>>()?;
    Ok(columns)
}

fn migrate_session_columns(conn: &Connection) -> Result<(), StorageError> {
    let existing = session_column_names(conn)?;
    let mut added = false;
    for &(name, definition) in SESSION_ADDED_COLUMNS {
        if existing.iter().any(|column| column.as_str() == name) {
            continue;
        }
        conn.execute(
            &format!("ALTER TABLE sessions ADD COLUMN {name} {definition}"),
            [],
        )?;
        added = true;
    }
    if added {
        backfill_session_columns(conn)?;
    }
    Ok(())
}

fn backfill_session_columns(conn: &Connection) -> Result<(), StorageError> {
    let rows: Vec<(String, String)> = {
        let mut stmt = conn.prepare("SELECT session_id, summary_json FROM sessions")?;
        let rows = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<Result<Vec<_>, rusqlite::Error>>()?;
        rows
    };
    let mut update = conn.prepare(
        "UPDATE sessions SET last_thought_preview = ?1, stop_reason = ?2,
             truncated_incomplete = ?3, continuation_rounds = ?4,
             auto_continue_rounds = ?5, auto_continue_active = ?6,
             thought_chars = ?7, message_chars = ?8, auth_enabled = ?9,
             acp_session_id = ?10
         WHERE session_id = ?11",
    )?;
    for (session_id, summary_json) in rows {
        let Ok(summary) = serde_json::from_str::<SessionSummary>(&summary_json) else {
            continue;
        };
        update.execute(params![
            summary.last_thought_preview,
            summary.stop_reason,
            bool_to_i64(summary.truncated_incomplete),
            i64::from(summary.continuation_rounds),
            i64::from(summary.auto_continue_rounds),
            bool_to_i64(summary.auto_continue_active),
            u64_to_i64(summary.thought_chars),
            u64_to_i64(summary.message_chars),
            bool_to_i64(summary.auth_enabled),
            summary.acp_session_id,
            session_id,
        ])?;
    }
    Ok(())
}

fn hydrate_session_summary(
    conn: &Connection,
    summary: &mut SessionSummary,
) -> Result<(), StorageError> {
    if summary.status != WorkerStatus::Error {
        return Ok(());
    }
    if let Some(message) = summary.error_message.take() {
        let safe = crate::pool::sanitize_error_message(&message);
        summary.error_message = (!safe.is_empty()).then_some(safe);
    }
    if let Some(tail) = summary.stderr_tail.take() {
        summary.stderr_tail = crate::pool::sanitize_stderr_tail(&tail);
    }
    if needs_error_hydration(summary) {
        let session_id = summary.session_id.clone();
        let mut stmt = conn.prepare(
            "SELECT payload_json FROM events
             WHERE session_id = ?1 AND event_type = 'session_lifecycle'
             ORDER BY seq_id DESC LIMIT 5",
        )?;
        let payloads = stmt
            .query_map(params![session_id.as_str()], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, rusqlite::Error>>()?;
        for payload_json in payloads {
            let Ok(payload) = serde_json::from_str::<Value>(&payload_json) else {
                continue;
            };
            hydrate_error_message(summary, &payload);
            hydrate_error_code(summary, &payload);
            hydrate_stderr_tail(summary, &payload);
            if !needs_error_hydration(summary) {
                break;
            }
        }
    }

    if !has_error_text(&summary.error_message) {
        let last_summary = summary.last_summary.trim().to_string();
        if !last_summary.is_empty() {
            let safe = crate::pool::sanitize_error_message(&last_summary);
            if !safe.is_empty() {
                summary.error_message = Some(safe);
            }
        }
    }
    if !has_error_text(&summary.error_message) {
        let reason = summary.exit_reason.as_deref().unwrap_or_default();
        let safe = crate::pool::sanitize_error_message(reason);
        if !safe.is_empty() {
            summary.error_message = Some(safe);
        }
    }
    if !has_error_text(&summary.error_code) {
        summary.error_code = summary
            .exit_reason
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
    }
    Ok(())
}

fn hydrate_error_message(summary: &mut SessionSummary, payload: &Value) {
    if has_error_text(&summary.error_message) {
        return;
    }
    let Some(text) = payload_string_field(payload, &["error_message", "error"]) else {
        return;
    };
    let safe = crate::pool::sanitize_error_message(&text);
    if !safe.is_empty() {
        summary.error_message = Some(safe);
    }
}

fn hydrate_error_code(summary: &mut SessionSummary, payload: &Value) {
    if has_error_text(&summary.error_code) {
        return;
    }
    let Some(code) = payload_string_field(payload, &["error_code"]) else {
        return;
    };
    summary.error_code = Some(code);
}

fn hydrate_stderr_tail(summary: &mut SessionSummary, payload: &Value) {
    if has_error_text(&summary.stderr_tail) {
        return;
    }
    let Some(tail) = payload_string_field(payload, &["stderr_tail"]) else {
        return;
    };
    summary.stderr_tail = crate::pool::sanitize_stderr_tail(&tail);
}

fn needs_error_hydration(summary: &SessionSummary) -> bool {
    !has_error_text(&summary.error_message)
        || !has_error_text(&summary.error_code)
        || !has_error_text(&summary.stderr_tail)
}

fn has_error_text(value: &Option<String>) -> bool {
    value.as_deref().is_some_and(|text| !text.trim().is_empty())
}

fn payload_string_field(payload: &Value, keys: &[&str]) -> Option<String> {
    for key in keys {
        let Some(text) = payload.get(*key).and_then(Value::as_str) else {
            continue;
        };
        let trimmed = text.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    None
}

struct PreparedEvent<'a> {
    seq_id: i64,
    ts_ms: i64,
    event_type: &'a str,
    session_id: Option<&'a str>,
    batch_id: Option<&'a str>,
    payload_json: String,
    search_text: String,
}

fn prepare_event(env: &WsEnvelope) -> Result<PreparedEvent<'_>, StorageError> {
    let payload_json = serde_json::to_string(&env.payload)?;
    let search_text = payload_search_text(&env.payload);
    Ok(PreparedEvent {
        seq_id: u64_to_i64(env.seq_id),
        ts_ms: env.ts_ms,
        event_type: &env.event_type,
        session_id: env.session_id.as_deref(),
        batch_id: env.batch_id.as_deref(),
        payload_json,
        search_text,
    })
}

fn insert_prepared_event(conn: &Connection, event: &PreparedEvent<'_>) -> Result<(), StorageError> {
    conn.execute(
        INSERT_EVENT_SQL,
        params![
            event.seq_id,
            event.ts_ms,
            event.event_type,
            event.session_id,
            event.batch_id,
            event.payload_json,
            event.search_text,
        ],
    )?;
    Ok(())
}

fn worker_status_as_str(status: WorkerStatus) -> &'static str {
    match status {
        WorkerStatus::Idle => "idle",
        WorkerStatus::Queued => "queued",
        WorkerStatus::Thinking => "thinking",
        WorkerStatus::ToolRunning => "tool-running",
        WorkerStatus::AwaitingApproval => "awaiting-approval",
        WorkerStatus::Completed => "completed",
        WorkerStatus::Error => "error",
        WorkerStatus::Cancelled => "cancelled",
    }
}

fn session_mode_as_str(mode: SessionMode) -> &'static str {
    match mode {
        SessionMode::Sync => "sync",
        SessionMode::Batch => "batch",
    }
}

fn u64_to_i64(value: u64) -> i64 {
    i64::try_from(value).unwrap_or(i64::MAX)
}

fn usize_to_i64(value: usize) -> i64 {
    i64::try_from(value).unwrap_or(i64::MAX)
}

fn bool_to_i64(value: bool) -> i64 {
    i64::from(value)
}

fn file_len(path: &Path) -> u64 {
    std::fs::metadata(path).map(|meta| meta.len()).unwrap_or(0)
}

fn sidecar_path(base: &Path, suffix: &str) -> PathBuf {
    let mut raw = base.as_os_str().to_os_string();
    raw.push(suffix);
    PathBuf::from(raw)
}

fn escape_like(raw: &str) -> String {
    let mut escaped = String::with_capacity(raw.len() + 8);
    for ch in raw.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            escaped.push('\\');
        }
        escaped.push(ch);
    }
    escaped
}

fn canonical_sort_column(raw: Option<&str>) -> &'static str {
    let normalized = raw.unwrap_or_default().trim().to_ascii_lowercase();
    match normalized.as_str() {
        "started_at" | "started_at_ms" => "started_at_ms",
        "duration" | "duration_ms" => "duration_ms",
        "tool_call_count" | "tool_calls" => "tool_call_count",
        "context_tokens" => "context_tokens",
        "context_limit" => "context_limit",
        "output_tokens" => "output_tokens",
        "session_id" | "id" => "session_id",
        "status" => "status",
        "mode" => "mode",
        "provider" => "provider",
        "model" => "model",
        "cwd" => "cwd",
        "updated_at" | "updated_at_ms" => "updated_at_ms",
        _ => "updated_at_ms",
    }
}

fn canonical_sort_dir(raw: Option<&str>) -> &'static str {
    match raw {
        Some(value) if value.trim().eq_ignore_ascii_case("asc") => "asc",
        _ => "desc",
    }
}

fn is_text_sort_column(column: &str) -> bool {
    matches!(
        column,
        "session_id" | "status" | "mode" | "provider" | "model" | "cwd"
    )
}

fn cursor_json_to_sql_value(column: &str, value: &Value) -> Result<SqlValue, StorageError> {
    if is_text_sort_column(column) {
        match value.as_str() {
            Some(text) => Ok(SqlValue::Text(text.to_string())),
            None => Err(StorageError::InvalidCursor(format!(
                "cursor value for {column} must be a string"
            ))),
        }
    } else {
        match value.as_i64() {
            Some(number) => Ok(SqlValue::Integer(number)),
            None => Err(StorageError::InvalidCursor(format!(
                "cursor value for {column} must be an integer"
            ))),
        }
    }
}

fn sql_value_to_json(value: &SqlValue) -> Value {
    match value {
        SqlValue::Null => Value::Null,
        SqlValue::Integer(number) => Value::from(*number),
        SqlValue::Real(number) => serde_json::Number::from_f64(*number)
            .map(Value::Number)
            .unwrap_or(Value::Null),
        SqlValue::Text(text) => Value::String(text.clone()),
        SqlValue::Blob(_) => Value::Null,
    }
}

fn collect_search_text(value: &Value, out: &mut String) {
    match value {
        Value::Null => {}
        Value::Bool(flag) => {
            out.push_str(if *flag { "true" } else { "false" });
            out.push(' ');
        }
        Value::Number(number) => {
            out.push_str(&number.to_string());
            out.push(' ');
        }
        Value::String(text) => {
            out.push_str(text);
            out.push(' ');
        }
        Value::Array(items) => {
            for item in items {
                collect_search_text(item, out);
            }
        }
        Value::Object(map) => {
            for (key, child) in map {
                out.push_str(key);
                out.push(' ');
                collect_search_text(child, out);
            }
        }
    }
}

fn payload_search_text(payload: &Value) -> String {
    let mut out = String::new();
    collect_search_text(payload, &mut out);
    if out.chars().count() > MAX_SEARCH_TEXT_CHARS {
        out.chars().take(MAX_SEARCH_TEXT_CHARS).collect()
    } else {
        out
    }
}

type EnvelopeParts = (u64, i64, String, Option<String>, Option<String>, String);

fn read_envelope_parts(row: &rusqlite::Row<'_>) -> rusqlite::Result<EnvelopeParts> {
    let seq_raw: i64 = row.get(0)?;
    Ok((
        u64::try_from(seq_raw).unwrap_or(0),
        row.get(1)?,
        row.get(2)?,
        row.get(3)?,
        row.get(4)?,
        row.get(5)?,
    ))
}

fn row_parts_to_envelope(parts: EnvelopeParts) -> Result<WsEnvelope, StorageError> {
    let (seq_id, ts_ms, event_type, session_id, batch_id, payload_json) = parts;
    let payload: Value = serde_json::from_str(&payload_json)?;
    Ok(WsEnvelope {
        seq_id,
        ts_ms,
        event_type,
        session_id,
        batch_id,
        payload,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;

    fn sample_summary(session_id: &str, status: WorkerStatus) -> SessionSummary {
        SessionSummary {
            session_id: session_id.to_string(),
            acp_session_id: None,
            batch_id: None,
            label: None,
            status,
            mode: SessionMode::Sync,
            cwd: "/tmp/storage-tests".to_string(),
            workspace_key: "storage-tests".to_string(),
            worktree_path: None,
            worktree_branch: None,
            provider: "test-provider".to_string(),
            model: "test-model".to_string(),
            queue_rank: None,
            started_at_ms: 1_000,
            updated_at_ms: 2_000,
            ended_at_ms: Some(2_000),
            duration_ms: 1_000,
            prompt_preview: "test prompt".to_string(),
            last_summary: "legacy summary detail".to_string(),
            last_thought_preview: Some("test thought".to_string()),
            stop_reason: Some("end_turn".to_string()),
            truncated_incomplete: false,
            continuation_rounds: 1,
            auto_continue_rounds: 2,
            auto_continue_active: false,
            thought_chars: 11,
            message_chars: 22,
            auth_enabled: false,
            active_tool: None,
            active_turn_id: None,
            tool_call_count: 3,
            context_tokens: 10,
            context_limit: 100,
            output_tokens: 5,
            exit_reason: Some("worker_exited".to_string()),
            error_code: None,
            error_message: None,
            stderr_tail: None,
            cancelling: false,
            pending_approval_count: 0,
            pid: None,
        }
    }

    fn remove_diagnostic_keys(storage: &Storage, session_id: &str) {
        let conn = storage.lock().expect("lock storage");
        let raw: String = conn
            .query_row(
                "SELECT summary_json FROM sessions WHERE session_id = ?1",
                params![session_id],
                |row| row.get(0),
            )
            .expect("read summary_json");
        let mut summary: Value = serde_json::from_str(&raw).expect("parse summary_json");
        {
            let object = summary.as_object_mut().expect("summary object");
            object.remove("error_code");
            object.remove("error_message");
            object.remove("stderr_tail");
        }
        conn.execute(
            "UPDATE sessions SET summary_json = ?1 WHERE session_id = ?2",
            params![summary.to_string(), session_id],
        )
        .expect("rewrite legacy summary_json");
    }

    #[test]
    fn payload_search_text_includes_error_diagnostics() {
        let text = payload_search_text(&serde_json::json!({
            "error_code": "rpc_error",
            "error_message": "provider rejected request",
            "stderr_tail": "worker stack trace",
        }));
        assert!(text.contains("rpc_error"));
        assert!(text.contains("provider rejected request"));
        assert!(text.contains("worker stack trace"));
    }

    #[test]
    fn session_round_trip_persists_error_diagnostics() {
        let storage = Storage::open_in_memory().expect("open storage");
        let mut summary = sample_summary("sess-error", WorkerStatus::Error);
        summary.error_code = Some("rpc_error".to_string());
        summary.error_message = Some("worker failed: api_key=[redacted]".to_string());
        summary.stderr_tail = Some("stderr line\nsecond line".to_string());
        storage.upsert_session(&summary).expect("persist session");

        let loaded = storage
            .get_session("sess-error")
            .expect("load session")
            .expect("stored session");
        assert_eq!(loaded.error_code.as_deref(), Some("rpc_error"));
        assert_eq!(
            loaded.error_message.as_deref(),
            Some("worker failed: api_key=[redacted]")
        );
        assert_eq!(
            loaded.stderr_tail.as_deref(),
            Some("stderr line\nsecond line")
        );
    }

    #[test]
    fn extended_session_fields_round_trip_through_columns() {
        let storage = Storage::open_in_memory().expect("open storage");
        let mut summary = sample_summary("sess-extended", WorkerStatus::Completed);
        summary.last_thought_preview = Some("thinking about tests".to_string());
        summary.stop_reason = Some("end_turn".to_string());
        summary.truncated_incomplete = true;
        summary.continuation_rounds = 3;
        summary.auto_continue_rounds = 4;
        summary.auto_continue_active = true;
        summary.thought_chars = 512;
        summary.message_chars = 2_048;
        summary.auth_enabled = true;
        storage.upsert_session(&summary).expect("persist session");

        let loaded = storage
            .get_session("sess-extended")
            .expect("load session")
            .expect("stored session");
        assert_eq!(
            loaded.last_thought_preview.as_deref(),
            Some("thinking about tests")
        );
        assert_eq!(loaded.stop_reason.as_deref(), Some("end_turn"));
        assert!(loaded.truncated_incomplete);
        assert_eq!(loaded.continuation_rounds, 3);
        assert_eq!(loaded.auto_continue_rounds, 4);
        assert!(loaded.auto_continue_active);
        assert_eq!(loaded.thought_chars, 512);
        assert_eq!(loaded.message_chars, 2_048);
        assert!(loaded.auth_enabled);

        #[derive(Debug)]
        struct ExtendedRow {
            last_thought_preview: Option<String>,
            stop_reason: Option<String>,
            truncated_incomplete: i64,
            continuation_rounds: i64,
            auto_continue_rounds: i64,
            auto_continue_active: i64,
            thought_chars: i64,
            message_chars: i64,
            auth_enabled: i64,
        }

        let conn = storage.lock().expect("lock storage");
        let row = conn
            .query_row(
                "SELECT last_thought_preview, stop_reason, truncated_incomplete,
                        continuation_rounds, auto_continue_rounds, auto_continue_active,
                        thought_chars, message_chars, auth_enabled
                 FROM sessions WHERE session_id = ?1",
                params!["sess-extended"],
                |row| {
                    Ok(ExtendedRow {
                        last_thought_preview: row.get(0)?,
                        stop_reason: row.get(1)?,
                        truncated_incomplete: row.get(2)?,
                        continuation_rounds: row.get(3)?,
                        auto_continue_rounds: row.get(4)?,
                        auto_continue_active: row.get(5)?,
                        thought_chars: row.get(6)?,
                        message_chars: row.get(7)?,
                        auth_enabled: row.get(8)?,
                    })
                },
            )
            .expect("read extended columns");
        assert_eq!(
            row.last_thought_preview.as_deref(),
            Some("thinking about tests")
        );
        assert_eq!(row.stop_reason.as_deref(), Some("end_turn"));
        assert_eq!(row.truncated_incomplete, 1);
        assert_eq!(row.continuation_rounds, 3);
        assert_eq!(row.auto_continue_rounds, 4);
        assert_eq!(row.auto_continue_active, 1);
        assert_eq!(row.thought_chars, 512);
        assert_eq!(row.message_chars, 2_048);
        assert_eq!(row.auth_enabled, 1);
    }

    #[test]
    fn legacy_sessions_table_is_migrated_in_place() {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("legacy.db");
        let summary = sample_summary("sess-migrated", WorkerStatus::Completed);
        let summary_json = serde_json::to_string(&summary).expect("serialize summary");
        {
            let conn = Connection::open(&path).expect("open legacy db");
            conn.execute_batch(
                "CREATE TABLE sessions (
                    session_id TEXT PRIMARY KEY,
                    batch_id TEXT,
                    label TEXT,
                    status TEXT NOT NULL,
                    mode TEXT NOT NULL,
                    cwd TEXT NOT NULL,
                    workspace_key TEXT NOT NULL,
                    worktree_path TEXT,
                    worktree_branch TEXT,
                    provider TEXT NOT NULL,
                    model TEXT NOT NULL,
                    started_at_ms INTEGER NOT NULL,
                    updated_at_ms INTEGER NOT NULL,
                    ended_at_ms INTEGER,
                    duration_ms INTEGER NOT NULL,
                    prompt_preview TEXT NOT NULL,
                    last_summary TEXT NOT NULL,
                    tool_call_count INTEGER NOT NULL,
                    context_tokens INTEGER NOT NULL,
                    context_limit INTEGER NOT NULL,
                    output_tokens INTEGER NOT NULL,
                    exit_reason TEXT,
                    summary_json TEXT NOT NULL
                );",
            )
            .expect("create legacy schema");
            conn.execute(
                "INSERT INTO sessions (
                    session_id, batch_id, label, status, mode, cwd, workspace_key,
                    worktree_path, worktree_branch, provider, model, started_at_ms,
                    updated_at_ms, ended_at_ms, duration_ms, prompt_preview, last_summary,
                    tool_call_count, context_tokens, context_limit, output_tokens,
                    exit_reason, summary_json
                 ) VALUES (
                    ?1, NULL, NULL, ?2, ?3, ?4, ?5, NULL, NULL, ?6, ?7, ?8, ?9, ?10,
                    ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19
                 )",
                params![
                    "sess-migrated",
                    "completed",
                    "sync",
                    "/tmp/storage-tests",
                    "storage-tests",
                    "test-provider",
                    "test-model",
                    1_000_i64,
                    2_000_i64,
                    2_000_i64,
                    1_000_i64,
                    "test prompt",
                    "legacy summary detail",
                    3_i64,
                    10_i64,
                    100_i64,
                    5_i64,
                    "worker_exited",
                    summary_json,
                ],
            )
            .expect("insert legacy row");
        }

        let storage = Storage::open(&path).expect("migrate legacy db");
        assert!(
            storage.wal_ok(),
            "disk-backed storage should cache WAL mode"
        );
        {
            let conn = storage.lock().expect("lock storage");
            let mut stmt = conn
                .prepare("PRAGMA table_info(sessions)")
                .expect("prepare table_info");
            let columns = stmt
                .query_map([], |row| row.get::<_, String>(1))
                .expect("query table_info")
                .collect::<Result<Vec<_>, rusqlite::Error>>()
                .expect("collect columns");
            for (name, _) in SESSION_ADDED_COLUMNS {
                assert!(
                    columns.iter().any(|column| column.as_str() == *name),
                    "missing migrated column {name}"
                );
            }
        }

        let loaded = storage
            .get_session("sess-migrated")
            .expect("load migrated session")
            .expect("migrated row");
        assert_eq!(loaded.session_id, "sess-migrated");
        assert_eq!(loaded.last_thought_preview.as_deref(), Some("test thought"));
        assert_eq!(loaded.continuation_rounds, 1);
        assert_eq!(loaded.message_chars, 22);
        {
            let conn = storage.lock().expect("lock storage");
            let row: (Option<String>, i64, i64) = conn
                .query_row(
                    "SELECT last_thought_preview, continuation_rounds, message_chars
                     FROM sessions WHERE session_id = ?1",
                    params!["sess-migrated"],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .expect("read backfilled columns");
            assert_eq!(row.0.as_deref(), Some("test thought"));
            assert_eq!(row.1, 1);
            assert_eq!(row.2, 22);
        }
        drop(storage);

        let reopened = Storage::open(&path).expect("reopen migrated db");
        assert!(reopened.wal_ok());
        let reloaded = reopened
            .get_session("sess-migrated")
            .expect("reload migrated session")
            .expect("migrated row after reopen");
        assert_eq!(reloaded.session_id, "sess-migrated");
    }

    #[test]
    fn legacy_error_rows_hydrate_from_lifecycle_events() {
        let storage = Storage::open_in_memory().expect("open storage");
        let summary = sample_summary("sess-legacy-event", WorkerStatus::Error);
        storage
            .upsert_session(&summary)
            .expect("persist legacy session");
        storage
            .insert_event(&WsEnvelope {
                seq_id: 1,
                ts_ms: 2_000,
                event_type: "session_lifecycle".to_string(),
                session_id: Some("sess-legacy-event".to_string()),
                batch_id: None,
                payload: serde_json::json!({
                    "status": "error",
                    "error_code": "rpc_error",
                    "error_message": "legacy failure api_key=supersecret",
                    "error": "legacy failure api_key=supersecret",
                    "stderr_tail": "stderr Bearer abc123",
                }),
            })
            .expect("persist lifecycle event");
        remove_diagnostic_keys(&storage, "sess-legacy-event");

        let loaded = storage
            .get_session("sess-legacy-event")
            .expect("load session")
            .expect("stored session");
        assert_eq!(loaded.error_code.as_deref(), Some("rpc_error"));
        assert_eq!(
            loaded.error_message.as_deref(),
            Some("legacy failure api_key=[redacted]")
        );
        assert_eq!(
            loaded.stderr_tail.as_deref(),
            Some("stderr Bearer [redacted]")
        );

        let query = SessionsQuery {
            limit: Some(10),
            ..SessionsQuery::default()
        };
        let (sessions, _next_cursor) = storage.query_sessions(&query).expect("query sessions");
        let queried = sessions
            .iter()
            .find(|session| session.session_id == "sess-legacy-event")
            .expect("queried legacy session");
        assert_eq!(queried.error_code.as_deref(), Some("rpc_error"));
        assert_eq!(
            queried.error_message.as_deref(),
            Some("legacy failure api_key=[redacted]")
        );

        let recent = storage.recent_sessions(10).expect("recent sessions");
        let recent_session = recent
            .iter()
            .find(|session| session.session_id == "sess-legacy-event")
            .expect("recent legacy session");
        assert_eq!(recent_session.error_code.as_deref(), Some("rpc_error"));
    }

    #[test]
    fn legacy_error_rows_fall_back_to_summary_and_exit_reason() {
        let storage = Storage::open_in_memory().expect("open storage");
        let mut summary = sample_summary("sess-legacy-fallback", WorkerStatus::Error);
        summary.last_summary = "legacy summary fallback".to_string();
        summary.exit_reason = Some("worker_exited".to_string());
        storage
            .upsert_session(&summary)
            .expect("persist legacy session");
        remove_diagnostic_keys(&storage, "sess-legacy-fallback");

        let loaded = storage
            .get_session("sess-legacy-fallback")
            .expect("load session")
            .expect("stored session");
        assert_eq!(
            loaded.error_message.as_deref(),
            Some("legacy summary fallback")
        );
        assert_eq!(loaded.error_code.as_deref(), Some("worker_exited"));
        assert!(loaded.stderr_tail.is_none());
    }
}
