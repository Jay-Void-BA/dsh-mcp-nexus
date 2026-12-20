use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::time::Duration;

use futures_util::future::join_all;
use rand::Rng;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use thiserror::Error;
use tokio::sync::{mpsc, oneshot, watch, Notify};
use uuid::Uuid;

use crate::acp::{AcpError, AcpEvent, AcpIncoming, AcpSpawnConfig, AcpWorker};
use crate::config::{
    ApprovalPolicy, RuntimeConfig, APPROVAL_MODE_REJECT, MAX_CONCURRENCY_LIMIT, MIN_CONCURRENCY,
};
use crate::events::{EventBus, POOL_METRICS_EVENT_TYPE};
use crate::metrics::{MetricsCollector, ProcessResourceCollector};
use crate::models::{
    BatchCancelItem, BatchCancelResponse, BatchSummary, CancelResponse, ConcurrencyPatchResponse,
    ConfigPatchRequest, ConflictSeverity, GatewayMeta, HealthResponse, PendingApproval,
    PoolMetrics, ResolveApprovalResponse, SessionMode, SessionSummary, SystemSnapshot,
    WorkerStatus, WorkspaceConflict, CANCEL_STATUS_CANCELLED, CANCEL_STATUS_CANCELLING,
    HEALTH_STATUS_OK,
};
use crate::storage::{PermissionRecord, Storage, StorageError};

pub const EVENT_SESSION_LIFECYCLE: &str = "session_lifecycle";
pub const EVENT_SESSION_UPDATE: &str = "session_update";
pub const EVENT_PERMISSION_REQUESTED: &str = "permission_requested";
pub const EVENT_PERMISSION_RESOLVED: &str = "permission_resolved";
pub const EVENT_CONFLICT_UPDATE: &str = "conflict_update";

const METRICS_TICK_SECS: u64 = 1;
const UPSTREAM_PROBE_INTERVAL_SECS: u64 = 5;
const WORKER_REAPER_INTERVAL_SECS: u64 = 5;
const SQLITE_ROTATE_INTERVAL_SECS: u64 = 300;
const SHUTDOWN_CANCEL_GRACE_MS: u64 = 6_000;
const RECENT_SESSION_LIMIT: usize = crate::config::DEFAULT_RECENT_SESSION_LIMIT;
const CANCEL_REASON_USER_CANCELLED: &str = "user_cancelled";
const CANCEL_REASON_CLIENT_DISCONNECTED: &str = "client_disconnected";
const CANCEL_REASON_TIMEOUT: &str = "timeout";
const PREVIEW_CHARS: usize = 120;
const SUMMARY_TAIL_CHARS: usize = 240;
const MAX_EXPIRED_APPROVAL_IDS: usize = 4_096;
const ERROR_SUMMARY_MAX_CHARS: usize = 8_192;
const ERROR_SUMMARY_REDACTED: &str = "[redacted]";
const SECRET_TOKEN_PREFIXES: &[&str] = &["sk-", "ghp_", "github_pat_", "xoxb-", "akia"];
const EXPORTS_FILE_VERSION: u32 = 1;
const MAX_EXPORT_SESSION_ID_CHARS: usize = 128;

fn validate_safe_session_id(id: &str) -> Result<&str, String> {
    crate::security::validate_session_id(id)
}

fn validate_safe_batch_id(id: &str) -> Result<&str, String> {
    crate::security::validate_batch_id(id)
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RunTaskRequest {
    #[serde(default)]
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub worktree: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunTaskResult {
    pub session_id: String,
    pub turn_id: String,
    pub batch_id: Option<String>,
    pub status: WorkerStatus,
    pub output: String,
    pub stop_reason: Option<String>,
    pub exit_reason: Option<String>,
    pub error: Option<String>,
    #[serde(default)]
    pub error_code: Option<String>,
    #[serde(default)]
    pub stderr_tail: Option<String>,
    pub duration_ms: i64,
    pub context_tokens: u64,
    pub context_limit: u64,
    pub output_tokens: u64,
    pub worktree_path: Option<String>,
    pub worktree_branch: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SpawnBatchRequest {
    #[serde(default)]
    pub tasks: Vec<RunTaskRequest>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub batch_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SpawnBatchResponse {
    pub batch_id: String,
    pub session_ids: Vec<String>,
    pub total: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PollResponse {
    pub sessions: Vec<SessionSummary>,
    pub batches: Vec<BatchSummary>,
    pub pending_approvals: Vec<PendingApproval>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WaitAnyResponse {
    pub batch_id: Option<String>,
    pub timed_out: bool,
    pub ready: Vec<SessionSummary>,
    pub sessions: Vec<SessionSummary>,
    pub batches: Vec<BatchSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WaitAllSessionResult {
    pub session_id: String,
    pub status: WorkerStatus,
    pub output: String,
    pub turns: u32,
    pub tool_calls: u32,
    pub duration_ms: i64,
    pub exit_reason: Option<String>,
    pub error: Option<String>,
    #[serde(default)]
    pub error_code: Option<String>,
    #[serde(default)]
    pub stderr_tail: Option<String>,
    pub last_summary: String,
    pub cwd: String,
    pub provider: String,
    pub model: String,
    pub stop_reason: Option<String>,
    pub context_tokens: u64,
    pub context_limit: u64,
    pub output_tokens: u64,
    pub worktree_path: Option<String>,
    pub worktree_branch: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WaitAllResponse {
    pub batch_id: Option<String>,
    pub timed_out: bool,
    pub total: usize,
    pub completed: usize,
    pub failed: usize,
    pub cancelled: usize,
    pub running: usize,
    pub session_ids: Vec<String>,
    pub results: Vec<WaitAllSessionResult>,
    pub sessions: Vec<SessionSummary>,
    pub batches: Vec<BatchSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExportRecord {
    pub session_id: String,
    pub exported_at_ms: i64,
    #[serde(default)]
    pub endpoint: String,
}

#[derive(Debug, Error)]
pub enum ExportError {
    #[error("invalid session_id: {0}")]
    InvalidSessionId(String),
    #[error("failed to persist exports: {0}")]
    Persist(String),
}

/// Persistent export registry backing the `dsh-mcp-expose` compatible
/// single-session MCP endpoints.
///
/// Writes are serialized by a mutex and land through a UUID-suffixed temporary
/// file in the target directory, `write_all` + `sync_all`, then an atomic
/// `rename`, which removes the lost-update race of the original PID temp file.
#[derive(Clone)]
pub struct ExportRegistry {
    inner: Arc<ExportRegistryInner>,
}

struct ExportRegistryInner {
    path: PathBuf,
    state: Mutex<ExportState>,
}

#[derive(Default)]
struct ExportState {
    loaded: bool,
    load_failed: bool,
    entries: BTreeMap<String, ExportRecord>,
}

#[derive(Debug, Serialize, Deserialize)]
struct ExportFile {
    #[serde(default = "exports_file_version")]
    version: u32,
    #[serde(default)]
    exports: Vec<ExportRecord>,
}

fn exports_file_version() -> u32 {
    EXPORTS_FILE_VERSION
}

pub fn export_endpoint(session_id: &str) -> String {
    format!("/mcp/dsh/{session_id}")
}

impl ExportRegistry {
    pub fn new(path: PathBuf) -> Self {
        Self {
            inner: Arc::new(ExportRegistryInner {
                path,
                state: Mutex::new(ExportState::default()),
            }),
        }
    }

    pub fn path(&self) -> &Path {
        &self.inner.path
    }

    pub fn is_exported(&self, session_id: &str) -> bool {
        let mut state = lock_unpoison(&self.inner.state);
        self.ensure_loaded(&mut state);
        state.entries.contains_key(session_id.trim())
    }

    pub fn get(&self, session_id: &str) -> Option<ExportRecord> {
        let mut state = lock_unpoison(&self.inner.state);
        self.ensure_loaded(&mut state);
        state.entries.get(session_id.trim()).cloned()
    }

    pub fn list(&self) -> Vec<ExportRecord> {
        let mut state = lock_unpoison(&self.inner.state);
        self.ensure_loaded(&mut state);
        state.entries.values().cloned().collect()
    }

    pub fn export(&self, session_id: &str) -> Result<ExportRecord, ExportError> {
        let session_id = validate_export_session_id(session_id)?;
        let record = ExportRecord {
            session_id: session_id.clone(),
            exported_at_ms: now_ms(),
            endpoint: export_endpoint(&session_id),
        };
        let mut state = lock_unpoison(&self.inner.state);
        self.ensure_loaded(&mut state);
        if state.load_failed {
            return Err(ExportError::Persist(
                "exports registry is unreadable; refusing to overwrite it".to_string(),
            ));
        }
        let previous = state.entries.insert(session_id.clone(), record.clone());
        if let Err(err) = self.persist(&state) {
            match previous {
                Some(previous) => {
                    state.entries.insert(session_id, previous);
                }
                None => {
                    state.entries.remove(&session_id);
                }
            }
            return Err(err);
        }
        Ok(record)
    }

    pub fn revoke(&self, session_id: &str) -> Result<bool, ExportError> {
        let session_id = validate_export_session_id(session_id)?;
        let mut state = lock_unpoison(&self.inner.state);
        self.ensure_loaded(&mut state);
        if state.load_failed {
            return Err(ExportError::Persist(
                "exports registry is unreadable; refusing to overwrite it".to_string(),
            ));
        }
        let Some(removed) = state.entries.remove(&session_id) else {
            return Ok(false);
        };
        if let Err(err) = self.persist(&state) {
            state.entries.insert(session_id, removed);
            return Err(err);
        }
        Ok(true)
    }

    fn ensure_loaded(&self, state: &mut ExportState) {
        if state.loaded || state.load_failed {
            return;
        }
        let raw = match fs::read_to_string(&self.inner.path) {
            Ok(raw) => raw,
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                state.loaded = true;
                return;
            }
            Err(err) => {
                state.load_failed = true;
                tracing::warn!(
                    path = %self.inner.path.display(),
                    error = %err,
                    "failed to read exports registry; refusing to overwrite it"
                );
                return;
            }
        };
        match serde_json::from_str::<ExportFile>(&raw) {
            Ok(file) => {
                for mut record in file.exports {
                    if validate_export_session_id(&record.session_id).is_err() {
                        continue;
                    }
                    record.endpoint = export_endpoint(&record.session_id);
                    state.entries.insert(record.session_id.clone(), record);
                }
                state.loaded = true;
            }
            Err(err) => {
                state.load_failed = true;
                tracing::warn!(
                    path = %self.inner.path.display(),
                    error = %err,
                    "exports registry is not valid JSON; refusing to overwrite it"
                );
            }
        }
    }

    fn persist(&self, state: &ExportState) -> Result<(), ExportError> {
        let file = ExportFile {
            version: EXPORTS_FILE_VERSION,
            exports: state.entries.values().cloned().collect(),
        };
        let body = serde_json::to_vec_pretty(&file)
            .map_err(|err| ExportError::Persist(format!("serialize exports: {err}")))?;
        atomic_write_exports(&self.inner.path, &body).map_err(|err| {
            ExportError::Persist(format!("write {}: {err}", self.inner.path.display()))
        })
    }
}

fn validate_export_session_id(raw: &str) -> Result<String, ExportError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ExportError::InvalidSessionId(
            "session_id must not be empty".to_string(),
        ));
    }
    if trimmed.chars().count() > MAX_EXPORT_SESSION_ID_CHARS {
        return Err(ExportError::InvalidSessionId(format!(
            "session_id must be at most {MAX_EXPORT_SESSION_ID_CHARS} characters"
        )));
    }
    let valid = trimmed
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '.'));
    if !valid || trimmed == "." || trimmed == ".." {
        return Err(ExportError::InvalidSessionId(
            "session_id may only contain ASCII letters, digits, '_', '-', and '.'".to_string(),
        ));
    }
    Ok(trimmed.to_string())
}

fn atomic_write_exports(path: &Path, content: &[u8]) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let file_name = path.file_name().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "exports registry path has no file name",
        )
    })?;
    let tmp_path = path.with_file_name(format!(
        "{}.{}.tmp",
        file_name.to_string_lossy(),
        Uuid::new_v4()
    ));
    let result = write_exports_tmp(&tmp_path, path, content);
    if result.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    result
}

fn write_exports_tmp(tmp_path: &Path, target: &Path, content: &[u8]) -> io::Result<()> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(tmp_path)?;
    file.write_all(content)?;
    file.sync_all()?;
    drop(file);
    fs::rename(tmp_path, target)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApprovalDecision {
    AllowOnce,
    RejectOnce,
    Cancelled,
}

impl ApprovalDecision {
    pub fn parse_wire(value: &str) -> Option<Self> {
        match value.trim() {
            "allow_once" => Some(Self::AllowOnce),
            "reject_once" => Some(Self::RejectOnce),
            _ => None,
        }
    }

    pub fn as_wire(&self) -> &'static str {
        match self {
            Self::AllowOnce => "allow_once",
            Self::RejectOnce => "reject_once",
            Self::Cancelled => "expired_cancelled",
        }
    }
}

#[derive(Debug, Error)]
pub enum PoolError {
    #[error("invalid request: {0}")]
    InvalidRequest(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("approval expired because the session was cancelled")]
    ApprovalExpiredCancelled,
    #[error("invalid max_concurrency: {0}")]
    InvalidConcurrency(String),
    #[error("invalid configuration: {0}")]
    InvalidConfig(String),
    #[error("invalid approval policy: {0}")]
    InvalidApprovalPolicy(String),
    #[error("storage error: {0}")]
    Storage(#[from] StorageError),
    #[error("acp error: {0}")]
    Acp(#[from] AcpError),
    #[error("pool error: {0}")]
    Internal(String),
}

#[derive(Clone)]
pub struct WorkerPool {
    inner: Arc<PoolInner>,
}

struct PoolInner {
    boot_id: String,
    config: RwLock<RuntimeConfig>,
    storage: Storage,
    events: EventBus,
    metrics: MetricsCollector,
    process_collector: ProcessResourceCollector,
    gate: DynamicGate,
    session_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    sessions: RwLock<HashMap<String, Arc<SessionRuntime>>>,
    batches: RwLock<HashMap<String, Arc<BatchRuntime>>>,
    live_workers: RwLock<HashMap<String, LiveWorkerEntry>>,
    spawn_inflight: Mutex<HashMap<String, watch::Sender<bool>>>,
    worker_change_tx: watch::Sender<u64>,
    batch_notify: Notify,
    pending_approvals: Mutex<HashMap<String, PendingApprovalEntry>>,
    expired_approvals: Mutex<HashMap<String, i64>>,
    conflicts: RwLock<Vec<WorkspaceConflict>>,
    conflict_refresh_lock: Mutex<()>,
    session_results: Mutex<HashMap<String, RunTaskResult>>,
    session_turns: Mutex<HashMap<String, u32>>,
    exports: ExportRegistry,
    next_ticket: AtomicU64,
    bind_addr: RwLock<String>,
    started_at_ms: AtomicI64,
    overlay_path: RwLock<Option<PathBuf>>,
    shutdown: AtomicBool,
    background_started: AtomicBool,
}

struct SessionRuntime {
    summary: Mutex<SessionSummary>,
    cancel_tx: Mutex<Option<watch::Sender<bool>>>,
    cancel_reason: Mutex<Option<String>>,
    queue_ticket: AtomicU64,
    worktree_repo_root: Mutex<Option<PathBuf>>,
}

struct BatchRuntime {
    summary: Mutex<BatchSummary>,
}

struct LiveWorkerEntry {
    worker: Arc<AcpWorker>,
    acp_session_id: String,
    provider: String,
    model: String,
    target_cwd: PathBuf,
    in_use: AtomicBool,
    last_used_ms: AtomicU64,
}

struct PendingApprovalEntry {
    metadata: PendingApproval,
    rpc_id: Value,
    worker: Arc<AcpWorker>,
    response_tx: oneshot::Sender<ApprovalDecision>,
}

struct GateState {
    max_concurrency: usize,
    running: usize,
    queued_order: VecDeque<u64>,
}

#[derive(Debug, Clone, Copy)]
struct GateSnapshot {
    max_concurrency: usize,
    running: usize,
    draining: bool,
    draining_excess: usize,
}

struct DynamicGate {
    state: Mutex<GateState>,
    notify: Notify,
}

struct PermitGuard<'a> {
    gate: &'a DynamicGate,
}

impl Drop for PermitGuard<'_> {
    fn drop(&mut self) {
        {
            let mut state = lock_unpoison(&self.gate.state);
            state.running = state.running.saturating_sub(1);
        }
        self.gate.notify.notify_waiters();
    }
}

/// Releases a queued ticket when the waiting future is dropped before it is
/// granted a permit (client disconnect, task abort, or shutdown).
struct QueueTicketGuard<'a> {
    gate: &'a DynamicGate,
    ticket_id: u64,
    armed: bool,
}

impl Drop for QueueTicketGuard<'_> {
    fn drop(&mut self) {
        if self.armed {
            self.gate.cancel_queued(self.ticket_id);
        }
    }
}

#[derive(Debug, Clone, Copy)]
enum GateAcquireError {
    Cancelled,
}

impl DynamicGate {
    fn new(max_concurrency: usize) -> Self {
        Self {
            state: Mutex::new(GateState {
                max_concurrency,
                running: 0,
                queued_order: VecDeque::new(),
            }),
            notify: Notify::new(),
        }
    }

    fn enqueue(&self, ticket: u64) -> usize {
        let rank = {
            let mut state = lock_unpoison(&self.state);
            if !state.queued_order.contains(&ticket) {
                state.queued_order.push_back(ticket);
            }
            state
                .queued_order
                .iter()
                .position(|entry| *entry == ticket)
                .map(|index| index + 1)
                .unwrap_or(0)
        };
        self.notify.notify_waiters();
        rank
    }

    fn cancel_queued(&self, ticket: u64) -> bool {
        let removed = {
            let mut state = lock_unpoison(&self.state);
            if let Some(index) = state.queued_order.iter().position(|entry| *entry == ticket) {
                state.queued_order.remove(index);
                true
            } else {
                false
            }
        };
        if removed {
            self.notify.notify_waiters();
        }
        removed
    }

    fn queued_ranks(&self) -> HashMap<u64, usize> {
        let state = lock_unpoison(&self.state);
        state
            .queued_order
            .iter()
            .enumerate()
            .map(|(index, ticket)| (*ticket, index + 1))
            .collect()
    }

    fn queued_count(&self) -> usize {
        lock_unpoison(&self.state).queued_order.len()
    }

    fn snapshot(&self) -> GateSnapshot {
        let state = lock_unpoison(&self.state);
        let draining_excess = state.running.saturating_sub(state.max_concurrency);
        GateSnapshot {
            max_concurrency: state.max_concurrency,
            running: state.running,
            draining: draining_excess > 0,
            draining_excess,
        }
    }

    fn set_max_concurrency(&self, new_max: usize) {
        {
            let mut state = lock_unpoison(&self.state);
            state.max_concurrency = new_max;
        }
        self.notify.notify_waiters();
    }

    async fn acquire(
        &self,
        ticket: u64,
        mut cancel_rx: watch::Receiver<bool>,
    ) -> Result<PermitGuard<'_>, GateAcquireError> {
        self.enqueue(ticket);
        let mut ticket_guard = QueueTicketGuard {
            gate: self,
            ticket_id: ticket,
            armed: true,
        };
        loop {
            if *cancel_rx.borrow() {
                self.cancel_queued(ticket);
                return Err(GateAcquireError::Cancelled);
            }
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let mut granted = false;
            let mut wake_next = false;
            {
                let mut state = lock_unpoison(&self.state);
                if !state.queued_order.contains(&ticket) {
                    state.queued_order.push_back(ticket);
                }
                if state.running < state.max_concurrency
                    && state.queued_order.front() == Some(&ticket)
                {
                    state.queued_order.pop_front();
                    state.running = state.running.saturating_add(1);
                    ticket_guard.armed = false;
                    granted = true;
                    let capacity_left = state.running < state.max_concurrency;
                    let queue_pending = !state.queued_order.is_empty();
                    wake_next = capacity_left && queue_pending;
                }
            }
            // Granting a permit does not by itself wake the ticket that just
            // became the new head: parked waiters only re-check the queue when
            // the gate notifies them. Without this chained wake the next head
            // sleeps until some unrelated event (permit drop, cancel, or a
            // concurrency patch) happens to fire notify_waiters, which serialises
            // a batch that should run concurrently.
            if granted && wake_next {
                self.notify.notify_waiters();
            }
            if granted {
                return Ok(PermitGuard { gate: self });
            }
            tokio::select! {
                biased;
                _ = wait_watch_true(&mut cancel_rx) => {
                    self.cancel_queued(ticket);
                    return Err(GateAcquireError::Cancelled);
                }
                _ = &mut notified => {}
            }
        }
    }
}

#[derive(Debug, Clone, Copy)]
enum BatchFlag {
    Polling,
    Waiting,
}

struct BatchFlagGuard {
    pool: WorkerPool,
    batch_ids: Vec<String>,
    flag: BatchFlag,
}

impl BatchFlagGuard {
    fn new(pool: &WorkerPool, batch_ids: Vec<String>, flag: BatchFlag) -> Self {
        let guard = Self {
            pool: pool.clone(),
            batch_ids,
            flag,
        };
        for batch_id in &guard.batch_ids {
            guard.pool.set_batch_flag(batch_id, guard.flag, true);
        }
        guard
    }
}

impl Drop for BatchFlagGuard {
    fn drop(&mut self) {
        for batch_id in &self.batch_ids {
            self.pool.set_batch_flag(batch_id, self.flag, false);
        }
    }
}

#[derive(Debug)]
struct WorktreeInfo {
    path: PathBuf,
    branch: String,
    repo_root: PathBuf,
}

impl WorkerPool {
    pub fn new(
        config: RuntimeConfig,
        storage: Storage,
        events: EventBus,
        metrics: MetricsCollector,
    ) -> Self {
        let config = config.normalized();
        let gate = DynamicGate::new(config.max_concurrency);
        let exports = ExportRegistry::new(
            config
                .exports_path
                .clone()
                .unwrap_or_else(crate::config::default_exports_path),
        );
        let (worker_change_tx, _worker_change_rx) = watch::channel(0u64);
        Self {
            inner: Arc::new(PoolInner {
                boot_id: Uuid::new_v4().to_string(),
                config: RwLock::new(config),
                storage,
                events,
                metrics,
                process_collector: ProcessResourceCollector::new(),
                gate,
                session_locks: Mutex::new(HashMap::new()),
                sessions: RwLock::new(HashMap::new()),
                batches: RwLock::new(HashMap::new()),
                live_workers: RwLock::new(HashMap::new()),
                spawn_inflight: Mutex::new(HashMap::new()),
                worker_change_tx,
                batch_notify: Notify::new(),
                pending_approvals: Mutex::new(HashMap::new()),
                expired_approvals: Mutex::new(HashMap::new()),
                conflicts: RwLock::new(Vec::new()),
                conflict_refresh_lock: Mutex::new(()),
                session_results: Mutex::new(HashMap::new()),
                session_turns: Mutex::new(HashMap::new()),
                exports,
                next_ticket: AtomicU64::new(1),
                bind_addr: RwLock::new("127.0.0.1:3081".to_string()),
                started_at_ms: AtomicI64::new(now_ms()),
                overlay_path: RwLock::new(None),
                shutdown: AtomicBool::new(false),
                background_started: AtomicBool::new(false),
            }),
        }
    }

    pub fn boot_id(&self) -> &str {
        &self.inner.boot_id
    }

    pub fn storage(&self) -> Storage {
        self.inner.storage.clone()
    }

    pub fn events(&self) -> EventBus {
        self.inner.events.clone()
    }

    pub fn metrics(&self) -> MetricsCollector {
        self.inner.metrics.clone()
    }

    pub fn config(&self) -> RuntimeConfig {
        read_unpoison(&self.inner.config).clone()
    }

    pub fn exports(&self) -> ExportRegistry {
        self.inner.exports.clone()
    }

    pub fn session_result(&self, session_id: &str) -> Option<RunTaskResult> {
        lock_unpoison(&self.inner.session_results)
            .get(session_id)
            .cloned()
    }

    pub fn session_turn_count(&self, session_id: &str) -> u32 {
        lock_unpoison(&self.inner.session_turns)
            .get(session_id)
            .copied()
            .unwrap_or(0)
    }

    pub fn session_snapshot(&self, session_id: &str) -> Option<SessionSummary> {
        self.session_summary(session_id)
            .or_else(|| self.inner.storage.get_session(session_id).ok().flatten())
    }

    pub fn recent_sessions(&self, limit: usize) -> Vec<SessionSummary> {
        let mut sessions = self.all_session_summaries();
        self.merge_stored_recent_sessions(&mut sessions, limit);
        sessions.sort_by(|left, right| {
            right
                .updated_at_ms
                .cmp(&left.updated_at_ms)
                .then_with(|| left.session_id.cmp(&right.session_id))
        });
        sessions.truncate(limit);
        sessions
    }

    fn merge_stored_recent_sessions(&self, sessions: &mut Vec<SessionSummary>, limit: usize) {
        let stored = match self.inner.storage.recent_sessions(limit) {
            Ok(stored) => stored,
            Err(err) => {
                tracing::debug!(error = %err, "failed to load persisted recent sessions");
                return;
            }
        };
        let mut known: HashSet<String> = sessions
            .iter()
            .map(|summary| summary.session_id.clone())
            .collect();
        for summary in stored {
            if !summary.status.is_terminal() {
                continue;
            }
            if known.insert(summary.session_id.clone()) {
                sessions.push(summary);
            }
        }
    }

    pub fn set_bind_addr(&self, bind_addr: impl Into<String>) {
        *write_unpoison(&self.inner.bind_addr) = bind_addr.into();
    }

    pub fn with_bind_addr(self, bind_addr: impl Into<String>) -> Self {
        self.set_bind_addr(bind_addr);
        self
    }

    pub fn set_overlay_path(&self, overlay_path: Option<PathBuf>) {
        *write_unpoison(&self.inner.overlay_path) = overlay_path;
    }

    pub fn with_overlay_path(self, overlay_path: Option<PathBuf>) -> Self {
        self.set_overlay_path(overlay_path);
        self
    }

    pub fn with_started_at_ms(self, started_at_ms: i64) -> Self {
        self.inner
            .started_at_ms
            .store(started_at_ms, Ordering::SeqCst);
        self
    }

    pub fn update_concurrency(
        &self,
        new_max: usize,
    ) -> Result<ConcurrencyPatchResponse, PoolError> {
        if !(MIN_CONCURRENCY..=MAX_CONCURRENCY_LIMIT).contains(&new_max) {
            return Err(PoolError::InvalidConcurrency(format!(
                "max_concurrency must be within {MIN_CONCURRENCY}..={MAX_CONCURRENCY_LIMIT}"
            )));
        }
        let mut config_guard = write_unpoison(&self.inner.config);
        let mut candidate = config_guard.clone();
        candidate.max_concurrency = new_max;
        let normalized = candidate.normalized();
        *config_guard = normalized;
        drop(config_guard);
        self.inner.gate.set_max_concurrency(new_max);
        let snapshot = self.inner.gate.snapshot();
        Ok(ConcurrencyPatchResponse {
            max_concurrency: snapshot.max_concurrency,
            running: snapshot.running,
            draining: snapshot.draining,
        })
    }

    pub fn update_config(&self, patch: ConfigPatchRequest) -> Result<RuntimeConfig, PoolError> {
        let mut config_guard = write_unpoison(&self.inner.config);
        let mut candidate = config_guard.clone();
        if let Some(value) = patch.max_concurrency {
            candidate.max_concurrency = value;
        }
        if let Some(value) = patch.default_timeout_ms {
            candidate.default_timeout_ms = value;
        }
        if let Some(value) = patch.max_timeout_ms {
            candidate.max_timeout_ms = value;
        }
        if let Some(value) = patch.spawn_jitter_ms {
            candidate.spawn_jitter_ms = value;
        }
        if let Some(value) = patch.idle_ttl_secs {
            candidate.idle_ttl_secs = value;
        }
        if let Some(value) = patch.max_live_workers {
            candidate.max_live_workers = value;
        }
        if let Some(value) = patch.upstream_url {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                return Err(PoolError::InvalidConfig(
                    "upstream_url must not be empty".to_string(),
                ));
            }
            candidate.upstream_url = trimmed.to_string();
        }
        if let Some(value) = patch.dsh_bin {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                return Err(PoolError::InvalidConfig(
                    "dsh_bin must not be empty".to_string(),
                ));
            }
            candidate.dsh_bin = trimmed.to_string();
        }
        if let Some(value) = patch.sqlite_max_mb {
            candidate.sqlite_max_mb = value;
        }
        if let Some(value) = patch.sqlite_retention_days {
            candidate.sqlite_retention_days = value;
        }
        if let Some(value) = patch.approval_policy {
            candidate.approval_policy = value;
        }
        if let Some(value) = patch.default_provider {
            candidate.default_provider = value.trim().to_string();
        }
        if let Some(value) = patch.default_model {
            candidate.default_model = value.trim().to_string();
        }
        candidate.validate().map_err(PoolError::InvalidConfig)?;
        let normalized = candidate.normalized();
        *config_guard = normalized.clone();
        drop(config_guard);
        self.inner
            .gate
            .set_max_concurrency(normalized.max_concurrency);
        Ok(normalized)
    }

    pub fn update_approval_policy(
        &self,
        policy: ApprovalPolicy,
    ) -> Result<ApprovalPolicy, PoolError> {
        if !ApprovalPolicy::is_valid_mode(&policy.default_mode) {
            return Err(PoolError::InvalidApprovalPolicy(format!(
                "approval default_mode must be 'ask' or 'reject', got '{}'",
                policy.default_mode
            )));
        }
        let mut config_guard = write_unpoison(&self.inner.config);
        config_guard.approval_policy = policy.clone();
        Ok(policy)
    }

    pub fn snapshot(&self) -> SystemSnapshot {
        let config = self.config();
        let mut active = Vec::new();
        let mut queued = Vec::new();
        let mut recent = Vec::new();
        for runtime in self.all_session_runtimes() {
            let summary = lock_unpoison(&runtime.summary).clone();
            if summary.status.is_active() {
                active.push(summary);
            } else if summary.status == WorkerStatus::Queued {
                queued.push(summary);
            } else {
                recent.push(summary);
            }
        }
        active.sort_by(|left, right| {
            left.started_at_ms
                .cmp(&right.started_at_ms)
                .then_with(|| left.session_id.cmp(&right.session_id))
        });
        queued.sort_by(|left, right| {
            left.queue_rank
                .unwrap_or(usize::MAX)
                .cmp(&right.queue_rank.unwrap_or(usize::MAX))
                .then_with(|| left.started_at_ms.cmp(&right.started_at_ms))
                .then_with(|| left.session_id.cmp(&right.session_id))
        });
        self.merge_stored_recent_sessions(&mut recent, RECENT_SESSION_LIMIT);
        recent.sort_by(|left, right| {
            right
                .updated_at_ms
                .cmp(&left.updated_at_ms)
                .then_with(|| left.session_id.cmp(&right.session_id))
        });
        recent.truncate(RECENT_SESSION_LIMIT);

        let mut batches = self.all_batch_snapshots();
        batches.sort_by(|left, right| {
            right
                .created_at_ms
                .cmp(&left.created_at_ms)
                .then_with(|| left.batch_id.cmp(&right.batch_id))
        });

        let mut pending_approvals: Vec<PendingApproval> = {
            let pending = lock_unpoison(&self.inner.pending_approvals);
            pending
                .values()
                .map(|entry| entry.metadata.clone())
                .collect()
        };
        pending_approvals.sort_by(|left, right| {
            right
                .created_at_ms
                .cmp(&left.created_at_ms)
                .then_with(|| left.request_id.cmp(&right.request_id))
        });

        let conflicts = read_unpoison(&self.inner.conflicts).clone();
        let gateway_meta = GatewayMeta {
            boot_id: self.inner.boot_id.clone(),
            server: env!("CARGO_PKG_NAME").to_string(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            bind_addr: read_unpoison(&self.inner.bind_addr).clone(),
            pid: std::process::id(),
            started_at_ms: self.inner.started_at_ms.load(Ordering::SeqCst),
            default_provider: config.default_provider.clone(),
            default_model: config.default_model.clone(),
            default_timeout_ms: config.default_timeout_ms,
            max_timeout_ms: config.max_timeout_ms,
            sqlite_wal_ok: self.inner.storage.wal_ok(),
            sqlite_size_bytes: self.inner.storage.db_size_bytes(),
            dsh_bin: config.dsh_bin.clone(),
        };
        SystemSnapshot {
            boot_id: self.inner.boot_id.clone(),
            snapshot_seq: self.inner.events.latest_seq(),
            metrics_history_60s: self.inner.metrics.history_60s(),
            config,
            sessions_active: active,
            sessions_queued: queued,
            sessions_recent: recent,
            batches,
            pending_approvals,
            conflicts,
            gateway_meta,
        }
    }

    pub fn health(&self) -> HealthResponse {
        let summaries: Vec<SessionSummary> = self
            .all_session_runtimes()
            .into_iter()
            .map(|runtime| lock_unpoison(&runtime.summary).clone())
            .collect();
        let active_sessions = summaries
            .iter()
            .filter(|summary| summary.status.is_active())
            .count();
        let queued_sessions = summaries
            .iter()
            .filter(|summary| summary.status == WorkerStatus::Queued)
            .count();
        let pending_approvals = lock_unpoison(&self.inner.pending_approvals).len();
        let started_at_ms = self.inner.started_at_ms.load(Ordering::SeqCst);
        let now = now_ms();
        HealthResponse {
            boot_id: self.inner.boot_id.clone(),
            status: HEALTH_STATUS_OK.to_string(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            pid: std::process::id(),
            started_at_ms,
            uptime_ms: now.saturating_sub(started_at_ms).max(0),
            draining: self.inner.gate.snapshot().draining,
            active_sessions,
            queued_sessions,
            pending_approvals,
            sqlite_wal_ok: self.inner.storage.wal_ok(),
            upstream_healthy: self.inner.metrics.upstream_stats().healthy,
        }
    }
}

impl WorkerPool {
    pub async fn run_sync(
        &self,
        req: RunTaskRequest,
        cancel_rx: watch::Receiver<bool>,
    ) -> Result<RunTaskResult, PoolError> {
        if req.prompt.trim().is_empty() {
            return Err(PoolError::InvalidRequest(
                "prompt must not be empty".to_string(),
            ));
        }
        let cwd = resolve_cwd(req.cwd.as_deref())?;
        let cfg = self.config();
        if let Some(raw_session_id) = req.session_id.as_deref().map(str::trim) {
            if !raw_session_id.is_empty() && validate_safe_session_id(raw_session_id).is_err() {
                return Err(PoolError::InvalidRequest(
                    "session_id must be a safe identifier".to_string(),
                ));
            }
        }
        let provider = effective_value(req.provider.as_deref(), &cfg.default_provider);
        let model = effective_value(req.model.as_deref(), &cfg.default_model);
        let session_id = match req
            .session_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            Some(value) => value.to_string(),
            None => allocate_session_id(),
        };

        let session_lock = self.session_lock(&session_id);
        let mut lock_cancel = cancel_rx.clone();
        let session_guard = tokio::select! {
            guard = session_lock.lock() => guard,
            _ = wait_watch_true(&mut lock_cancel) => {
                let turn_id = Uuid::new_v4().to_string();
                return Ok(self.build_run_result(
                    &session_id,
                    &turn_id,
                    None,
                    WorkerStatus::Cancelled,
                    String::new(),
                    None,
                    None,
                    Some("cancelled_before_start".to_string()),
                ));
            }
        };
        let _session_guard = session_guard;
        let turn_id = Uuid::new_v4().to_string();
        let (runtime, internal_cancel_rx, ticket, resuming) =
            self.prepare_sync_runtime(&session_id, &req, &cwd, &provider, &model);
        let bridge_tx = {
            let guard = lock_unpoison(&runtime.cancel_tx);
            guard.clone()
        };
        let mut bridge_handle = None;
        if let Some(target_tx) = bridge_tx {
            if *cancel_rx.borrow() {
                self.apply_client_disconnect(&session_id);
                let _ = target_tx.send_replace(true);
            } else {
                bridge_handle = Some(self.spawn_cancel_bridge(&session_id, cancel_rx, target_tx));
            }
        }
        let mut bridge_guard = RunSyncBridgeGuard {
            handle: bridge_handle.take(),
            runtime,
            pool: self.clone(),
            session_id: session_id.clone(),
            armed: true,
        };
        let result = self
            .execute_session_turn(
                &session_id,
                &req,
                &turn_id,
                &cwd,
                ticket,
                internal_cancel_rx,
                resuming,
            )
            .await;
        bridge_guard.armed = false;
        if let Some(handle) = bridge_guard.handle.take() {
            handle.abort();
        }
        self.store_session_result(&session_id, &result);
        self.inner.batch_notify.notify_waiters();
        Ok(result)
    }

    pub fn spawn_batch(&self, req: SpawnBatchRequest) -> Result<SpawnBatchResponse, PoolError> {
        if req.tasks.is_empty() {
            return Err(PoolError::InvalidRequest(
                "batch must contain at least one task".to_string(),
            ));
        }
        if req.tasks.len() > crate::models::MAX_BATCH_TASKS {
            return Err(PoolError::InvalidRequest(format!(
                "batch must contain at most {} tasks",
                crate::models::MAX_BATCH_TASKS
            )));
        }
        let cfg = self.config();
        let batch_id = match req
            .batch_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            Some(value) => {
                if validate_safe_batch_id(value).is_err() {
                    return Err(PoolError::InvalidRequest(
                        "batch_id must be a safe identifier".to_string(),
                    ));
                }
                value.to_string()
            }
            None => allocate_batch_id(),
        };
        if self.batch_runtime(&batch_id).is_some() {
            return Err(PoolError::InvalidRequest(format!(
                "batch_id already exists: {batch_id}"
            )));
        }
        let created_at_ms = now_ms();
        type PreparedBatchTask = (
            RunTaskRequest,
            String,
            Arc<SessionRuntime>,
            watch::Receiver<bool>,
            u64,
            PathBuf,
        );

        // Validate the whole batch before any ticket is enqueued, so a failed
        // task can never leave orphaned tickets that block the global queue.
        let mut validated: Vec<(RunTaskRequest, PathBuf)> = Vec::with_capacity(req.tasks.len());
        for task in req.tasks {
            if task.prompt.trim().is_empty() {
                return Err(PoolError::InvalidRequest(
                    "batch task prompt must not be empty".to_string(),
                ));
            }
            if let Some(raw_session_id) = task.session_id.as_deref().map(str::trim) {
                if !raw_session_id.is_empty() && validate_safe_session_id(raw_session_id).is_err() {
                    return Err(PoolError::InvalidRequest(
                        "batch task session_id must be a safe identifier".to_string(),
                    ));
                }
            }
            let cwd = resolve_cwd(task.cwd.as_deref())?;
            validated.push((task, cwd));
        }

        let mut prepared: Vec<PreparedBatchTask> = Vec::with_capacity(validated.len());
        let mut session_ids: Vec<String> = Vec::with_capacity(validated.len());

        for (mut task, cwd) in validated {
            let provider = effective_value(task.provider.as_deref(), &cfg.default_provider);
            let model = effective_value(task.model.as_deref(), &cfg.default_model);
            let session_id = loop {
                let candidate = allocate_session_id();
                if self.session_runtime(&candidate).is_none() {
                    break candidate;
                }
            };
            task.session_id = Some(session_id.clone());
            let ticket = self.inner.next_ticket.fetch_add(1, Ordering::SeqCst);
            let rank = self.inner.gate.enqueue(ticket);
            let (cancel_tx, cancel_rx) = watch::channel(false);
            let workspace_key = workspace_key_for(&cwd);
            let mut summary = build_initial_summary(
                session_id.clone(),
                Some(batch_id.clone()),
                SessionMode::Batch,
                &cwd,
                &workspace_key,
                &provider,
                &model,
                &task.prompt,
                created_at_ms,
            );
            summary.auth_enabled = cfg.auth_token.is_some();
            summary.queue_rank = Some(rank);
            let runtime = Arc::new(SessionRuntime {
                summary: Mutex::new(summary),
                cancel_tx: Mutex::new(Some(cancel_tx)),
                cancel_reason: Mutex::new(None),
                queue_ticket: AtomicU64::new(ticket),
                worktree_repo_root: Mutex::new(None),
            });
            self.insert_runtime(&session_id, runtime.clone());
            session_ids.push(session_id.clone());
            prepared.push((task, session_id, runtime, cancel_rx, ticket, cwd));
        }

        let total = session_ids.len();
        let batch_summary = BatchSummary {
            batch_id: batch_id.clone(),
            total,
            completed: 0,
            running: 0,
            queued: total,
            awaiting_approval: 0,
            failed: 0,
            cancelled: 0,
            session_ids: session_ids.clone(),
            created_at_ms,
            polling: false,
            waiting: false,
        };
        {
            let mut batches = write_unpoison(&self.inner.batches);
            batches.insert(
                batch_id.clone(),
                Arc::new(BatchRuntime {
                    summary: Mutex::new(batch_summary.clone()),
                }),
            );
        }
        if let Err(err) = self.inner.storage.upsert_batch(&batch_summary) {
            tracing::warn!(
                batch_id = %batch_id,
                error = %err,
                "failed to persist new batch summary"
            );
        }
        for (_, _, runtime, _, _, _) in &prepared {
            let summary = lock_unpoison(&runtime.summary).clone();
            self.save_and_emit(&summary);
        }
        for (task, session_id, _runtime, cancel_rx, ticket, cwd) in prepared {
            let pool = self.clone();
            let batch_id_for_task = batch_id.clone();
            tokio::spawn(async move {
                let session_lock = pool.session_lock(&session_id);
                let _guard = session_lock.lock().await;
                let turn_id = Uuid::new_v4().to_string();
                let result = pool
                    .execute_session_turn(
                        &session_id,
                        &task,
                        &turn_id,
                        &cwd,
                        ticket,
                        cancel_rx,
                        false,
                    )
                    .await;
                if result.status == WorkerStatus::Error {
                    tracing::debug!(
                        session_id = %session_id,
                        batch_id = %batch_id_for_task,
                        "batch task finished with error"
                    );
                }
                pool.store_session_result(&session_id, &result);
                pool.inner.batch_notify.notify_waiters();
            });
        }
        Ok(SpawnBatchResponse {
            batch_id,
            session_ids,
            total,
        })
    }

    pub fn poll_tasks(&self, batch_id: Option<&str>, session_ids: &[String]) -> PollResponse {
        let target_ids = self.resolve_target_ids(batch_id, session_ids, true);
        let batch_ids = self.collect_batch_ids(batch_id, &target_ids);
        let _flag_guard = BatchFlagGuard::new(self, batch_ids.clone(), BatchFlag::Polling);

        let mut sessions: Vec<SessionSummary> = target_ids
            .iter()
            .filter_map(|session_id| self.session_summary(session_id))
            .collect();
        sessions.sort_by(|left, right| {
            right
                .updated_at_ms
                .cmp(&left.updated_at_ms)
                .then_with(|| left.session_id.cmp(&right.session_id))
        });

        let mut batches = self.batch_snapshots_for_ids(&batch_ids);
        batches.sort_by(|left, right| {
            right
                .created_at_ms
                .cmp(&left.created_at_ms)
                .then_with(|| left.batch_id.cmp(&right.batch_id))
        });

        let target_set: HashSet<&str> = target_ids.iter().map(String::as_str).collect();
        let mut pending_approvals: Vec<PendingApproval> = {
            let pending = lock_unpoison(&self.inner.pending_approvals);
            pending
                .values()
                .filter(|entry| target_set.contains(entry.metadata.session_id.as_str()))
                .map(|entry| entry.metadata.clone())
                .collect()
        };
        pending_approvals.sort_by(|left, right| {
            right
                .created_at_ms
                .cmp(&left.created_at_ms)
                .then_with(|| left.request_id.cmp(&right.request_id))
        });

        PollResponse {
            sessions,
            batches,
            pending_approvals,
        }
    }

    pub async fn wait_any(
        &self,
        batch_id: Option<&str>,
        session_ids: &[String],
        timeout_ms: Option<u64>,
    ) -> Result<WaitAnyResponse, PoolError> {
        if let Some(selector) = batch_id.map(str::trim).filter(|value| !value.is_empty()) {
            if self.batch_runtime(selector).is_none() {
                return Err(PoolError::NotFound(format!("batch not found: {selector}")));
            }
        }
        let target_ids = self.resolve_target_ids(batch_id, session_ids, false);
        if target_ids.is_empty() {
            return Err(PoolError::InvalidRequest(
                "wait_any requires batch_id or session_ids".to_string(),
            ));
        }
        let existing_targets = target_ids
            .iter()
            .filter(|session_id| self.session_runtime(session_id).is_some())
            .count();
        if existing_targets == 0 {
            return Err(PoolError::NotFound(
                "no matching sessions were found".to_string(),
            ));
        }
        let batch_ids = self.collect_batch_ids(batch_id, &target_ids);
        let _flag_guard = BatchFlagGuard::new(self, batch_ids.clone(), BatchFlag::Waiting);
        let cfg = self.config();
        let wait_ms = timeout_ms
            .unwrap_or(cfg.default_timeout_ms)
            .clamp(1, cfg.max_timeout_ms.max(1));
        let deadline = tokio::time::Instant::now() + Duration::from_millis(wait_ms);

        loop {
            let notified = self.inner.batch_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();

            let sessions = self.snapshots_for_ids(&target_ids);
            let ready = ready_sessions(&sessions);
            if !ready.is_empty() {
                return Ok(WaitAnyResponse {
                    batch_id: batch_id.map(str::to_string),
                    timed_out: false,
                    ready,
                    sessions,
                    batches: self.batch_snapshots_for_ids(&batch_ids),
                });
            }
            if tokio::time::Instant::now() >= deadline {
                return Ok(WaitAnyResponse {
                    batch_id: batch_id.map(str::to_string),
                    timed_out: true,
                    ready: Vec::new(),
                    sessions,
                    batches: self.batch_snapshots_for_ids(&batch_ids),
                });
            }
            tokio::select! {
                _ = &mut notified => {}
                _ = tokio::time::sleep_until(deadline) => {
                    let sessions = self.snapshots_for_ids(&target_ids);
                    let ready = ready_sessions(&sessions);
                    let timed_out = ready.is_empty();
                    return Ok(WaitAnyResponse {
                        batch_id: batch_id.map(str::to_string),
                        timed_out,
                        ready,
                        sessions,
                        batches: self.batch_snapshots_for_ids(&batch_ids),
                    });
                }
            }
        }
    }

    pub async fn wait_all(
        &self,
        batch_id: Option<&str>,
        session_ids: &[String],
        timeout_ms: Option<u64>,
    ) -> Result<WaitAllResponse, PoolError> {
        let selector = batch_id.map(str::trim).filter(|value| !value.is_empty());
        if let Some(selector) = selector {
            if self.batch_runtime(selector).is_none() {
                return Err(PoolError::NotFound(format!("batch not found: {selector}")));
            }
        }
        let target_ids = self.resolve_target_ids(batch_id, session_ids, false);
        if target_ids.is_empty() {
            return Err(PoolError::InvalidRequest(
                "wait_all requires batch_id or session_ids".to_string(),
            ));
        }
        let existing_targets = target_ids
            .iter()
            .filter(|session_id| self.session_runtime(session_id).is_some())
            .count();
        if existing_targets == 0 {
            return Err(PoolError::NotFound(
                "no matching sessions were found".to_string(),
            ));
        }
        let batch_ids = self.collect_batch_ids(batch_id, &target_ids);
        let _flag_guard = BatchFlagGuard::new(self, batch_ids.clone(), BatchFlag::Waiting);
        let cfg = self.config();
        let wait_ms = timeout_ms
            .unwrap_or(cfg.default_timeout_ms)
            .clamp(1, cfg.max_timeout_ms.max(1));
        let deadline = tokio::time::Instant::now() + Duration::from_millis(wait_ms);

        loop {
            let notified = self.inner.batch_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();

            if self.wait_all_ready(&target_ids) {
                return Ok(self.build_wait_all_response(batch_id, &target_ids, &batch_ids, false));
            }
            if tokio::time::Instant::now() >= deadline {
                return Ok(self.build_wait_all_response(batch_id, &target_ids, &batch_ids, true));
            }
            tokio::select! {
                _ = &mut notified => {}
                _ = tokio::time::sleep_until(deadline) => {
                    let timed_out = !self.wait_all_ready(&target_ids);
                    return Ok(self.build_wait_all_response(
                        batch_id,
                        &target_ids,
                        &batch_ids,
                        timed_out,
                    ));
                }
            }
        }
    }

    fn wait_all_ready(&self, target_ids: &[String]) -> bool {
        target_ids
            .iter()
            .all(|session_id| match self.session_summary(session_id) {
                Some(summary) => {
                    summary.status.is_terminal() && self.session_result(session_id).is_some()
                }
                None => true,
            })
    }

    fn build_wait_all_response(
        &self,
        batch_id: Option<&str>,
        target_ids: &[String],
        batch_ids: &[String],
        timed_out: bool,
    ) -> WaitAllResponse {
        let sessions = self.snapshots_for_ids(target_ids);
        let results: Vec<WaitAllSessionResult> = target_ids
            .iter()
            .map(|session_id| self.wait_all_session_result(session_id))
            .collect();
        let mut completed = 0usize;
        let mut failed = 0usize;
        let mut cancelled = 0usize;
        let mut running = 0usize;
        for result in &results {
            match result.status {
                WorkerStatus::Completed => completed += 1,
                WorkerStatus::Error => failed += 1,
                WorkerStatus::Cancelled => cancelled += 1,
                _ => running += 1,
            }
        }
        WaitAllResponse {
            batch_id: batch_id.map(str::to_string),
            timed_out,
            total: results.len(),
            completed,
            failed,
            cancelled,
            running,
            session_ids: target_ids.to_vec(),
            results,
            sessions,
            batches: self.batch_snapshots_for_ids(batch_ids),
        }
    }

    fn wait_all_session_result(&self, session_id: &str) -> WaitAllSessionResult {
        let summary = self.session_summary(session_id);
        let cached = self.session_result(session_id);
        let Some(summary) = summary else {
            return WaitAllSessionResult {
                session_id: session_id.to_string(),
                status: WorkerStatus::Error,
                output: String::new(),
                turns: 0,
                tool_calls: 0,
                duration_ms: 0,
                exit_reason: None,
                error: Some("session not found".to_string()),
                error_code: Some("session_not_found".to_string()),
                stderr_tail: None,
                last_summary: String::new(),
                cwd: String::new(),
                provider: String::new(),
                model: String::new(),
                stop_reason: None,
                context_tokens: 0,
                context_limit: 0,
                output_tokens: 0,
                worktree_path: None,
                worktree_branch: None,
            };
        };
        let output = cached
            .as_ref()
            .map(|result| result.output.clone())
            .unwrap_or_default();
        let stop_reason = cached
            .as_ref()
            .and_then(|result| result.stop_reason.clone());
        let error = cached
            .as_ref()
            .and_then(|result| result.error.clone())
            .or(summary.error_message);
        let error_code = match summary.error_code {
            Some(code) => Some(code),
            None => summary.exit_reason.clone(),
        };
        let stderr_tail = summary.stderr_tail;
        let exit_reason = summary.exit_reason.clone().or_else(|| {
            cached
                .as_ref()
                .and_then(|result| result.exit_reason.clone())
        });
        WaitAllSessionResult {
            session_id: summary.session_id,
            status: summary.status,
            output,
            turns: self.session_turn_count(session_id),
            tool_calls: summary.tool_call_count,
            duration_ms: summary.duration_ms,
            exit_reason,
            error,
            error_code,
            stderr_tail,
            last_summary: summary.last_summary,
            cwd: summary.cwd,
            provider: summary.provider,
            model: summary.model,
            stop_reason,
            context_tokens: summary.context_tokens,
            context_limit: summary.context_limit,
            output_tokens: summary.output_tokens,
            worktree_path: summary.worktree_path,
            worktree_branch: summary.worktree_branch,
        }
    }

    pub fn cancel_session(&self, session_id: &str, reason: Option<&str>) -> CancelResponse {
        let Some(runtime) = self.session_runtime(session_id) else {
            return CancelResponse {
                session_id: session_id.to_string(),
                status: CANCEL_STATUS_CANCELLED.to_string(),
            };
        };
        let current_status = lock_unpoison(&runtime.summary).status;
        if current_status.is_terminal() {
            return CancelResponse {
                session_id: session_id.to_string(),
                status: CANCEL_STATUS_CANCELLED.to_string(),
            };
        }

        let now = now_ms();
        let trimmed_reason = reason
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        {
            let mut cancel_reason = lock_unpoison(&runtime.cancel_reason);
            match trimmed_reason {
                Some(text) => *cancel_reason = Some(text),
                None => {
                    if cancel_reason.is_none() {
                        *cancel_reason = Some(CANCEL_REASON_USER_CANCELLED.to_string());
                    }
                }
            }
        }
        // Mark the turn as cancelling before expiring approvals, then release any
        // approval that is blocking the ACP worker before the cancel notification
        // races it, so DSH can acknowledge and persist turn_end.
        let _ = self.update_session(session_id, true, true, |summary| {
            summary.cancelling = true;
            summary.updated_at_ms = now;
            summary.duration_ms = now.saturating_sub(summary.started_at_ms).max(0);
        });
        let _ = self.expire_session_approvals(session_id, "session_cancel");
        {
            let cancel_tx = lock_unpoison(&runtime.cancel_tx);
            if let Some(sender) = cancel_tx.as_ref() {
                let _ = sender.send_replace(true);
            }
        }
        CancelResponse {
            session_id: session_id.to_string(),
            status: CANCEL_STATUS_CANCELLING.to_string(),
        }
    }

    pub fn cancel_batch(
        &self,
        batch_id: Option<&str>,
        session_ids: &[String],
    ) -> BatchCancelResponse {
        let mut ordered_ids: Vec<String> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        if let Some(selector) = batch_id.map(str::trim).filter(|value| !value.is_empty()) {
            if let Some(runtime) = self.batch_runtime(selector) {
                let ids = lock_unpoison(&runtime.summary).session_ids.clone();
                for session_id in ids {
                    if seen.insert(session_id.clone()) {
                        ordered_ids.push(session_id);
                    }
                }
            }
        }
        for session_id in session_ids {
            let trimmed = session_id.trim();
            if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
                ordered_ids.push(trimmed.to_string());
            }
        }

        let items = ordered_ids
            .into_iter()
            .map(|session_id| {
                let response = self.cancel_session(&session_id, Some("batch_cancel"));
                BatchCancelItem {
                    session_id,
                    status: response.status,
                    error: None,
                }
            })
            .collect();
        BatchCancelResponse { items }
    }

    fn prepare_sync_runtime(
        &self,
        session_id: &str,
        req: &RunTaskRequest,
        cwd: &Path,
        provider: &str,
        model: &str,
    ) -> (Arc<SessionRuntime>, watch::Receiver<bool>, u64, bool) {
        let now = now_ms();
        let workspace_key = workspace_key_for(cwd);
        let existing = self.session_runtime(session_id);
        let mut resuming = existing.is_some();
        let mut cold_acp_session_id: Option<String> = None;
        if existing.is_none() {
            match self.inner.storage.get_session(session_id) {
                Ok(Some(previous)) => {
                    resuming = true;
                    cold_acp_session_id = previous.acp_session_id.clone();
                }
                Ok(None) => {}
                Err(err) => {
                    tracing::debug!(
                        session_id = %session_id,
                        error = %err,
                        "failed to check persisted session for cold resume"
                    );
                }
            }
        }
        let ticket = self.inner.next_ticket.fetch_add(1, Ordering::SeqCst);
        let rank = self.inner.gate.enqueue(ticket);
        let (cancel_tx, cancel_rx) = watch::channel(false);

        let runtime = match existing {
            Some(runtime) => {
                {
                    let mut summary = lock_unpoison(&runtime.summary);
                    reset_summary_for_turn(
                        &mut summary,
                        req,
                        cwd,
                        &workspace_key,
                        provider,
                        model,
                        SessionMode::Sync,
                        None,
                        now,
                    );
                    summary.auth_enabled = self.config().auth_token.is_some();
                    summary.queue_rank = Some(rank);
                }
                *lock_unpoison(&runtime.cancel_tx) = Some(cancel_tx);
                *lock_unpoison(&runtime.cancel_reason) = None;
                runtime.queue_ticket.store(ticket, Ordering::SeqCst);
                *lock_unpoison(&runtime.worktree_repo_root) = None;
                if let Some(summary) = self.session_summary(session_id) {
                    self.save_and_emit(&summary);
                }
                runtime
            }
            None => {
                let mut summary = build_initial_summary(
                    session_id.to_string(),
                    None,
                    SessionMode::Sync,
                    cwd,
                    &workspace_key,
                    provider,
                    model,
                    &req.prompt,
                    now,
                );
                summary.acp_session_id = cold_acp_session_id;
                summary.auth_enabled = self.config().auth_token.is_some();
                summary.queue_rank = Some(rank);
                let runtime = Arc::new(SessionRuntime {
                    summary: Mutex::new(summary.clone()),
                    cancel_tx: Mutex::new(Some(cancel_tx)),
                    cancel_reason: Mutex::new(None),
                    queue_ticket: AtomicU64::new(ticket),
                    worktree_repo_root: Mutex::new(None),
                });
                self.insert_runtime(session_id, runtime.clone());
                self.save_and_emit(&summary);
                runtime
            }
        };
        (runtime, cancel_rx, ticket, resuming)
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute_session_turn(
        &self,
        session_id: &str,
        req: &RunTaskRequest,
        turn_id: &str,
        initial_cwd: &Path,
        ticket: u64,
        cancel_rx: watch::Receiver<bool>,
        resuming: bool,
    ) -> RunTaskResult {
        let permit = match self.inner.gate.acquire(ticket, cancel_rx.clone()).await {
            Ok(permit) => permit,
            Err(GateAcquireError::Cancelled) => {
                let _ = self.expire_session_approvals(session_id, "session_cancel");
                let reason = self
                    .take_cancel_reason(session_id)
                    .unwrap_or_else(|| "cancelled_while_queued".to_string());
                let summary = self.finish_session(
                    session_id,
                    WorkerStatus::Cancelled,
                    Some(reason.clone()),
                    None,
                    None,
                    None,
                    None,
                    None,
                );
                self.refresh_queue_ranks();
                return self.build_run_result(
                    session_id,
                    turn_id,
                    summary,
                    WorkerStatus::Cancelled,
                    String::new(),
                    None,
                    None,
                    Some(reason),
                );
            }
        };
        let _permit = permit;
        self.record_session_turn(session_id);

        let now = now_ms();
        let _ = self.update_session(session_id, true, true, |summary| {
            summary.status = WorkerStatus::Thinking;
            summary.queue_rank = None;
            summary.active_turn_id = Some(turn_id.to_string());
            summary.active_tool = None;
            summary.updated_at_ms = now;
            summary.duration_ms = now.saturating_sub(summary.started_at_ms).max(0);
        });
        self.refresh_queue_ranks();

        let Some(summary_before) = self.session_summary(session_id) else {
            return self.build_run_result(
                session_id,
                turn_id,
                None,
                WorkerStatus::Error,
                String::new(),
                None,
                Some("session state disappeared".to_string()),
                Some("internal_error".to_string()),
            );
        };
        let cfg = self.config();
        let provider = effective_value(
            Some(summary_before.provider.as_str()),
            &cfg.default_provider,
        );
        let model = effective_value(Some(summary_before.model.as_str()), &cfg.default_model);
        let mut target_cwd = initial_cwd.to_path_buf();

        if req.worktree {
            match self.create_worktree(session_id, initial_cwd).await {
                Ok(Some(worktree)) => {
                    let WorktreeInfo {
                        path,
                        branch,
                        repo_root,
                    } = worktree;
                    target_cwd = path.clone();
                    let path_text = path.to_string_lossy().into_owned();
                    let workspace_key = workspace_key_for(&path);
                    if let Some(runtime) = self.session_runtime(session_id) {
                        *lock_unpoison(&runtime.worktree_repo_root) = Some(repo_root);
                    }
                    let _ = self.update_session(session_id, true, true, |summary| {
                        summary.cwd = path_text.clone();
                        summary.workspace_key = workspace_key.clone();
                        summary.worktree_path = Some(path_text.clone());
                        summary.worktree_branch = Some(branch.clone());
                        summary.updated_at_ms = now_ms();
                    });
                }
                Ok(None) => {}
                Err(err) => {
                    let message = format!("worktree creation failed: {err}");
                    let safe_error = sanitize_error_message(&message);
                    let _ = self.expire_session_approvals(session_id, "worktree_error");
                    let summary = self.finish_session(
                        session_id,
                        WorkerStatus::Error,
                        Some("worktree_error".to_string()),
                        None,
                        None,
                        Some("worktree_error"),
                        Some(safe_error.as_str()),
                        None,
                    );
                    return self.build_run_result(
                        session_id,
                        turn_id,
                        summary,
                        WorkerStatus::Error,
                        String::new(),
                        None,
                        Some(safe_error),
                        Some("worktree_error".to_string()),
                    );
                }
            }
        }

        let acquired = match self
            .acquire_live_worker(
                session_id,
                &target_cwd,
                &provider,
                &model,
                resuming,
                cancel_rx.clone(),
            )
            .await
        {
            Ok(acquired) => acquired,
            Err(AcpError::Cancelled) => {
                let _ = self.expire_session_approvals(session_id, "session_cancel");
                let reason = classify_cancel_reason(
                    &AcpError::Cancelled,
                    self.take_cancel_reason(session_id),
                );
                let worker_pid = self
                    .session_summary(session_id)
                    .and_then(|summary| summary.pid);
                tracing::warn!(
                    session_id = %session_id,
                    turn_id = %turn_id,
                    worker_pid = ?worker_pid,
                    cancel_reason = %reason,
                    exit_reason = %reason,
                    "session cancelled before the ACP prompt started"
                );
                let summary = self.finish_session(
                    session_id,
                    WorkerStatus::Cancelled,
                    Some(reason.clone()),
                    None,
                    None,
                    None,
                    None,
                    None,
                );
                self.maybe_auto_cleanup_worktree(session_id).await;
                return self.build_run_result(
                    session_id,
                    turn_id,
                    summary,
                    WorkerStatus::Cancelled,
                    String::new(),
                    None,
                    None,
                    Some(reason),
                );
            }
            Err(err) => {
                let _ = self.expire_session_approvals(session_id, "worker_error");
                let stderr_tail = err.stderr_tail().map(str::to_string);
                let safe_error = sanitize_error_message(&err.to_string());
                let error_code = err.error_code();
                let worker_pid = self
                    .session_summary(session_id)
                    .and_then(|summary| summary.pid);
                tracing::warn!(
                    session_id = %session_id,
                    turn_id = %turn_id,
                    worker_pid = ?worker_pid,
                    exit_reason = "worker_error",
                    error_code,
                    error = %safe_error,
                    "failed to acquire a live ACP worker"
                );
                let summary = self.finish_session(
                    session_id,
                    WorkerStatus::Error,
                    Some("worker_error".to_string()),
                    None,
                    None,
                    Some(error_code),
                    Some(safe_error.as_str()),
                    stderr_tail.as_deref(),
                );
                self.maybe_auto_cleanup_worktree(session_id).await;
                return self.build_run_result(
                    session_id,
                    turn_id,
                    summary,
                    WorkerStatus::Error,
                    String::new(),
                    None,
                    Some(safe_error),
                    Some("worker_error".to_string()),
                );
            }
        };
        let worker = acquired.worker;
        let acp_session_id = acquired.acp_session_id;
        let mut worker_guard = LiveWorkerUseGuard {
            pool: self,
            session_id,
            worker: worker.clone(),
            armed: true,
        };

        let _ = self.update_session(session_id, true, true, |summary| {
            summary.acp_session_id = Some(acp_session_id.clone());
            summary.pid = worker.pid();
            summary.provider = provider.clone();
            summary.model = model.clone();
            summary.updated_at_ms = now_ms();
        });

        let timeout_ms = req
            .timeout_ms
            .unwrap_or(cfg.default_timeout_ms)
            .clamp(1, cfg.max_timeout_ms.max(1));
        let timeout = Duration::from_millis(timeout_ms);
        let max_continuation_rounds = cfg.max_continuation_rounds;
        let deadline = tokio::time::Instant::now() + timeout;
        let mut combined_text = String::new();
        let mut total_thought_chars: u64 = 0;
        let mut total_message_chars: u64 = 0;
        let mut total_tool_calls: u32 = 0;
        let mut context_tokens: u64 = 0;
        let mut context_limit: u64 = 0;
        let mut output_tokens: u64 = 0;
        let mut last_stop_reason: Option<String> = None;
        let mut last_error: Option<AcpError> = None;
        let mut continuation_prompt: Option<&'static str> = None;
        let mut truncated_tool_json_failed = false;
        let current = self.session_summary(session_id);
        if let Some(summary) = current.as_ref() {
            context_tokens = summary.context_tokens;
            context_limit = summary.context_limit;
            output_tokens = summary.output_tokens;
        }

        for round in 0..=max_continuation_rounds {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                last_error = Some(AcpError::TimedOut);
                break;
            }
            let prompt_text = if round == 0 {
                req.prompt.clone()
            } else {
                continuation_prompt
                    .unwrap_or(DEFAULT_CONTINUATION_PROMPT)
                    .to_string()
            };
            let (event_tx, mut event_rx) = mpsc::unbounded_channel::<AcpIncoming>();
            let prompt_future = worker.run_prompt(
                &acp_session_id,
                &prompt_text,
                turn_id,
                cancel_rx.clone(),
                remaining,
                event_tx,
            );
            tokio::pin!(prompt_future);
            let mut event_rx_open = true;
            let prompt_result = loop {
                tokio::select! {
                    result = &mut prompt_future => break result,
                    incoming = event_rx.recv(), if event_rx_open => {
                        match incoming {
                            Some(item) => self.handle_incoming(session_id, turn_id, &worker, item),
                            None => event_rx_open = false,
                        }
                    }
                }
            };
            while let Ok(item) = event_rx.try_recv() {
                self.handle_incoming(session_id, turn_id, &worker, item);
            }
            let turn_result = match prompt_result {
                Ok(turn_result) => turn_result,
                Err(err) => {
                    if is_recoverable_truncated_tool_json_error(&err) {
                        let partial = worker.turn_snapshot();
                        if !partial.output_text.is_empty() {
                            combined_text.push_str(&partial.output_text);
                        }
                        total_thought_chars =
                            total_thought_chars.saturating_add(partial.thought_chars);
                        total_message_chars =
                            total_message_chars.saturating_add(partial.message_chars);
                        total_tool_calls = total_tool_calls.saturating_add(partial.tool_call_count);
                        if partial.context_tokens > 0 {
                            context_tokens = partial.context_tokens;
                        }
                        if partial.context_limit > 0 {
                            context_limit = partial.context_limit;
                        }
                        if partial.output_tokens > 0 {
                            output_tokens = partial.output_tokens;
                        }
                        if !worker.is_exited() && round < max_continuation_rounds {
                            let next_round = round + 1;
                            continuation_prompt = Some(TRUNCATED_TOOL_JSON_CONTINUATION_PROMPT);
                            let _ = self.update_session(session_id, true, false, |summary| {
                                summary.auto_continue_active = true;
                                summary.continuation_rounds = next_round;
                                summary.auto_continue_rounds = next_round;
                                summary.thought_chars = total_thought_chars;
                                summary.message_chars = total_message_chars;
                                summary.updated_at_ms = now_ms();
                            });
                            if let Some(updated) = self.session_summary(session_id) {
                                self.publish_session_lifecycle(&updated);
                            }
                            continue;
                        }
                        truncated_tool_json_failed = true;
                        let _ = self.update_session(session_id, false, false, |summary| {
                            summary.truncated_incomplete = true;
                            summary.auto_continue_active = false;
                            summary.continuation_rounds = round;
                            summary.auto_continue_rounds = round;
                            summary.thought_chars = total_thought_chars;
                            summary.message_chars = total_message_chars;
                        });
                    }
                    last_error = Some(err);
                    break;
                }
            };
            if !turn_result.final_text.is_empty() {
                combined_text.push_str(&turn_result.final_text);
            }
            total_thought_chars = total_thought_chars.saturating_add(turn_result.thought_chars);
            total_message_chars = total_message_chars.saturating_add(turn_result.message_chars);
            total_tool_calls = total_tool_calls.saturating_add(turn_result.tool_call_count);
            if turn_result.context_tokens > 0 {
                context_tokens = turn_result.context_tokens;
            }
            if turn_result.context_limit > 0 {
                context_limit = turn_result.context_limit;
            }
            if turn_result.output_tokens > 0 {
                output_tokens = turn_result.output_tokens;
            }
            last_stop_reason = turn_result.stop_reason.clone();
            let stop_reason = turn_result.stop_reason.as_deref();
            let is_refusal = stop_reason == Some(crate::models::STOP_REASON_REFUSAL);
            let is_max_tokens = matches!(
                stop_reason,
                Some(crate::models::STOP_REASON_MAX_TOKENS)
                    | Some(crate::models::STOP_REASON_MAX_TURN_REQUESTS)
            );
            let is_thought_only_empty = total_message_chars == 0
                && total_thought_chars > 0
                && combined_text.trim().is_empty()
                && !is_refusal;
            let is_trailing_thought_truncation = turn_result.tool_call_count > 0
                && turn_result.trailing_thought_chars > 0
                && turn_result.trailing_message_chars == 0
                && !is_refusal;
            let is_tool_only_empty = total_message_chars == 0
                && total_tool_calls > 0
                && total_thought_chars == 0
                && combined_text.trim().is_empty()
                && !is_refusal;
            let is_pure_empty = total_message_chars == 0
                && total_tool_calls == 0
                && total_thought_chars == 0
                && combined_text.trim().is_empty()
                && !is_refusal;

            if is_max_tokens
                || is_thought_only_empty
                || is_trailing_thought_truncation
                || is_tool_only_empty
                || is_pure_empty
            {
                if round < max_continuation_rounds {
                    let next_round = round + 1;
                    continuation_prompt = Some(DEFAULT_CONTINUATION_PROMPT);
                    let _ = self.update_session(session_id, true, false, |summary| {
                        summary.auto_continue_active = true;
                        summary.continuation_rounds = next_round;
                        summary.auto_continue_rounds = next_round;
                        summary.stop_reason = last_stop_reason.clone();
                        summary.thought_chars = total_thought_chars;
                        summary.message_chars = total_message_chars;
                        summary.updated_at_ms = now_ms();
                    });
                    if let Some(updated) = self.session_summary(session_id) {
                        self.publish_session_lifecycle(&updated);
                    }
                    continue;
                }
                let _ = self.expire_session_approvals(session_id, "turn_incomplete");
                let stop_str = last_stop_reason
                    .clone()
                    .unwrap_or_else(|| "none".to_string());
                let is_truncated = !is_pure_empty;
                let _ = self.update_session(session_id, false, false, |summary| {
                    summary.auto_continue_active = false;
                    summary.truncated_incomplete = is_truncated;
                    summary.stop_reason = last_stop_reason.clone();
                    summary.continuation_rounds = round;
                    summary.auto_continue_rounds = round;
                    summary.thought_chars = total_thought_chars;
                    summary.message_chars = total_message_chars;
                });
                let (error_code, error_message) = if is_pure_empty {
                    (
                        crate::models::EXIT_REASON_EMPTY_OUTPUT,
                        format!(
                            "Response produced no output after {round} auto-continuation round(s): stop_reason={stop_str}, thought_chars={total_thought_chars}, message_chars={total_message_chars}"
                        ),
                    )
                } else {
                    (
                        crate::models::EXIT_REASON_TRUNCATED_INCOMPLETE,
                        format!(
                            "Response incomplete after {round} auto-continuation round(s): stop_reason={stop_str}, thought_chars={total_thought_chars}, message_chars={total_message_chars}"
                        ),
                    )
                };
                let summary = self.finish_session(
                    session_id,
                    WorkerStatus::Error,
                    Some(error_code.to_string()),
                    None,
                    Some((context_tokens, context_limit, output_tokens)),
                    Some(error_code),
                    Some(error_message.as_str()),
                    None,
                );
                worker_guard.armed = false;
                self.release_live_worker(session_id, &worker);
                self.maybe_auto_cleanup_worktree(session_id).await;
                return self.build_run_result(
                    session_id,
                    turn_id,
                    summary,
                    WorkerStatus::Error,
                    combined_text,
                    last_stop_reason,
                    Some(error_message),
                    Some(error_code.to_string()),
                );
            }

            let _ = self.expire_session_approvals(session_id, "turn_completed");
            let _ = self.update_session(session_id, false, false, |summary| {
                summary.auto_continue_active = false;
                summary.truncated_incomplete = false;
                summary.stop_reason = last_stop_reason.clone();
                summary.continuation_rounds = round;
                summary.auto_continue_rounds = round;
                summary.thought_chars = total_thought_chars;
                summary.message_chars = total_message_chars;
            });
            let output = combined_text;
            let last_summary = if output.trim().is_empty() {
                None
            } else {
                Some(output.as_str())
            };
            let stop_reason = last_stop_reason.clone();
            let exit_reason = Some(
                stop_reason
                    .clone()
                    .unwrap_or_else(|| "completed".to_string()),
            );
            let summary = self.finish_session(
                session_id,
                WorkerStatus::Completed,
                exit_reason,
                last_summary,
                Some((context_tokens, context_limit, output_tokens)),
                None,
                None,
                None,
            );
            worker_guard.armed = false;
            self.release_live_worker(session_id, &worker);
            self.maybe_auto_cleanup_worktree(session_id).await;
            return self.build_run_result(
                session_id,
                turn_id,
                summary,
                WorkerStatus::Completed,
                output,
                stop_reason,
                None,
                Some("completed".to_string()),
            );
        }

        match last_error.unwrap_or(AcpError::TimedOut) {
            AcpError::Cancelled => {
                let _ = self.expire_session_approvals(session_id, "session_cancel");
                let reason = classify_cancel_reason(
                    &AcpError::Cancelled,
                    self.take_cancel_reason(session_id),
                );
                tracing::warn!(
                    session_id = %session_id,
                    turn_id = %turn_id,
                    worker_pid = ?worker.pid(),
                    cancel_reason = %reason,
                    exit_reason = %reason,
                    "acp prompt cancelled"
                );
                let summary = self.finish_session(
                    session_id,
                    WorkerStatus::Cancelled,
                    Some(reason.clone()),
                    None,
                    None,
                    None,
                    None,
                    None,
                );
                worker_guard.armed = false;
                self.discard_live_worker(session_id, &worker).await;
                self.maybe_auto_cleanup_worktree(session_id).await;
                self.build_run_result(
                    session_id,
                    turn_id,
                    summary,
                    WorkerStatus::Cancelled,
                    combined_text,
                    last_stop_reason,
                    None,
                    Some(reason),
                )
            }
            AcpError::IdleTimedOut => {
                let _ = self.expire_session_approvals(session_id, "idle_timeout");
                let reason = classify_cancel_reason(
                    &AcpError::IdleTimedOut,
                    self.take_cancel_reason(session_id),
                );
                let message = format!(
                    "acp worker produced no response for {} ms (idle_timeout)",
                    cfg.response_idle_timeout_ms
                );
                let safe_error = sanitize_error_message(&message);
                let stderr_tail = worker.wait_for_stderr_tail().await;
                tracing::warn!(
                    session_id = %session_id,
                    turn_id = %turn_id,
                    worker_pid = ?worker.pid(),
                    cancel_reason = %reason,
                    exit_reason = "idle_timeout",
                    error_code = "idle_timeout",
                    error = %safe_error,
                    "acp worker response idle timeout"
                );
                let summary = self.finish_session(
                    session_id,
                    WorkerStatus::Error,
                    Some("idle_timeout".to_string()),
                    None,
                    None,
                    Some("idle_timeout"),
                    Some(safe_error.as_str()),
                    stderr_tail.as_deref(),
                );
                worker_guard.armed = false;
                self.discard_live_worker(session_id, &worker).await;
                self.maybe_auto_cleanup_worktree(session_id).await;
                self.build_run_result(
                    session_id,
                    turn_id,
                    summary,
                    WorkerStatus::Error,
                    combined_text,
                    last_stop_reason,
                    Some(safe_error),
                    Some("idle_timeout".to_string()),
                )
            }
            AcpError::TimedOut => {
                let _ = self.expire_session_approvals(session_id, "timeout");
                let reason = classify_cancel_reason(
                    &AcpError::TimedOut,
                    self.take_cancel_reason(session_id),
                );
                let message = format!("prompt timed out after {timeout_ms} ms");
                let safe_error = sanitize_error_message(&message);
                let stderr_tail = worker.wait_for_stderr_tail().await;
                tracing::warn!(
                    session_id = %session_id,
                    turn_id = %turn_id,
                    worker_pid = ?worker.pid(),
                    cancel_reason = %reason,
                    exit_reason = "timeout",
                    error_code = "timeout",
                    error = %safe_error,
                    "acp prompt timed out after graceful cancel acknowledgement window"
                );
                let summary = self.finish_session(
                    session_id,
                    WorkerStatus::Error,
                    Some(reason.clone()),
                    None,
                    None,
                    Some("timeout"),
                    Some(safe_error.as_str()),
                    stderr_tail.as_deref(),
                );
                worker_guard.armed = false;
                self.discard_live_worker(session_id, &worker).await;
                self.maybe_auto_cleanup_worktree(session_id).await;
                self.build_run_result(
                    session_id,
                    turn_id,
                    summary,
                    WorkerStatus::Error,
                    combined_text,
                    last_stop_reason,
                    Some(safe_error),
                    Some(reason),
                )
            }
            err => {
                let _ = self.expire_session_approvals(session_id, "worker_error");
                let safe_error = sanitize_error_message(&err.to_string());
                let (exit_reason, error_code) = if truncated_tool_json_failed {
                    (
                        crate::models::EXIT_REASON_TRUNCATED_INCOMPLETE,
                        crate::models::EXIT_REASON_TRUNCATED_INCOMPLETE,
                    )
                } else {
                    ("acp_error", err.error_code())
                };
                let stderr_tail = worker.wait_for_stderr_tail().await;
                tracing::warn!(
                    session_id = %session_id,
                    turn_id = %turn_id,
                    worker_pid = ?worker.pid(),
                    exit_reason,
                    error_code,
                    error = %safe_error,
                    "acp prompt failed"
                );
                let summary = self.finish_session(
                    session_id,
                    WorkerStatus::Error,
                    Some(exit_reason.to_string()),
                    None,
                    None,
                    Some(error_code),
                    Some(safe_error.as_str()),
                    stderr_tail.as_deref(),
                );
                worker_guard.armed = false;
                self.discard_live_worker(session_id, &worker).await;
                self.maybe_auto_cleanup_worktree(session_id).await;
                self.build_run_result(
                    session_id,
                    turn_id,
                    summary,
                    WorkerStatus::Error,
                    combined_text,
                    last_stop_reason,
                    Some(safe_error),
                    Some(exit_reason.to_string()),
                )
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn build_run_result(
        &self,
        session_id: &str,
        turn_id: &str,
        summary: Option<SessionSummary>,
        fallback_status: WorkerStatus,
        output: String,
        stop_reason: Option<String>,
        error: Option<String>,
        fallback_exit_reason: Option<String>,
    ) -> RunTaskResult {
        match summary {
            Some(summary) => RunTaskResult {
                session_id: summary.session_id,
                turn_id: turn_id.to_string(),
                batch_id: summary.batch_id,
                status: summary.status,
                output,
                stop_reason,
                exit_reason: summary.exit_reason.or(fallback_exit_reason),
                error: error.or(summary.error_message),
                error_code: summary.error_code,
                stderr_tail: summary.stderr_tail,
                duration_ms: summary.duration_ms,
                context_tokens: summary.context_tokens,
                context_limit: summary.context_limit,
                output_tokens: summary.output_tokens,
                worktree_path: summary.worktree_path,
                worktree_branch: summary.worktree_branch,
            },
            None => RunTaskResult {
                session_id: session_id.to_string(),
                turn_id: turn_id.to_string(),
                batch_id: None,
                status: fallback_status,
                output,
                stop_reason,
                exit_reason: fallback_exit_reason.clone(),
                error,
                error_code: fallback_exit_reason,
                stderr_tail: None,
                duration_ms: 0,
                context_tokens: 0,
                context_limit: 0,
                output_tokens: 0,
                worktree_path: None,
                worktree_branch: None,
            },
        }
    }
}

impl WorkerPool {
    pub fn resolve_permission(
        &self,
        request_id: &str,
        decision: ApprovalDecision,
        client_action_id: Option<&str>,
        resolved_by: &str,
    ) -> Result<ResolveApprovalResponse, PoolError> {
        let trimmed_action = client_action_id
            .map(str::trim)
            .filter(|value| !value.is_empty());
        if let Some(action_id) = trimmed_action {
            match self.inner.storage.find_permission_by_action_id(action_id)? {
                Some(existing) if existing.request_id == request_id => {
                    return Ok(ResolveApprovalResponse {
                        request_id: existing.request_id,
                        decision: existing.decision,
                        resolved_by: existing.resolved_by,
                    });
                }
                Some(_) => {
                    return Err(PoolError::InvalidRequest(format!(
                        "client_action_id {action_id} is already bound to another request"
                    )));
                }
                None => {}
            }
        }

        let wire_decision = match decision {
            ApprovalDecision::AllowOnce => "allow_once",
            ApprovalDecision::RejectOnce => "reject_once",
            ApprovalDecision::Cancelled => {
                return Err(PoolError::InvalidRequest(
                    "decision must be allow_once or reject_once".to_string(),
                ));
            }
        };

        let (entry, remaining_count, record) = {
            let mut pending = lock_unpoison(&self.inner.pending_approvals);
            if pending.contains_key(request_id) {
                let metadata = pending
                    .get(request_id)
                    .map(|entry| entry.metadata.clone())
                    .ok_or_else(|| {
                        PoolError::NotFound(format!("approval request not found: {request_id}"))
                    })?;
                let entry = pending.remove(request_id).ok_or_else(|| {
                    PoolError::NotFound(format!("approval request not found: {request_id}"))
                })?;
                let remaining = pending
                    .values()
                    .filter(|candidate| candidate.metadata.session_id == metadata.session_id)
                    .count();
                let record = PermissionRecord {
                    request_id: request_id.to_string(),
                    session_id: metadata.session_id.clone(),
                    decision: wire_decision.to_string(),
                    resolved_by: resolved_by.to_string(),
                    client_action_id: trimmed_action.map(str::to_string),
                    resolved_at_ms: now_ms(),
                };
                (entry, remaining, record)
            } else {
                let expired = lock_unpoison(&self.inner.expired_approvals);
                if expired.contains_key(request_id) {
                    return Err(PoolError::ApprovalExpiredCancelled);
                }
                return Err(PoolError::NotFound(format!(
                    "approval request not found: {request_id}"
                )));
            }
        };
        if let Err(err) = self.inner.storage.record_permission_resolution(&record) {
            let mut pending = lock_unpoison(&self.inner.pending_approvals);
            pending.entry(request_id.to_string()).or_insert(entry);
            return Err(err.into());
        }

        let metadata = entry.metadata.clone();
        tracing::debug!(
            worker_pid = ?entry.worker.pid(),
            rpc_id = ?entry.rpc_id,
            request_id = %request_id,
            "approval response routed to worker"
        );
        let _ = entry.response_tx.send(decision);

        let now = now_ms();
        let tool_name = metadata.tool_name.clone();
        let new_status = if decision == ApprovalDecision::AllowOnce {
            WorkerStatus::ToolRunning
        } else {
            WorkerStatus::Thinking
        };
        let active_tool = if decision == ApprovalDecision::AllowOnce {
            Some(tool_name)
        } else {
            None
        };
        let _ = self.update_session(&metadata.session_id, true, true, |summary| {
            summary.status = new_status;
            summary.pending_approval_count = remaining_count as u32;
            summary.active_tool = active_tool;
            summary.updated_at_ms = now;
            summary.duration_ms = now.saturating_sub(summary.started_at_ms).max(0);
        });
        self.publish_permission_resolved(&metadata, wire_decision, resolved_by, trimmed_action);

        Ok(ResolveApprovalResponse {
            request_id: request_id.to_string(),
            decision: wire_decision.to_string(),
            resolved_by: resolved_by.to_string(),
        })
    }

    fn expire_session_approvals(&self, session_id: &str, resolved_by: &str) -> Vec<String> {
        let now = now_ms();
        let entries: Vec<PendingApprovalEntry> = {
            let mut pending = lock_unpoison(&self.inner.pending_approvals);
            let ids: Vec<String> = pending
                .iter()
                .filter(|(_, entry)| entry.metadata.session_id == session_id)
                .map(|(request_id, _)| request_id.clone())
                .collect();
            let mut removed = Vec::with_capacity(ids.len());
            for request_id in ids {
                if let Some(entry) = pending.remove(&request_id) {
                    removed.push(entry);
                }
            }
            if !removed.is_empty() {
                let mut expired = lock_unpoison(&self.inner.expired_approvals);
                for entry in &removed {
                    expired.insert(entry.metadata.request_id.clone(), now);
                }
                while expired.len() > MAX_EXPIRED_APPROVAL_IDS {
                    let oldest_key = expired
                        .iter()
                        .min_by_key(|(_, timestamp)| **timestamp)
                        .map(|(key, _)| key.clone());
                    match oldest_key {
                        Some(key) => {
                            expired.remove(&key);
                        }
                        None => break,
                    }
                }
            }
            removed
        };
        if entries.is_empty() {
            return Vec::new();
        }

        let mut expired_ids = Vec::with_capacity(entries.len());
        for entry in entries {
            expired_ids.push(entry.metadata.request_id.clone());
            let record = PermissionRecord {
                request_id: entry.metadata.request_id.clone(),
                session_id: entry.metadata.session_id.clone(),
                decision: "expired_cancelled".to_string(),
                resolved_by: resolved_by.to_string(),
                client_action_id: None,
                resolved_at_ms: now,
            };
            if let Err(err) = self.inner.storage.record_permission_resolution(&record) {
                tracing::warn!(
                    request_id = %entry.metadata.request_id,
                    error = %err,
                    "failed to persist expired approval resolution"
                );
            }
            tracing::debug!(
                worker_pid = ?entry.worker.pid(),
                rpc_id = ?entry.rpc_id,
                request_id = %entry.metadata.request_id,
                "approval expired because session was cancelled"
            );
            let _ = entry.response_tx.send(ApprovalDecision::Cancelled);
            self.publish_permission_resolved(
                &entry.metadata,
                "expired_cancelled",
                resolved_by,
                None,
            );
        }
        let remaining = self.pending_count_for_session(session_id);
        let _ = self.update_session(session_id, true, true, |summary| {
            summary.pending_approval_count = remaining;
            summary.updated_at_ms = now;
        });
        expired_ids
    }

    #[allow(clippy::too_many_arguments)]
    fn apply_auto_permission(
        &self,
        session_id: &str,
        metadata: &PendingApproval,
        worker: &Arc<AcpWorker>,
        rpc_id: Value,
        params: &Value,
        decision: ApprovalDecision,
        wire_decision: &str,
        resolved_by: &str,
    ) {
        let now = now_ms();
        let record = PermissionRecord {
            request_id: metadata.request_id.clone(),
            session_id: session_id.to_string(),
            decision: wire_decision.to_string(),
            resolved_by: resolved_by.to_string(),
            client_action_id: None,
            resolved_at_ms: now,
        };
        if let Err(err) = self.inner.storage.record_permission_resolution(&record) {
            tracing::warn!(
                request_id = %metadata.request_id,
                error = %err,
                "failed to persist automatic approval policy decision"
            );
        }
        let outcome = permission_outcome(decision, params);
        spawn_permission_responder(worker.clone(), rpc_id, outcome);
        self.publish_permission_resolved(metadata, wire_decision, resolved_by, None);

        let pending_count = self.pending_count_for_session(session_id);
        let new_status = if decision == ApprovalDecision::AllowOnce {
            WorkerStatus::ToolRunning
        } else {
            WorkerStatus::Thinking
        };
        let active_tool = if decision == ApprovalDecision::AllowOnce {
            Some(metadata.tool_name.clone())
        } else {
            None
        };
        let _ = self.update_session(session_id, true, true, |summary| {
            summary.status = new_status;
            summary.pending_approval_count = pending_count;
            summary.active_tool = active_tool;
            summary.updated_at_ms = now;
            summary.duration_ms = now.saturating_sub(summary.started_at_ms).max(0);
        });
    }

    fn pending_count_for_session(&self, session_id: &str) -> u32 {
        let pending = lock_unpoison(&self.inner.pending_approvals);
        let count = pending
            .values()
            .filter(|entry| entry.metadata.session_id == session_id)
            .count();
        u32::try_from(count).unwrap_or(u32::MAX)
    }

    fn publish_permission_resolved(
        &self,
        metadata: &PendingApproval,
        decision: &str,
        resolved_by: &str,
        client_action_id: Option<&str>,
    ) {
        let payload = json!({
            "request_id": metadata.request_id.clone(),
            "session_id": metadata.session_id.clone(),
            "turn_id": metadata.turn_id.clone(),
            "batch_id": metadata.batch_id.clone(),
            "tool_name": metadata.tool_name.clone(),
            "decision": decision,
            "resolved_by": resolved_by,
            "client_action_id": client_action_id,
        });
        self.inner.events.publish(
            EVENT_PERMISSION_RESOLVED,
            Some(metadata.session_id.clone()),
            metadata.batch_id.clone(),
            payload,
        );
    }

    fn handle_incoming(
        &self,
        session_id: &str,
        turn_id: &str,
        worker: &Arc<AcpWorker>,
        incoming: AcpIncoming,
    ) {
        match incoming {
            AcpIncoming::Event(event) => self.handle_acp_event(session_id, turn_id, event),
            AcpIncoming::PermissionRequest { rpc_id, params } => {
                self.handle_permission_request(session_id, turn_id, worker, rpc_id, params);
            }
        }
    }

    fn handle_acp_event(&self, session_id: &str, turn_id: &str, event: AcpEvent) {
        let payload = event.to_payload(turn_id);
        let batch_id = self
            .session_summary(session_id)
            .and_then(|summary| summary.batch_id);
        self.inner.events.publish(
            EVENT_SESSION_UPDATE,
            Some(session_id.to_string()),
            batch_id,
            payload,
        );

        match event {
            AcpEvent::UserPrompt { .. } => {}
            AcpEvent::AgentThoughtChunk { delta, .. } => {
                let old_status = self
                    .session_summary(session_id)
                    .map(|summary| summary.status);
                let status_changed = matches!(
                    old_status,
                    Some(WorkerStatus::Queued | WorkerStatus::Idle | WorkerStatus::ToolRunning)
                ) || old_status.is_none();
                let now = now_ms();
                let _ = self.update_session(session_id, status_changed, false, |summary| {
                    if status_changed {
                        summary.status = WorkerStatus::Thinking;
                        summary.active_tool = None;
                    }
                    if !delta.is_empty() {
                        summary.thought_chars = summary
                            .thought_chars
                            .saturating_add(delta.chars().count() as u64);
                        let combined = format!(
                            "{}{}",
                            summary.last_thought_preview.as_deref().unwrap_or(""),
                            delta
                        );
                        let preview = tail_preview(&combined, PREVIEW_CHARS);
                        summary.last_thought_preview = Some(preview);
                    }
                    summary.updated_at_ms = now;
                });
                if status_changed {
                    if let Some(updated) = self.session_summary(session_id) {
                        self.publish_session_lifecycle(&updated);
                    }
                }
            }
            AcpEvent::AgentMessageChunk { delta, .. } => {
                let old_status = self
                    .session_summary(session_id)
                    .map(|summary| summary.status);
                let status_changed = matches!(
                    old_status,
                    Some(WorkerStatus::Queued | WorkerStatus::Idle | WorkerStatus::ToolRunning)
                ) || old_status.is_none();
                let now = now_ms();
                let _ = self.update_session(session_id, status_changed, false, |summary| {
                    if status_changed {
                        summary.status = WorkerStatus::Thinking;
                        summary.active_tool = None;
                    }
                    if !delta.is_empty() {
                        summary.message_chars = summary
                            .message_chars
                            .saturating_add(delta.chars().count() as u64);
                        let combined = format!("{}{}", summary.last_summary, delta);
                        summary.last_summary = tail_preview(&combined, SUMMARY_TAIL_CHARS);
                    }
                    summary.updated_at_ms = now;
                });
                if status_changed {
                    if let Some(updated) = self.session_summary(session_id) {
                        self.publish_session_lifecycle(&updated);
                    }
                }
            }
            AcpEvent::ToolCall {
                tool_name,
                tool_call_id: _,
                tool_status,
                args: _,
            } => {
                let now = now_ms();
                let _ = tool_status;
                let _ = self.update_session(session_id, true, true, |summary| {
                    summary.status = WorkerStatus::ToolRunning;
                    summary.active_tool = Some(tool_name.clone());
                    summary.tool_call_count = summary.tool_call_count.saturating_add(1);
                    summary.updated_at_ms = now;
                    summary.duration_ms = now.saturating_sub(summary.started_at_ms).max(0);
                });
            }
            AcpEvent::ToolCallUpdate {
                tool_call_id: _,
                tool_name,
                tool_status,
                args: _,
                result: _,
            } => {
                let now = now_ms();
                let terminal = tool_status
                    .as_deref()
                    .map(is_terminal_tool_status)
                    .unwrap_or(false);
                let pending_count = self.pending_count_for_session(session_id);
                let old_summary = self.session_summary(session_id);
                let old_status = old_summary.as_ref().map(|summary| summary.status);
                let old_tool = old_summary.and_then(|summary| summary.active_tool);
                let mut status_or_tool_changed = false;
                let _ = self.update_session(session_id, true, false, |summary| {
                    if let Some(name) = &tool_name {
                        if summary.active_tool.as_deref() != Some(name.as_str()) {
                            summary.active_tool = Some(name.clone());
                            status_or_tool_changed = true;
                        }
                    }
                    if terminal {
                        if summary.active_tool.is_some() {
                            summary.active_tool = None;
                            status_or_tool_changed = true;
                        }
                        if (summary.status != WorkerStatus::AwaitingApproval || pending_count == 0)
                            && summary.status != WorkerStatus::Thinking
                        {
                            summary.status = WorkerStatus::Thinking;
                            status_or_tool_changed = true;
                        }
                    } else if summary.status != WorkerStatus::AwaitingApproval
                        && summary.status != WorkerStatus::ToolRunning
                    {
                        summary.status = WorkerStatus::ToolRunning;
                        status_or_tool_changed = true;
                    }
                    summary.pending_approval_count = pending_count;
                    summary.updated_at_ms = now;
                    summary.duration_ms = now.saturating_sub(summary.started_at_ms).max(0);
                });
                if old_status != Some(WorkerStatus::ToolRunning) && !terminal {
                    status_or_tool_changed = true;
                }
                if old_tool.is_none() && tool_name.is_some() {
                    status_or_tool_changed = true;
                }
                if status_or_tool_changed {
                    if let Some(updated) = self.session_summary(session_id) {
                        self.publish_session_lifecycle(&updated);
                    }
                }
            }
            AcpEvent::UsageUpdate {
                context_tokens,
                context_limit,
                output_tokens,
                ..
            } => {
                if context_tokens > 0 || context_limit > 0 || output_tokens > 0 {
                    let now = now_ms();
                    let _ = self.update_session(session_id, false, false, |summary| {
                        if context_tokens > 0 {
                            summary.context_tokens = context_tokens;
                        }
                        if context_limit > 0 {
                            summary.context_limit = context_limit;
                        }
                        if output_tokens > 0 {
                            summary.output_tokens = output_tokens;
                        }
                        summary.updated_at_ms = now;
                    });
                }
            }
            AcpEvent::Unknown { .. } => {}
        }
    }

    fn handle_permission_request(
        &self,
        session_id: &str,
        turn_id: &str,
        worker: &Arc<AcpWorker>,
        rpc_id: Value,
        params: Value,
    ) {
        let Some(summary) = self.session_summary(session_id) else {
            let outcome = permission_outcome(ApprovalDecision::Cancelled, &params);
            spawn_permission_responder(worker.clone(), rpc_id, outcome);
            return;
        };
        let now = now_ms();
        let request_id = format!("perm_{}", Uuid::new_v4().simple());
        let tool_name = permission_tool_name(&params);
        let args = permission_tool_args(&params);
        let is_mutating = is_write_tool_name(&tool_name)
            || permission_tool_kind(&params)
                .map(|kind| is_write_tool_name(&kind))
                .unwrap_or(false);
        let summary_text = permission_summary_text(&params, &tool_name);
        let cwd = permission_cwd(&params).unwrap_or_else(|| summary.cwd.clone());
        let workspace_key = if summary.workspace_key.is_empty() {
            workspace_key_for(Path::new(&cwd))
        } else {
            summary.workspace_key.clone()
        };
        let metadata = PendingApproval {
            request_id: request_id.clone(),
            session_id: session_id.to_string(),
            turn_id: turn_id.to_string(),
            batch_id: summary.batch_id.clone(),
            tool_name: tool_name.clone(),
            summary: summary_text,
            args: args.clone(),
            cwd,
            workspace_key,
            is_mutating,
            created_at_ms: now,
        };

        let policy = self.config().approval_policy;
        let args_text = serde_json::to_string(&args).unwrap_or_default();
        let denied = policy.deny_patterns.iter().any(|pattern| {
            pattern_matches_ci(pattern, &tool_name) || pattern_matches_ci(pattern, &args_text)
        });
        if denied {
            self.apply_auto_permission(
                session_id,
                &metadata,
                worker,
                rpc_id,
                &params,
                ApprovalDecision::RejectOnce,
                "reject_once",
                "policy:deny",
            );
            return;
        }
        let allow_listed = policy
            .allow_tools
            .iter()
            .any(|pattern| tool_pattern_matches(pattern, &tool_name));
        if allow_listed || (policy.auto_allow_read_only && !is_mutating) {
            self.apply_auto_permission(
                session_id,
                &metadata,
                worker,
                rpc_id,
                &params,
                ApprovalDecision::AllowOnce,
                "policy_allow",
                "policy:allow",
            );
            return;
        }
        if policy.default_mode == APPROVAL_MODE_REJECT {
            self.apply_auto_permission(
                session_id,
                &metadata,
                worker,
                rpc_id,
                &params,
                ApprovalDecision::RejectOnce,
                "reject_once",
                "policy:default",
            );
            return;
        }

        let (response_tx, response_rx) = oneshot::channel::<ApprovalDecision>();
        let worker_for_responder = worker.clone();
        let rpc_id_for_responder = rpc_id.clone();
        let params_for_responder = params;
        tokio::spawn(async move {
            let decision = match response_rx.await {
                Ok(decision) => decision,
                Err(_) => return,
            };
            let outcome = permission_outcome(decision, &params_for_responder);
            if let Err(err) = worker_for_responder
                .respond_permission(rpc_id_for_responder, outcome)
                .await
            {
                tracing::debug!(
                    error = %err,
                    "failed to write permission response to ACP worker"
                );
            }
        });
        {
            let mut pending = lock_unpoison(&self.inner.pending_approvals);
            pending.insert(
                request_id,
                PendingApprovalEntry {
                    metadata: metadata.clone(),
                    rpc_id,
                    worker: worker.clone(),
                    response_tx,
                },
            );
        }
        let pending_count = self.pending_count_for_session(session_id);
        let _ = self.update_session(session_id, true, true, |summary| {
            summary.status = WorkerStatus::AwaitingApproval;
            summary.active_tool = Some(tool_name.clone());
            summary.pending_approval_count = pending_count;
            summary.updated_at_ms = now;
            summary.duration_ms = now.saturating_sub(summary.started_at_ms).max(0);
        });
        let payload = serde_json::to_value(&metadata).unwrap_or(Value::Null);
        self.inner.events.publish(
            EVENT_PERMISSION_REQUESTED,
            Some(session_id.to_string()),
            metadata.batch_id.clone(),
            payload,
        );
        let cancelling = self
            .session_summary(session_id)
            .map(|current| current.cancelling)
            .unwrap_or(false);
        if cancelling {
            let _ = self.expire_session_approvals(session_id, "session_cancel");
        }
    }
}

impl WorkerPool {
    fn resolve_target_ids(
        &self,
        batch_id: Option<&str>,
        session_ids: &[String],
        include_all_if_empty: bool,
    ) -> Vec<String> {
        let mut ordered = Vec::new();
        let mut seen = HashSet::new();
        let has_explicit_sessions = session_ids
            .iter()
            .any(|session_id| !session_id.trim().is_empty());
        if has_explicit_sessions {
            for session_id in session_ids {
                let trimmed = session_id.trim();
                if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
                    ordered.push(trimmed.to_string());
                }
            }
        } else if let Some(selector) = batch_id.map(str::trim).filter(|value| !value.is_empty()) {
            if let Some(runtime) = self.batch_runtime(selector) {
                let ids = lock_unpoison(&runtime.summary).session_ids.clone();
                for session_id in ids {
                    if seen.insert(session_id.clone()) {
                        ordered.push(session_id);
                    }
                }
            }
        } else if include_all_if_empty {
            let mut summaries = self.all_session_summaries();
            summaries.sort_by(|left, right| {
                right
                    .updated_at_ms
                    .cmp(&left.updated_at_ms)
                    .then_with(|| left.session_id.cmp(&right.session_id))
            });
            for summary in summaries {
                if seen.insert(summary.session_id.clone()) {
                    ordered.push(summary.session_id);
                }
            }
        }
        ordered
    }

    fn collect_batch_ids(&self, batch_id: Option<&str>, target_ids: &[String]) -> Vec<String> {
        let mut ids = Vec::new();
        let mut seen = HashSet::new();
        if let Some(selector) = batch_id.map(str::trim).filter(|value| !value.is_empty()) {
            if seen.insert(selector.to_string()) {
                ids.push(selector.to_string());
            }
        }
        for session_id in target_ids {
            if let Some(summary) = self.session_summary(session_id) {
                if let Some(batch_id) = summary.batch_id {
                    if seen.insert(batch_id.clone()) {
                        ids.push(batch_id);
                    }
                }
            }
        }
        ids
    }

    fn snapshots_for_ids(&self, target_ids: &[String]) -> Vec<SessionSummary> {
        target_ids
            .iter()
            .filter_map(|session_id| self.session_summary(session_id))
            .collect()
    }

    fn session_runtime(&self, session_id: &str) -> Option<Arc<SessionRuntime>> {
        read_unpoison(&self.inner.sessions).get(session_id).cloned()
    }

    fn insert_runtime(&self, session_id: &str, runtime: Arc<SessionRuntime>) {
        let mut sessions = write_unpoison(&self.inner.sessions);
        sessions.insert(session_id.to_string(), runtime);
    }

    fn session_summary(&self, session_id: &str) -> Option<SessionSummary> {
        let runtime = self.session_runtime(session_id)?;
        let summary = lock_unpoison(&runtime.summary).clone();
        Some(summary)
    }

    fn store_session_result(&self, session_id: &str, result: &RunTaskResult) {
        lock_unpoison(&self.inner.session_results).insert(session_id.to_string(), result.clone());
    }

    fn record_session_turn(&self, session_id: &str) -> u32 {
        let mut turns = lock_unpoison(&self.inner.session_turns);
        let counter = turns.entry(session_id.to_string()).or_insert(0);
        *counter = counter.saturating_add(1);
        *counter
    }

    fn session_lock(&self, session_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = lock_unpoison(&self.inner.session_locks);
        locks
            .entry(session_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    fn batch_runtime(&self, batch_id: &str) -> Option<Arc<BatchRuntime>> {
        read_unpoison(&self.inner.batches).get(batch_id).cloned()
    }

    fn all_session_runtimes(&self) -> Vec<Arc<SessionRuntime>> {
        read_unpoison(&self.inner.sessions)
            .values()
            .cloned()
            .collect()
    }

    fn all_session_summaries(&self) -> Vec<SessionSummary> {
        self.all_session_runtimes()
            .into_iter()
            .map(|runtime| lock_unpoison(&runtime.summary).clone())
            .collect()
    }

    fn all_batch_snapshots(&self) -> Vec<BatchSummary> {
        read_unpoison(&self.inner.batches)
            .values()
            .map(|runtime| lock_unpoison(&runtime.summary).clone())
            .collect()
    }

    fn batch_snapshots_for_ids(&self, batch_ids: &[String]) -> Vec<BatchSummary> {
        batch_ids
            .iter()
            .filter_map(|batch_id| self.batch_runtime(batch_id))
            .map(|runtime| lock_unpoison(&runtime.summary).clone())
            .collect()
    }

    fn update_session<F>(
        &self,
        session_id: &str,
        persist: bool,
        lifecycle: bool,
        update: F,
    ) -> Option<SessionSummary>
    where
        F: FnOnce(&mut SessionSummary),
    {
        let runtime = self.session_runtime(session_id)?;
        let summary = {
            let mut guard = lock_unpoison(&runtime.summary);
            update(&mut guard);
            guard.clone()
        };
        if persist {
            if let Err(err) = self.inner.storage.upsert_session(&summary) {
                tracing::warn!(
                    session_id = %summary.session_id,
                    error = %err,
                    "failed to persist session summary"
                );
            }
        }
        if lifecycle {
            self.publish_session_lifecycle(&summary);
        }
        Some(summary)
    }

    fn save_and_emit(&self, summary: &SessionSummary) {
        if let Err(err) = self.inner.storage.upsert_session(summary) {
            tracing::warn!(
                session_id = %summary.session_id,
                error = %err,
                "failed to persist session summary"
            );
        }
        self.publish_session_lifecycle(summary);
    }

    fn publish_session_lifecycle(&self, summary: &SessionSummary) {
        self.emit_session_lifecycle(summary, None);
    }

    fn emit_session_lifecycle(&self, summary: &SessionSummary, error: Option<&str>) {
        let status = serde_json::to_value(summary.status).unwrap_or(Value::Null);
        let mode = serde_json::to_value(summary.mode).unwrap_or(Value::Null);
        let error_message = summary
            .error_message
            .clone()
            .or_else(|| error.map(sanitize_error_message));
        let payload = json!({
            "session_id": summary.session_id.clone(),
            "batch_id": summary.batch_id.clone(),
            "label": summary.label.clone(),
            "status": status,
            "mode": mode,
            "cwd": summary.cwd.clone(),
            "workspace_key": summary.workspace_key.clone(),
            "worktree_path": summary.worktree_path.clone(),
            "worktree_branch": summary.worktree_branch.clone(),
            "provider": summary.provider.clone(),
            "model": summary.model.clone(),
            "queue_rank": summary.queue_rank,
            "active_turn_id": summary.active_turn_id.clone(),
            "active_tool": summary.active_tool.clone(),
            "exit_reason": summary.exit_reason.clone(),
            "error_code": summary.error_code.clone(),
            "error": error_message.clone(),
            "error_message": error_message,
            "stderr_tail": summary.stderr_tail.clone(),
            "cancelling": summary.cancelling,
            "pending_approval_count": summary.pending_approval_count,
            "duration_ms": summary.duration_ms,
            "started_at_ms": summary.started_at_ms,
            "ended_at_ms": summary.ended_at_ms,
            "prompt_preview": summary.prompt_preview.clone(),
            "last_summary": summary.last_summary.clone(),
            "tool_call_count": summary.tool_call_count,
            "context_tokens": summary.context_tokens,
            "context_limit": summary.context_limit,
            "output_tokens": summary.output_tokens,
            "pid": summary.pid,
            "last_thought_preview": summary.last_thought_preview.clone(),
            "stop_reason": summary.stop_reason.clone(),
            "truncated_incomplete": summary.truncated_incomplete,
            "continuation_rounds": summary.continuation_rounds,
            "auto_continue_rounds": summary.auto_continue_rounds,
            "auto_continue_active": summary.auto_continue_active,
            "thought_chars": summary.thought_chars,
            "message_chars": summary.message_chars,
            "auth_enabled": summary.auth_enabled,
        });
        self.inner.events.publish(
            EVENT_SESSION_LIFECYCLE,
            Some(summary.session_id.clone()),
            summary.batch_id.clone(),
            payload,
        );
        self.inner.batch_notify.notify_waiters();
        if let Some(batch_id) = &summary.batch_id {
            self.refresh_batch_counts(batch_id);
        }
        self.refresh_conflicts();
    }

    fn refresh_batch_counts(&self, batch_id: &str) {
        let Some(runtime) = self.batch_runtime(batch_id) else {
            return;
        };
        let summaries = self.all_session_summaries();
        let mut total = 0usize;
        let mut completed = 0usize;
        let mut running = 0usize;
        let mut queued = 0usize;
        let mut awaiting_approval = 0usize;
        let mut failed = 0usize;
        let mut cancelled = 0usize;
        for summary in summaries {
            if summary.batch_id.as_deref() != Some(batch_id) {
                continue;
            }
            total = total.saturating_add(1);
            match summary.status {
                WorkerStatus::Completed => completed = completed.saturating_add(1),
                WorkerStatus::Thinking | WorkerStatus::ToolRunning => {
                    running = running.saturating_add(1);
                }
                WorkerStatus::AwaitingApproval => {
                    awaiting_approval = awaiting_approval.saturating_add(1);
                }
                WorkerStatus::Queued => queued = queued.saturating_add(1),
                WorkerStatus::Error => failed = failed.saturating_add(1),
                WorkerStatus::Cancelled => cancelled = cancelled.saturating_add(1),
                WorkerStatus::Idle => {}
            }
        }
        let updated = {
            let mut summary = lock_unpoison(&runtime.summary);
            let changed = summary.total != total
                || summary.completed != completed
                || summary.running != running
                || summary.queued != queued
                || summary.awaiting_approval != awaiting_approval
                || summary.failed != failed
                || summary.cancelled != cancelled;
            if !changed {
                None
            } else {
                summary.total = total;
                summary.completed = completed;
                summary.running = running;
                summary.queued = queued;
                summary.awaiting_approval = awaiting_approval;
                summary.failed = failed;
                summary.cancelled = cancelled;
                Some(summary.clone())
            }
        };
        if let Some(batch) = updated {
            if let Err(err) = self.inner.storage.upsert_batch(&batch) {
                tracing::warn!(
                    batch_id = %batch.batch_id,
                    error = %err,
                    "failed to persist batch progress"
                );
            }
        }
    }

    fn set_batch_flag(&self, batch_id: &str, flag: BatchFlag, value: bool) {
        let Some(runtime) = self.batch_runtime(batch_id) else {
            return;
        };
        let updated = {
            let mut summary = lock_unpoison(&runtime.summary);
            let changed = match flag {
                BatchFlag::Polling => {
                    if summary.polling != value {
                        summary.polling = value;
                        true
                    } else {
                        false
                    }
                }
                BatchFlag::Waiting => {
                    if summary.waiting != value {
                        summary.waiting = value;
                        true
                    } else {
                        false
                    }
                }
            };
            if changed {
                Some(summary.clone())
            } else {
                None
            }
        };
        if let Some(batch) = updated {
            if let Err(err) = self.inner.storage.upsert_batch(&batch) {
                tracing::warn!(
                    batch_id = %batch.batch_id,
                    error = %err,
                    "failed to persist batch activity flag"
                );
            }
        }
    }

    fn refresh_queue_ranks(&self) {
        let ranks = self.inner.gate.queued_ranks();
        for runtime in self.all_session_runtimes() {
            let ticket = runtime.queue_ticket.load(Ordering::SeqCst);
            let new_rank = ranks.get(&ticket).copied();
            let updated = {
                let mut summary = lock_unpoison(&runtime.summary);
                if summary.status == WorkerStatus::Queued && summary.queue_rank != new_rank {
                    summary.queue_rank = new_rank;
                    summary.updated_at_ms = now_ms();
                    Some(summary.clone())
                } else {
                    None
                }
            };
            if let Some(summary) = updated {
                if let Err(err) = self.inner.storage.upsert_session(&summary) {
                    tracing::warn!(
                        session_id = %summary.session_id,
                        error = %err,
                        "failed to persist queue rank update"
                    );
                }
                self.publish_session_lifecycle(&summary);
            }
        }
    }

    fn refresh_conflicts(&self) {
        let _refresh_guard = lock_unpoison(&self.inner.conflict_refresh_lock);
        let mut groups: BTreeMap<String, Vec<SessionSummary>> = BTreeMap::new();
        for summary in self.all_session_summaries() {
            if !summary.status.is_active() {
                continue;
            }
            let key = if summary.workspace_key.is_empty() {
                workspace_key_for(Path::new(&summary.cwd))
            } else {
                summary.workspace_key.clone()
            };
            groups.entry(key).or_default().push(summary);
        }
        let pending_write_sessions: HashSet<String> = {
            let pending = lock_unpoison(&self.inner.pending_approvals);
            pending
                .values()
                .filter(|entry| entry.metadata.is_mutating)
                .map(|entry| entry.metadata.session_id.clone())
                .collect()
        };
        let mut conflicts = Vec::new();
        for (workspace_key, mut group) in groups {
            if group.len() < 2 {
                continue;
            }
            group.sort_by(|left, right| left.session_id.cmp(&right.session_id));
            let write_risk = group.iter().any(|summary| {
                let active_tool_mutating = summary
                    .active_tool
                    .as_deref()
                    .map(is_write_tool_name)
                    .unwrap_or(false)
                    && matches!(
                        summary.status,
                        WorkerStatus::ToolRunning | WorkerStatus::AwaitingApproval
                    );
                active_tool_mutating || pending_write_sessions.contains(&summary.session_id)
            });
            let mut session_ids: Vec<String> = group
                .iter()
                .map(|summary| summary.session_id.clone())
                .collect();
            session_ids.sort();
            let cwd = group
                .first()
                .map(|summary| summary.cwd.clone())
                .unwrap_or_default();
            conflicts.push(WorkspaceConflict {
                workspace_key,
                cwd,
                severity: if write_risk {
                    ConflictSeverity::WriteRisk
                } else {
                    ConflictSeverity::Shared
                },
                session_ids,
            });
        }
        conflicts.sort_by(|left, right| left.workspace_key.cmp(&right.workspace_key));

        let changed = {
            let current = read_unpoison(&self.inner.conflicts);
            !conflicts_equal(&current, &conflicts)
        };
        if changed {
            {
                let mut current = write_unpoison(&self.inner.conflicts);
                *current = conflicts.clone();
            }
            let count = conflicts.len();
            let conflicts_value =
                serde_json::to_value(&conflicts).unwrap_or(Value::Array(Vec::new()));
            let payload = json!({
                "conflicts": conflicts_value,
                "count": count,
            });
            self.inner
                .events
                .publish(EVENT_CONFLICT_UPDATE, None, None, payload);
        }
    }

    fn collect_metrics_snapshot(&self) -> PoolMetrics {
        let cfg = self.config();
        let gate = self.inner.gate.snapshot();
        let (active_workers, worker_pids) = {
            let live = read_unpoison(&self.inner.live_workers);
            let pids: Vec<u32> = live
                .values()
                .filter_map(|entry| entry.worker.pid())
                .collect();
            (live.len(), pids)
        };
        let resources = self.inner.process_collector.collect(&worker_pids);
        let upstream = self.inner.metrics.upstream_stats();
        PoolMetrics {
            ts_ms: now_ms(),
            running: gate.running,
            queued: self.inner.gate.queued_count(),
            idle: gate.max_concurrency.saturating_sub(gate.running),
            active_workers,
            max_concurrency: gate.max_concurrency,
            draining: gate.draining,
            draining_excess: gate.draining_excess,
            rss_mb: resources.rss_mb,
            open_fds: resources.open_fds,
            fd_limit: resources.fd_limit,
            upstream_url: cfg.upstream_url,
            upstream_healthy: upstream.healthy,
            upstream_p50_ms: upstream.p50_ms,
            upstream_p95_ms: upstream.p95_ms,
            upstream_429_1m: upstream.count_429_1m,
            upstream_err_rate_1m: upstream.err_rate_1m,
            upstream_last_status: upstream.last_status,
        }
    }

    pub fn start_background_tasks(&self) {
        if self
            .inner
            .background_started
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        let metrics_pool = self.clone();
        tokio::spawn(async move {
            metrics_pool.metrics_loop().await;
        });
        let upstream_pool = self.clone();
        tokio::spawn(async move {
            upstream_pool.upstream_loop().await;
        });
        let reaper_pool = self.clone();
        tokio::spawn(async move {
            reaper_pool.reaper_loop().await;
        });
        let sqlite_pool = self.clone();
        tokio::spawn(async move {
            sqlite_pool.sqlite_loop().await;
        });
    }

    async fn metrics_loop(&self) {
        let mut interval = tokio::time::interval(Duration::from_secs(METRICS_TICK_SECS));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            if self.inner.shutdown.load(Ordering::SeqCst) {
                break;
            }
            let sample = self.collect_metrics_snapshot();
            self.inner.metrics.record_snapshot(sample.clone());
            let payload = serde_json::to_value(&sample).unwrap_or(Value::Null);
            self.inner
                .events
                .publish(POOL_METRICS_EVENT_TYPE, None, None, payload);
        }
    }

    async fn upstream_loop(&self) {
        let mut interval = tokio::time::interval(Duration::from_secs(UPSTREAM_PROBE_INTERVAL_SECS));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            if self.inner.shutdown.load(Ordering::SeqCst) {
                break;
            }
            let upstream_url = self.config().upstream_url;
            let _ = self.inner.metrics.probe_upstream_once(&upstream_url).await;
        }
    }

    async fn reaper_loop(&self) {
        let mut interval = tokio::time::interval(Duration::from_secs(WORKER_REAPER_INTERVAL_SECS));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            if self.inner.shutdown.load(Ordering::SeqCst) {
                break;
            }
            self.reap_live_workers().await;
            self.reap_stale_sessions();
        }
    }

    fn reap_stale_sessions(&self) {
        let mut terminal: Vec<(String, i64)> = Vec::new();
        let session_runtimes: Vec<(String, Arc<SessionRuntime>)> =
            read_unpoison(&self.inner.sessions)
                .iter()
                .map(|(session_id, runtime)| (session_id.clone(), runtime.clone()))
                .collect();
        for (session_id, runtime) in session_runtimes {
            let summary = lock_unpoison(&runtime.summary);
            if summary.status.is_terminal() {
                terminal.push((session_id, summary.updated_at_ms));
            }
        }
        if terminal.len() <= RECENT_SESSION_LIMIT {
            return;
        }
        terminal.sort_by(|left, right| right.1.cmp(&left.1).then_with(|| left.0.cmp(&right.0)));
        let stale_ids: Vec<String> = terminal
            .into_iter()
            .skip(RECENT_SESSION_LIMIT)
            .map(|(session_id, _)| session_id)
            .collect();
        if stale_ids.is_empty() {
            return;
        }
        let in_use_ids: HashSet<String> = {
            let live = read_unpoison(&self.inner.live_workers);
            live.iter()
                .filter(|(_, entry)| entry.in_use.load(Ordering::SeqCst))
                .map(|(session_id, _)| session_id.clone())
                .collect()
        };
        let active_lock_ids: HashSet<String> = {
            let locks = lock_unpoison(&self.inner.session_locks);
            locks
                .iter()
                .filter(|(_, lock)| lock.try_lock().is_err())
                .map(|(session_id, _)| session_id.clone())
                .collect()
        };
        let removed: Vec<String> = {
            let mut sessions = write_unpoison(&self.inner.sessions);
            let mut removed = Vec::new();
            for session_id in stale_ids {
                if in_use_ids.contains(&session_id) || active_lock_ids.contains(&session_id) {
                    continue;
                }
                let is_terminal = sessions
                    .get(&session_id)
                    .map(|runtime| lock_unpoison(&runtime.summary).status.is_terminal())
                    .unwrap_or(false);
                if is_terminal && sessions.remove(&session_id).is_some() {
                    removed.push(session_id);
                }
            }
            removed
        };
        if removed.is_empty() {
            return;
        }
        {
            let mut locks = lock_unpoison(&self.inner.session_locks);
            for session_id in &removed {
                let removable = locks
                    .get(session_id)
                    .is_some_and(|lock| Arc::strong_count(lock) == 1 && lock.try_lock().is_ok());
                if removable {
                    locks.remove(session_id);
                }
            }
        }
        {
            let mut results = lock_unpoison(&self.inner.session_results);
            for session_id in &removed {
                results.remove(session_id);
            }
        }
        {
            let mut turns = lock_unpoison(&self.inner.session_turns);
            for session_id in &removed {
                turns.remove(session_id);
            }
        }
    }

    async fn sqlite_loop(&self) {
        let mut interval = tokio::time::interval(Duration::from_secs(SQLITE_ROTATE_INTERVAL_SECS));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        interval.tick().await;
        loop {
            interval.tick().await;
            if self.inner.shutdown.load(Ordering::SeqCst) {
                break;
            }
            let cfg = self.config();
            let storage = self.inner.storage.clone();
            let max_bytes = cfg.sqlite_max_mb.saturating_mul(1024 * 1024);
            let retention_days = cfg.sqlite_retention_days;
            match tokio::task::spawn_blocking(move || {
                storage.rotate_and_prune(max_bytes, retention_days)
            })
            .await
            {
                Ok(Ok(deleted)) => {
                    if deleted > 0 {
                        tracing::debug!(deleted, "sqlite retention rotation removed rows");
                    }
                }
                Ok(Err(err)) => {
                    tracing::warn!(error = %err, "sqlite retention rotation failed");
                }
                Err(err) => {
                    tracing::warn!(error = %err, "sqlite retention rotation task failed");
                }
            }
        }
    }

    async fn reap_live_workers(&self) {
        let now = now_ms_u64();
        let cfg = self.config();
        let ttl_ms = cfg.idle_ttl_secs.saturating_mul(1000);
        let max_live = cfg.max_live_workers.max(1);
        let removed_workers: Vec<Arc<AcpWorker>> = {
            let mut live = write_unpoison(&self.inner.live_workers);
            let mut removed = Vec::new();

            let exited_ids: Vec<String> = live
                .iter()
                .filter(|(_, entry)| {
                    !entry.in_use.load(Ordering::SeqCst) && entry.worker.is_exited()
                })
                .map(|(session_id, _)| session_id.clone())
                .collect();
            for session_id in exited_ids {
                if let Some(entry) = live.remove(&session_id) {
                    removed.push(entry.worker);
                }
            }

            let ttl_ids: Vec<String> = live
                .iter()
                .filter(|(_, entry)| {
                    let idle_ms = now.saturating_sub(entry.last_used_ms.load(Ordering::SeqCst));
                    !entry.in_use.load(Ordering::SeqCst) && idle_ms >= ttl_ms
                })
                .map(|(session_id, _)| session_id.clone())
                .collect();
            for session_id in ttl_ids {
                if let Some(entry) = live.remove(&session_id) {
                    removed.push(entry.worker);
                }
            }

            while live.len() > max_live {
                let oldest_id = live
                    .iter()
                    .filter(|(_, entry)| !entry.in_use.load(Ordering::SeqCst))
                    .min_by_key(|(_, entry)| entry.last_used_ms.load(Ordering::SeqCst))
                    .map(|(session_id, _)| session_id.clone());
                match oldest_id {
                    Some(session_id) => {
                        if let Some(entry) = live.remove(&session_id) {
                            removed.push(entry.worker);
                        }
                    }
                    None => break,
                }
            }
            removed
        };
        if !removed_workers.is_empty() {
            self.notify_worker_change();
            let shutdowns = removed_workers.iter().map(|worker| worker.shutdown());
            let _ = join_all(shutdowns).await;
        }
    }

    pub async fn shutdown_all(&self) {
        self.inner.shutdown.store(true, Ordering::SeqCst);
        let session_ids: Vec<String> = self
            .all_session_runtimes()
            .into_iter()
            .map(|runtime| lock_unpoison(&runtime.summary).session_id.clone())
            .collect();
        for session_id in &session_ids {
            let _ = self.cancel_session(session_id, Some("shutdown"));
        }
        // Give the same cancel-ack path used by the API a bounded chance to
        // observe `stopReason: "cancelled"` before any process is torn down.
        let deadline =
            tokio::time::Instant::now() + Duration::from_millis(SHUTDOWN_CANCEL_GRACE_MS);
        loop {
            let all_terminal = session_ids.iter().all(|session_id| {
                self.session_summary(session_id)
                    .map(|summary| summary.status.is_terminal())
                    .unwrap_or(true)
            });
            if all_terminal || tokio::time::Instant::now() >= deadline {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let workers: Vec<Arc<AcpWorker>> = {
            let mut live = write_unpoison(&self.inner.live_workers);
            live.drain().map(|(_, entry)| entry.worker).collect()
        };
        self.notify_worker_change();
        self.inner.batch_notify.notify_waiters();
        if !workers.is_empty() {
            let shutdowns = workers.iter().map(|worker| worker.shutdown());
            let _ = join_all(shutdowns).await;
        }
        let _ = self.inner.events.flush();
    }

    #[allow(clippy::too_many_arguments)]
    fn finish_session(
        &self,
        session_id: &str,
        status: WorkerStatus,
        exit_reason: Option<String>,
        last_summary: Option<&str>,
        tokens: Option<(u64, u64, u64)>,
        error_code: Option<&str>,
        error_message: Option<&str>,
        stderr_tail: Option<&str>,
    ) -> Option<SessionSummary> {
        let now = now_ms();
        let error_message = error_message
            .map(sanitize_error_message)
            .filter(|text| !text.trim().is_empty());
        let stderr_tail = stderr_tail.and_then(sanitize_stderr_tail);
        let summary = self.update_session(session_id, true, false, |summary| {
            summary.status = status;
            summary.cancelling = false;
            summary.auto_continue_active = false;
            summary.queue_rank = None;
            summary.active_tool = None;
            summary.active_turn_id = None;
            summary.pending_approval_count = 0;
            summary.ended_at_ms = Some(now);
            summary.updated_at_ms = now;
            summary.duration_ms = now.saturating_sub(summary.started_at_ms).max(0);
            summary.exit_reason = exit_reason;
            summary.error_code = None;
            summary.error_message = None;
            summary.stderr_tail = None;
            if let Some(text) = last_summary {
                if !text.trim().is_empty() {
                    summary.last_summary = tail_preview(text, SUMMARY_TAIL_CHARS);
                }
            }
            if status == WorkerStatus::Error {
                summary.error_code = error_code
                    .map(str::trim)
                    .filter(|code| !code.is_empty())
                    .map(str::to_string)
                    .or_else(|| summary.exit_reason.clone());
                summary.error_message = error_message.clone();
                summary.stderr_tail = stderr_tail;
                if summary.last_summary.trim().is_empty() {
                    let tail = summary
                        .error_message
                        .as_deref()
                        .map(|message| tail_preview(message, SUMMARY_TAIL_CHARS))
                        .unwrap_or_default();
                    if !tail.trim().is_empty() {
                        summary.last_summary = tail;
                    }
                }
            }
            if let Some((context_tokens, context_limit, output_tokens)) = tokens {
                if context_tokens > 0 {
                    summary.context_tokens = context_tokens;
                }
                if context_limit > 0 {
                    summary.context_limit = context_limit;
                }
                if output_tokens > 0 {
                    summary.output_tokens = output_tokens;
                }
            }
        })?;
        self.emit_session_lifecycle(&summary, error_message.as_deref());
        Some(summary)
    }

    fn take_cancel_reason(&self, session_id: &str) -> Option<String> {
        let runtime = self.session_runtime(session_id)?;
        let mut reason = lock_unpoison(&runtime.cancel_reason);
        reason.take()
    }

    fn notify_worker_change(&self) {
        let current = *self.inner.worker_change_tx.borrow();
        self.inner
            .worker_change_tx
            .send_replace(current.wrapping_add(1));
    }

    fn mark_abandoned_session_cancelled(&self, session_id: &str) {
        let Some(runtime) = self.session_runtime(session_id) else {
            return;
        };
        let now = now_ms();
        let summary = {
            let mut guard = lock_unpoison(&runtime.summary);
            if guard.status.is_terminal() {
                return;
            }
            guard.status = WorkerStatus::Cancelled;
            guard.cancelling = false;
            guard.active_tool = None;
            guard.active_turn_id = None;
            guard.exit_reason = Some(CANCEL_REASON_CLIENT_DISCONNECTED.to_string());
            guard.updated_at_ms = now;
            guard.ended_at_ms = Some(now);
            guard.duration_ms = now.saturating_sub(guard.started_at_ms).max(0);
            guard.clone()
        };
        if let Err(err) = self.inner.storage.upsert_session(&summary) {
            tracing::warn!(
                session_id = %summary.session_id,
                error = %err,
                "failed to persist session summary"
            );
        }
        self.emit_session_lifecycle(&summary, None);
        self.inner.batch_notify.notify_waiters();
    }
}

/// Aborts the cancel bridge and propagates cancellation to the underlying ACP
/// turn if `run_sync` is dropped before the turn completes normally.
struct RunSyncBridgeGuard {
    handle: Option<tokio::task::JoinHandle<()>>,
    runtime: Arc<SessionRuntime>,
    pool: WorkerPool,
    session_id: String,
    armed: bool,
}

impl Drop for RunSyncBridgeGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        if let Some(handle) = self.handle.take() {
            handle.abort();
        }
        let cancel_tx = lock_unpoison(&self.runtime.cancel_tx).clone();
        if let Some(sender) = cancel_tx {
            let _ = sender.send_replace(true);
        }
        self.pool.mark_abandoned_session_cancelled(&self.session_id);
    }
}

struct AcquiredWorker {
    worker: Arc<AcpWorker>,
    acp_session_id: String,
}

/// Ensures a live worker marked `in_use` is always released if the turn future
/// is dropped or cancelled before an explicit release/discard path runs.
struct LiveWorkerUseGuard<'a> {
    pool: &'a WorkerPool,
    session_id: &'a str,
    worker: Arc<AcpWorker>,
    armed: bool,
}

impl Drop for LiveWorkerUseGuard<'_> {
    fn drop(&mut self) {
        if self.armed {
            self.pool
                .abandon_live_worker_on_drop(self.session_id, &self.worker);
        }
    }
}

/// Finishes the spawn-flight registration on drop, so waiters can never block
/// forever when the spawning future is cancelled mid-spawn.
struct SpawnFlightGuard<'a> {
    pool: &'a WorkerPool,
    session_id: &'a str,
    armed: bool,
}

impl Drop for SpawnFlightGuard<'_> {
    fn drop(&mut self) {
        if self.armed {
            self.pool.finish_spawn_flight(self.session_id);
        }
    }
}

impl WorkerPool {
    async fn acquire_live_worker(
        &self,
        session_id: &str,
        target_cwd: &Path,
        provider: &str,
        model: &str,
        resume_existing: bool,
        mut cancel_rx: watch::Receiver<bool>,
    ) -> Result<AcquiredWorker, AcpError> {
        loop {
            if *cancel_rx.borrow() {
                return Err(AcpError::Cancelled);
            }
            let mut change_rx = self.inner.worker_change_tx.subscribe();
            let mut stale_workers: Vec<Arc<AcpWorker>> = Vec::new();
            let mut wait_live = false;
            let mut acquired: Option<AcquiredWorker> = None;

            {
                let mut live = write_unpoison(&self.inner.live_workers);
                if let Some(entry) = live.get(session_id) {
                    if entry.in_use.load(Ordering::SeqCst) {
                        wait_live = true;
                    } else if !entry.worker.is_exited()
                        && entry.target_cwd == target_cwd
                        && entry.provider == provider
                        && entry.model == model
                    {
                        entry.in_use.store(true, Ordering::SeqCst);
                        entry.last_used_ms.store(now_ms_u64(), Ordering::SeqCst);
                        acquired = Some(AcquiredWorker {
                            worker: entry.worker.clone(),
                            acp_session_id: entry.acp_session_id.clone(),
                        });
                    } else if let Some(removed) = live.remove(session_id) {
                        stale_workers.push(removed.worker);
                    }
                }
            }
            if let Some(acquired) = acquired {
                return Ok(acquired);
            }
            if !stale_workers.is_empty() {
                let shutdowns = stale_workers.iter().map(|worker| worker.shutdown());
                let _ = join_all(shutdowns).await;
            }
            if wait_live {
                tokio::select! {
                    _ = change_rx.changed() => {}
                    _ = wait_watch_true(&mut cancel_rx) => {
                        return Err(AcpError::Cancelled);
                    }
                }
                continue;
            }

            let flight_rx = {
                let mut inflight = lock_unpoison(&self.inner.spawn_inflight);
                if let Some(flight) = inflight.get(session_id) {
                    Some(flight.subscribe())
                } else {
                    let (flight_tx, _flight_rx) = watch::channel(false);
                    inflight.insert(session_id.to_string(), flight_tx);
                    None
                }
            };
            if let Some(mut flight_rx) = flight_rx {
                loop {
                    if *flight_rx.borrow() {
                        break;
                    }
                    tokio::select! {
                        changed = flight_rx.changed() => {
                            if changed.is_err() {
                                break;
                            }
                        }
                        _ = wait_watch_true(&mut cancel_rx) => {
                            return Err(AcpError::Cancelled);
                        }
                    }
                }
                continue;
            }

            let mut flight_guard = SpawnFlightGuard {
                pool: self,
                session_id,
                armed: true,
            };
            let spawn_result = self
                .spawn_worker_for_session(
                    session_id,
                    target_cwd,
                    provider,
                    model,
                    resume_existing,
                    cancel_rx.clone(),
                )
                .await;
            self.finish_spawn_flight(session_id);
            flight_guard.armed = false;
            match spawn_result {
                Ok(worker) => {
                    let worker = Arc::new(worker);
                    let acp_session_id = worker.acp_session_id().to_string();
                    let entry = LiveWorkerEntry {
                        worker: worker.clone(),
                        acp_session_id: acp_session_id.clone(),
                        provider: provider.to_string(),
                        model: model.to_string(),
                        target_cwd: target_cwd.to_path_buf(),
                        in_use: AtomicBool::new(true),
                        last_used_ms: AtomicU64::new(now_ms_u64()),
                    };
                    {
                        let mut live = write_unpoison(&self.inner.live_workers);
                        live.insert(session_id.to_string(), entry);
                    }
                    self.notify_worker_change();
                    return Ok(AcquiredWorker {
                        worker,
                        acp_session_id,
                    });
                }
                Err(err) => {
                    self.notify_worker_change();
                    return Err(err);
                }
            }
        }
    }

    async fn spawn_worker_for_session(
        &self,
        session_id: &str,
        target_cwd: &Path,
        provider: &str,
        model: &str,
        resume_existing: bool,
        mut cancel_rx: watch::Receiver<bool>,
    ) -> Result<AcpWorker, AcpError> {
        let cfg = self.config();
        let jitter_ms = cfg.spawn_jitter_ms;
        if jitter_ms > 0 {
            let delay_ms = rand::thread_rng().gen_range(0..=jitter_ms);
            if delay_ms > 0 {
                let sleep = tokio::time::sleep(Duration::from_millis(delay_ms));
                tokio::pin!(sleep);
                tokio::select! {
                    biased;
                    _ = &mut sleep => {}
                    _ = wait_watch_true(&mut cancel_rx) => {
                        return Err(AcpError::Cancelled);
                    }
                }
            }
        }
        let overlay_path = {
            let guard = read_unpoison(&self.inner.overlay_path);
            guard.clone()
        };
        let provider = provider.trim();
        let model = model.trim();
        let resume_acp_id = if resume_existing {
            self.session_summary(session_id)
                .and_then(|summary| summary.acp_session_id)
                .filter(|id| !id.trim().is_empty())
                .or_else(|| Some(session_id.to_string()))
        } else {
            None
        };
        let spawn_config = AcpSpawnConfig {
            dsh_bin: cfg.dsh_bin,
            cwd: target_cwd.to_path_buf(),
            overlay_path,
            session_id: resume_acp_id,
            provider: if provider.is_empty() {
                None
            } else {
                Some(provider.to_string())
            },
            model: if model.is_empty() {
                None
            } else {
                Some(model.to_string())
            },
        };
        let worker = AcpWorker::spawn(spawn_config).await?;
        worker.set_response_idle_timeout_ms(cfg.response_idle_timeout_ms);
        Ok(worker)
    }

    fn finish_spawn_flight(&self, session_id: &str) {
        let flight = {
            let mut inflight = lock_unpoison(&self.inner.spawn_inflight);
            inflight.remove(session_id)
        };
        if let Some(flight_tx) = flight {
            let _ = flight_tx.send_replace(true);
        }
        self.notify_worker_change();
    }

    fn release_live_worker(&self, session_id: &str, worker: &Arc<AcpWorker>) {
        let released = {
            let mut live = write_unpoison(&self.inner.live_workers);
            if let Some(entry) = live.get_mut(session_id) {
                if Arc::ptr_eq(&entry.worker, worker) {
                    entry.in_use.store(false, Ordering::SeqCst);
                    entry.last_used_ms.store(now_ms_u64(), Ordering::SeqCst);
                    true
                } else {
                    false
                }
            } else {
                false
            }
        };
        if released {
            self.notify_worker_change();
        } else {
            let worker = worker.clone();
            tokio::spawn(async move {
                let _ = worker.shutdown().await;
            });
        }
    }

    async fn discard_live_worker(&self, session_id: &str, worker: &Arc<AcpWorker>) {
        let removed = {
            let mut live = write_unpoison(&self.inner.live_workers);
            let matches = live
                .get(session_id)
                .map(|entry| Arc::ptr_eq(&entry.worker, worker))
                .unwrap_or(false);
            if matches {
                live.remove(session_id).is_some()
            } else {
                false
            }
        };
        if removed {
            self.notify_worker_change();
        }
        let _ = worker.shutdown().await;
    }

    fn abandon_live_worker_on_drop(&self, session_id: &str, worker: &Arc<AcpWorker>) {
        let removed = {
            let mut live = write_unpoison(&self.inner.live_workers);
            let matches = live
                .get(session_id)
                .map(|entry| Arc::ptr_eq(&entry.worker, worker))
                .unwrap_or(false);
            if matches {
                live.remove(session_id).is_some()
            } else {
                false
            }
        };
        if removed {
            self.notify_worker_change();
        }
        let worker = worker.clone();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let _ = worker.shutdown().await;
            });
        }
    }

    async fn create_worktree(
        &self,
        session_id: &str,
        cwd: &Path,
    ) -> Result<Option<WorktreeInfo>, PoolError> {
        let top_output = match tokio::process::Command::new("git")
            .arg("rev-parse")
            .arg("--show-toplevel")
            .current_dir(cwd)
            .output()
            .await
        {
            Ok(output) if output.status.success() => output,
            Ok(_) => return Ok(None),
            Err(err) => {
                tracing::debug!(
                    session_id = %session_id,
                    error = %err,
                    "git repository check failed; running without worktree isolation"
                );
                return Ok(None);
            }
        };
        let top = String::from_utf8_lossy(&top_output.stdout)
            .trim()
            .to_string();
        if top.is_empty() {
            return Ok(None);
        }
        let repo_root = std::fs::canonicalize(&top).unwrap_or_else(|_| PathBuf::from(&top));
        let raw_id = Uuid::new_v4().simple().to_string();
        let short_id = &raw_id[..8];
        let branch = format!("dsh-nexus/{short_id}");
        let worktree_base = std::env::temp_dir().join("dsh-nexus-worktrees");
        std::fs::create_dir_all(&worktree_base).map_err(|err| {
            PoolError::Internal(format!("unable to create worktree base directory: {err}"))
        })?;
        let worktree_dir = worktree_base.join(short_id);
        if worktree_dir.exists() {
            return Err(PoolError::Internal(format!(
                "worktree path already exists: {}",
                worktree_dir.display()
            )));
        }
        let output = tokio::process::Command::new("git")
            .current_dir(&repo_root)
            .arg("worktree")
            .arg("add")
            .arg("-b")
            .arg(&branch)
            .arg(&worktree_dir)
            .arg("HEAD")
            .output()
            .await
            .map_err(|err| {
                PoolError::Internal(format!("failed to invoke git worktree add: {err}"))
            })?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(PoolError::Internal(format!(
                "git worktree add failed: {}",
                truncate_chars(stderr.trim(), 300)
            )));
        }
        let path = std::fs::canonicalize(&worktree_dir).unwrap_or(worktree_dir);
        tracing::debug!(
            session_id = %session_id,
            worktree_path = %path.display(),
            worktree_branch = %branch,
            "created isolated git worktree"
        );
        Ok(Some(WorktreeInfo {
            path,
            branch,
            repo_root,
        }))
    }

    pub async fn cleanup_worktree(&self, session_id: &str) -> Result<(), PoolError> {
        let Some(runtime) = self.session_runtime(session_id) else {
            return Ok(());
        };
        let (worktree_path, repo_root) = {
            let summary = lock_unpoison(&runtime.summary).clone();
            let repo_root = lock_unpoison(&runtime.worktree_repo_root).clone();
            (summary.worktree_path, repo_root)
        };
        let Some(worktree_path) = worktree_path else {
            return Ok(());
        };
        let path = PathBuf::from(&worktree_path);
        if !path.exists() {
            return Ok(());
        }
        let mut command = tokio::process::Command::new("git");
        if let Some(repo_root) = repo_root {
            command.current_dir(repo_root);
        } else {
            command.current_dir(&path);
        }
        command
            .arg("worktree")
            .arg("remove")
            .arg("--force")
            .arg(&path);
        let output = command.output().await.map_err(|err| {
            PoolError::Internal(format!("failed to invoke git worktree remove: {err}"))
        })?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(PoolError::Internal(format!(
                "git worktree remove failed: {}",
                truncate_chars(stderr.trim(), 300)
            )));
        }
        Ok(())
    }

    async fn maybe_auto_cleanup_worktree(&self, session_id: &str) {
        if !worktree_cleanup_enabled() {
            return;
        }
        let has_worktree = self
            .session_summary(session_id)
            .and_then(|summary| summary.worktree_path)
            .is_some();
        if !has_worktree {
            return;
        }
        if let Err(err) = self.cleanup_worktree(session_id).await {
            tracing::warn!(
                session_id = %session_id,
                error = %err,
                "automatic worktree cleanup failed"
            );
        }
    }
}

fn lock_unpoison<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn read_unpoison<T>(lock: &RwLock<T>) -> RwLockReadGuard<'_, T> {
    lock.read().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn write_unpoison<T>(lock: &RwLock<T>) -> RwLockWriteGuard<'_, T> {
    lock.write()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

async fn wait_watch_true(rx: &mut watch::Receiver<bool>) {
    if *rx.borrow() {
        return;
    }
    loop {
        if rx.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
        if *rx.borrow() {
            return;
        }
    }
}

const DEFAULT_CONTINUATION_PROMPT: &str =
    "Your previous turn was truncated or stopped after reasoning without emitting the final answer. Continue directly from where you left off and provide the complete final result concisely without repeating completed tool calls.";
const TRUNCATED_TOOL_JSON_CONTINUATION_PROMPT: &str =
    "Your previous tool call failed because its JSON arguments were truncated mid-output. Do NOT emit a single large tool-call payload; split the action into smaller steps (under 60 lines per edit/command) and continue to finish the task concisely.";

fn is_recoverable_truncated_tool_json_error(err: &AcpError) -> bool {
    match err {
        AcpError::Rpc {
            code: -32603,
            message,
        } => {
            let lower = message.to_ascii_lowercase();
            let truncated_json = lower.contains("unterminated string in json")
                || lower.contains("unexpected end of json")
                || lower.contains("eof while parsing")
                || lower.contains("invalid json");
            truncated_json && lower.contains("tool call")
        }
        _ => false,
    }
}

fn classify_cancel_reason(error: &AcpError, recorded: Option<String>) -> String {
    if matches!(error, AcpError::TimedOut) {
        return CANCEL_REASON_TIMEOUT.to_string();
    }
    if matches!(error, AcpError::IdleTimedOut) {
        return "idle_timeout".to_string();
    }
    recorded
        .map(|reason| reason.trim().to_string())
        .filter(|reason| !reason.is_empty())
        .unwrap_or_else(|| CANCEL_REASON_USER_CANCELLED.to_string())
}

impl WorkerPool {
    /// Claims the cancel reason once. A bridge-triggered client disconnect must
    /// never overwrite an explicit reason such as `batch_cancel`/`shutdown`, and
    /// an HTTP cancel without a reason must not overwrite `client_disconnected`.
    fn mark_cancel_reason_if_absent(&self, session_id: &str, reason: &str) -> bool {
        let Some(runtime) = self.session_runtime(session_id) else {
            return false;
        };
        let mut cancel_reason = lock_unpoison(&runtime.cancel_reason);
        if cancel_reason.is_some() {
            return false;
        }
        *cancel_reason = Some(reason.to_string());
        true
    }

    fn apply_client_disconnect(&self, session_id: &str) {
        let Some(summary) = self.session_summary(session_id) else {
            return;
        };
        if summary.status.is_terminal() {
            return;
        }
        let marked =
            self.mark_cancel_reason_if_absent(session_id, CANCEL_REASON_CLIENT_DISCONNECTED);
        if marked {
            tracing::warn!(
                session_id = %session_id,
                cancel_reason = %CANCEL_REASON_CLIENT_DISCONNECTED,
                "client disconnected during an active turn; cancelling session"
            );
        }
        let now = now_ms();
        let _ = self.update_session(session_id, true, false, |summary| {
            summary.cancelling = true;
            summary.updated_at_ms = now;
            summary.duration_ms = now.saturating_sub(summary.started_at_ms).max(0);
        });
        let _ = self.expire_session_approvals(session_id, CANCEL_REASON_CLIENT_DISCONNECTED);
    }

    fn spawn_cancel_bridge(
        &self,
        session_id: &str,
        mut source: watch::Receiver<bool>,
        target: watch::Sender<bool>,
    ) -> tokio::task::JoinHandle<()> {
        let pool = self.clone();
        let session_id = session_id.to_string();
        tokio::spawn(async move {
            if *source.borrow() {
                pool.apply_client_disconnect(&session_id);
                let _ = target.send_replace(true);
                return;
            }
            loop {
                match source.changed().await {
                    Ok(()) => {
                        if *source.borrow() {
                            pool.apply_client_disconnect(&session_id);
                            let _ = target.send_replace(true);
                            break;
                        }
                    }
                    Err(_) => {
                        std::future::pending::<()>().await;
                    }
                }
            }
        })
    }
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn now_ms_u64() -> u64 {
    u64::try_from(now_ms()).unwrap_or(0)
}

fn allocate_session_id() -> String {
    format!("dsh_{}", Uuid::new_v4().simple())
}

fn allocate_batch_id() -> String {
    format!("batch_{}", Uuid::new_v4().simple())
}

fn resolve_cwd(raw: Option<&str>) -> Result<PathBuf, PoolError> {
    let path = match raw.map(str::trim).filter(|value| !value.is_empty()) {
        Some(text) => PathBuf::from(text),
        None => std::env::current_dir().map_err(|err| {
            PoolError::Internal(format!("unable to read current directory: {err}"))
        })?,
    };
    let canonical = std::fs::canonicalize(&path).map_err(|err| {
        PoolError::InvalidRequest(format!("cwd is not accessible ({}): {err}", path.display()))
    })?;
    if !canonical.is_dir() {
        return Err(PoolError::InvalidRequest(format!(
            "cwd is not a directory: {}",
            canonical.display()
        )));
    }
    Ok(canonical)
}

fn workspace_key_for(cwd: &Path) -> String {
    std::fs::canonicalize(cwd)
        .unwrap_or_else(|_| cwd.to_path_buf())
        .to_string_lossy()
        .into_owned()
}

fn effective_value(explicit: Option<&str>, configured: &str) -> String {
    match explicit.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => value.to_string(),
        None => configured.trim().to_string(),
    }
}

#[allow(clippy::too_many_arguments)]
fn build_initial_summary(
    session_id: String,
    batch_id: Option<String>,
    mode: SessionMode,
    cwd: &Path,
    workspace_key: &str,
    provider: &str,
    model: &str,
    prompt: &str,
    now: i64,
) -> SessionSummary {
    SessionSummary {
        session_id,
        acp_session_id: None,
        batch_id,
        label: None,
        status: WorkerStatus::Queued,
        mode,
        cwd: cwd.to_string_lossy().into_owned(),
        workspace_key: workspace_key.to_string(),
        worktree_path: None,
        worktree_branch: None,
        provider: provider.to_string(),
        model: model.to_string(),
        queue_rank: None,
        started_at_ms: now,
        updated_at_ms: now,
        ended_at_ms: None,
        duration_ms: 0,
        prompt_preview: prompt_preview(prompt),
        last_summary: String::new(),
        last_thought_preview: None,
        stop_reason: None,
        truncated_incomplete: false,
        continuation_rounds: 0,
        auto_continue_rounds: 0,
        auto_continue_active: false,
        thought_chars: 0,
        message_chars: 0,
        auth_enabled: false,
        active_tool: None,
        active_turn_id: None,
        tool_call_count: 0,
        context_tokens: 0,
        context_limit: 0,
        output_tokens: 0,
        exit_reason: None,
        error_code: None,
        error_message: None,
        stderr_tail: None,
        cancelling: false,
        pending_approval_count: 0,
        pid: None,
    }
}

#[allow(clippy::too_many_arguments)]
fn reset_summary_for_turn(
    summary: &mut SessionSummary,
    req: &RunTaskRequest,
    cwd: &Path,
    workspace_key: &str,
    provider: &str,
    model: &str,
    mode: SessionMode,
    batch_id: Option<String>,
    now: i64,
) {
    summary.batch_id = batch_id;
    summary.status = WorkerStatus::Queued;
    summary.mode = mode;
    summary.cwd = cwd.to_string_lossy().into_owned();
    summary.workspace_key = workspace_key.to_string();
    summary.worktree_path = None;
    summary.worktree_branch = None;
    summary.provider = provider.to_string();
    summary.model = model.to_string();
    summary.queue_rank = None;
    summary.started_at_ms = now;
    summary.updated_at_ms = now;
    summary.ended_at_ms = None;
    summary.duration_ms = 0;
    summary.prompt_preview = prompt_preview(&req.prompt);
    summary.last_summary = String::new();
    summary.last_thought_preview = None;
    summary.stop_reason = None;
    summary.truncated_incomplete = false;
    summary.continuation_rounds = 0;
    summary.auto_continue_rounds = 0;
    summary.auto_continue_active = false;
    summary.thought_chars = 0;
    summary.message_chars = 0;
    summary.active_tool = None;
    summary.active_turn_id = None;
    summary.tool_call_count = 0;
    summary.context_tokens = 0;
    summary.context_limit = 0;
    summary.output_tokens = 0;
    summary.exit_reason = None;
    summary.error_code = None;
    summary.error_message = None;
    summary.stderr_tail = None;
    summary.cancelling = false;
    summary.pending_approval_count = 0;
    summary.pid = None;
}

fn prompt_preview(raw: &str) -> String {
    let compact = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    truncate_chars(&compact, PREVIEW_CHARS)
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        text.to_string()
    } else {
        text.chars().take(max_chars).collect()
    }
}

fn tail_preview(text: &str, max_chars: usize) -> String {
    let chars: Vec<char> = text.chars().collect();
    let start = chars.len().saturating_sub(max_chars);
    chars[start..].iter().collect()
}

/// Sanitizes one line of diagnostics while preserving its readable structure.
pub(crate) fn sanitize_error_line(raw: &str) -> String {
    let mut redact_next = false;
    let mut tokens: Vec<String> = Vec::new();
    for token in raw.split_whitespace() {
        if redact_next {
            // Keep the authentication scheme readable, but never the credential
            // that follows it (e.g. `Authorization: Basic <secret>`).
            if is_auth_scheme_token(token) {
                tokens.push(token.to_string());
                continue;
            }
            tokens.push(ERROR_SUMMARY_REDACTED.to_string());
            redact_next = false;
            continue;
        }
        if is_auth_scheme_token(token) {
            tokens.push(token.to_string());
            redact_next = true;
            continue;
        }
        if let Some((name, value)) = token.split_once(':') {
            if crate::config::is_sensitive_key(name) && is_auth_scheme_token(value) {
                tokens.push(token.to_string());
                redact_next = true;
                continue;
            }
            if value.is_empty()
                && (crate::config::is_sensitive_key(name) || name.eq_ignore_ascii_case("bearer"))
            {
                tokens.push(token.to_string());
                redact_next = true;
                continue;
            }
        }
        if carries_url_credentials(token) {
            tokens.push(ERROR_SUMMARY_REDACTED.to_string());
            continue;
        }
        let redacted_assignment = redact_assignment_secret(token);
        if redacted_assignment.as_str() != token {
            tokens.push(redacted_assignment);
            continue;
        }
        if carries_secret_token_prefix(token) {
            tokens.push(ERROR_SUMMARY_REDACTED.to_string());
            continue;
        }
        tokens.push(token.to_string());
    }
    tokens.join(" ")
}

fn is_auth_scheme_token(token: &str) -> bool {
    matches!(
        token
            .trim()
            .trim_matches(|ch: char| !ch.is_ascii_alphabetic())
            .to_ascii_lowercase()
            .as_str(),
        "bearer" | "basic" | "token"
    )
}

/// Sanitizes an error into a readable, multiline, length-bounded message with
/// inline credentials scrubbed, so it is safe to log or ship to the UI.
pub(crate) fn sanitize_error_message(raw: &str) -> String {
    let sanitized = raw
        .lines()
        .map(sanitize_error_line)
        .collect::<Vec<_>>()
        .join("\n");
    bound_error_chars(sanitized.trim(), ERROR_SUMMARY_MAX_CHARS)
}

/// Sanitizes a worker stderr tail, keeping the newest characters when bounded.
pub(crate) fn sanitize_stderr_tail(raw: &str) -> Option<String> {
    let sanitized = raw
        .lines()
        .map(sanitize_error_line)
        .collect::<Vec<_>>()
        .join("\n");
    let trimmed = sanitized.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(tail_preview(trimmed, ERROR_SUMMARY_MAX_CHARS))
}

fn bound_error_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let keep = max_chars.saturating_sub(3);
    let mut bounded: String = text.chars().take(keep).collect();
    bounded.push_str("...");
    bounded
}

fn carries_secret_token_prefix(token: &str) -> bool {
    let candidate = token
        .rsplit_once('=')
        .map(|(_, value)| value)
        .unwrap_or(token)
        .trim_matches(|ch: char| !ch.is_ascii_alphanumeric() && !matches!(ch, '-' | '_'))
        .to_ascii_lowercase();
    SECRET_TOKEN_PREFIXES
        .iter()
        .any(|prefix| candidate.starts_with(*prefix))
}

fn carries_url_credentials(token: &str) -> bool {
    token.contains("://") && token.contains('@')
}

fn redact_assignment_secret(token: &str) -> String {
    let Some((name, value, separator)) = token
        .split_once('=')
        .map(|(name, value)| (name, value, '='))
        .or_else(|| {
            token
                .split_once(':')
                .map(|(name, value)| (name, value, ':'))
        })
    else {
        return token.to_string();
    };
    if value.is_empty()
        || (!crate::config::is_sensitive_key(name) && !name.eq_ignore_ascii_case("bearer"))
    {
        return token.to_string();
    }
    format!("{name}{separator}{ERROR_SUMMARY_REDACTED}")
}

fn ready_sessions(sessions: &[SessionSummary]) -> Vec<SessionSummary> {
    // `wait_mode="any"` and `dsh_wait_any` promise a terminal session. An
    // approval pause is actionable but not terminal, so it must not satisfy
    // the wait contract (poll/snapshot remain the way to surface approvals).
    sessions
        .iter()
        .filter(|summary| summary.status.is_terminal())
        .cloned()
        .collect()
}

fn conflicts_equal(left: &[WorkspaceConflict], right: &[WorkspaceConflict]) -> bool {
    left.len() == right.len()
        && left.iter().zip(right.iter()).all(|(a, b)| {
            a.workspace_key == b.workspace_key
                && a.cwd == b.cwd
                && a.severity == b.severity
                && a.session_ids == b.session_ids
        })
}

pub fn is_write_tool_name(tool_name: &str) -> bool {
    let normalized = tool_name
        .trim()
        .to_ascii_lowercase()
        .replace([' ', '-', '.'], "_");
    const FRAGMENTS: &[&str] = &[
        "write",
        "edit",
        "patch",
        "bash",
        "shell",
        "run_command",
        "exec",
        "delete",
        "rm",
        "mv",
        "move",
        "command",
    ];
    FRAGMENTS
        .iter()
        .any(|fragment| normalized.contains(*fragment))
}

fn is_terminal_tool_status(status: &str) -> bool {
    matches!(
        status.trim().to_ascii_lowercase().as_str(),
        "completed"
            | "complete"
            | "done"
            | "failed"
            | "error"
            | "cancelled"
            | "canceled"
            | "success"
    )
}

fn pattern_matches_ci(pattern: &str, text: &str) -> bool {
    let pattern = pattern.trim().to_ascii_lowercase();
    if pattern.is_empty() {
        return false;
    }
    let text_lower = text.to_ascii_lowercase();
    if pattern.contains('*') || pattern.contains('?') {
        glob_match(&pattern, &text_lower)
    } else {
        text_lower.contains(&pattern)
    }
}

fn tool_pattern_matches(pattern: &str, tool: &str) -> bool {
    let pattern = pattern.trim().to_ascii_lowercase();
    if pattern.is_empty() {
        return false;
    }
    let direct = tool.trim().to_ascii_lowercase();
    let normalized = direct.replace([' ', '-'], "_");
    if pattern.contains('*') || pattern.contains('?') {
        glob_match(&pattern, &direct) || glob_match(&pattern, &normalized)
    } else {
        pattern == direct || pattern == normalized
    }
}

fn glob_match(pattern: &str, text: &str) -> bool {
    let pattern: Vec<char> = pattern.chars().collect();
    let text: Vec<char> = text.chars().collect();
    let mut pi = 0usize;
    let mut ti = 0usize;
    let mut star: Option<usize> = None;
    let mut star_text = 0usize;
    while ti < text.len() {
        if pi < pattern.len() && (pattern[pi] == '?' || pattern[pi] == text[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < pattern.len() && pattern[pi] == '*' {
            star = Some(pi);
            star_text = ti;
            pi += 1;
        } else if let Some(star_index) = star {
            pi = star_index + 1;
            star_text += 1;
            ti = star_text;
        } else {
            return false;
        }
    }
    while pi < pattern.len() && pattern[pi] == '*' {
        pi += 1;
    }
    pi == pattern.len()
}

fn first_string_field(scope: &Value, keys: &[&str]) -> Option<String> {
    let object = scope.as_object()?;
    for key in keys {
        if let Some(value) = object.get(*key).and_then(Value::as_str) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn permission_scope(params: &Value) -> &Value {
    params
        .get("toolCall")
        .or_else(|| params.get("tool_call"))
        .filter(|value| value.is_object())
        .unwrap_or(params)
}

fn permission_tool_name(params: &Value) -> String {
    let scope = permission_scope(params);
    first_string_field(scope, &["toolName", "tool_name", "name", "title"])
        .or_else(|| first_string_field(params, &["toolName", "tool_name", "name", "title"]))
        .unwrap_or_else(|| "unknown_tool".to_string())
}

fn permission_tool_kind(params: &Value) -> Option<String> {
    let scope = permission_scope(params);
    first_string_field(scope, &["kind", "toolKind", "tool_kind"])
}

fn permission_tool_args(params: &Value) -> Value {
    let scope = permission_scope(params);
    ["rawInput", "raw_input", "input", "args", "arguments"]
        .iter()
        .find_map(|key| scope.get(*key))
        .or_else(|| {
            ["rawInput", "raw_input", "input", "args", "arguments"]
                .iter()
                .find_map(|key| params.get(*key))
        })
        .cloned()
        .unwrap_or_else(|| json!({}))
}

fn permission_summary_text(params: &Value, tool_name: &str) -> String {
    let scope = permission_scope(params);
    first_string_field(scope, &["summary", "description", "title"])
        .or_else(|| first_string_field(params, &["summary", "description"]))
        .map(|text| truncate_chars(&text, 200))
        .unwrap_or_else(|| format!("Tool '{tool_name}' requests permission"))
}

fn permission_cwd(params: &Value) -> Option<String> {
    let scope = permission_scope(params);
    first_string_field(scope, &["cwd", "workingDirectory", "working_directory"])
        .or_else(|| first_string_field(params, &["cwd", "workingDirectory", "working_directory"]))
}

fn permission_outcome(decision: ApprovalDecision, params: &Value) -> Value {
    let wanted: &[&str] = match decision {
        ApprovalDecision::AllowOnce => &["allow_once", "allow", "approve", "approved"],
        ApprovalDecision::RejectOnce => &["reject_once", "reject", "deny", "denied"],
        ApprovalDecision::Cancelled => return json!({"outcome": "cancelled"}),
    };

    let mut selected: Option<String> = None;
    if let Some(options) = params.get("options").and_then(Value::as_array) {
        for option in options {
            let option_id = first_string_field(option, &["optionId", "option_id", "id", "value"]);
            let option_kind = first_string_field(option, &["kind", "type"]);
            let matched = [option_id.as_deref(), option_kind.as_deref()]
                .into_iter()
                .flatten()
                .any(|candidate| {
                    let lower = candidate.to_ascii_lowercase().replace('-', "_");
                    wanted.iter().any(|want| lower == *want)
                });
            if matched {
                selected = option_id.or(option_kind);
                if selected.is_some() {
                    break;
                }
            }
        }
    }
    let fallback = match decision {
        ApprovalDecision::AllowOnce => "allow_once",
        ApprovalDecision::RejectOnce => "reject_once",
        ApprovalDecision::Cancelled => "cancelled",
    };
    json!({
        "outcome": "selected",
        "optionId": selected.unwrap_or_else(|| fallback.to_string()),
    })
}

fn spawn_permission_responder(worker: Arc<AcpWorker>, rpc_id: Value, outcome: Value) {
    tokio::spawn(async move {
        if let Err(err) = worker.respond_permission(rpc_id, outcome).await {
            tracing::debug!(
                error = %err,
                "failed to write permission response to ACP worker"
            );
        }
    });
}

fn worktree_cleanup_enabled() -> bool {
    match std::env::var("DSH_NEXUS_WORKTREE_CLEANUP") {
        Ok(value) => matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "cleanup" | "remove"
        ),
        Err(_) => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::TempDir;

    fn test_pool() -> (WorkerPool, TempDir) {
        let dir = tempfile::tempdir().expect("create tempdir");
        let storage = Storage::open(&dir.path().join("pool-tests.db")).expect("open test storage");
        let events = EventBus::new(storage.clone(), 128);
        let config = RuntimeConfig::default();
        (
            WorkerPool::new(config, storage, events, MetricsCollector::new()),
            dir,
        )
    }

    fn seed_runtime(
        pool: &WorkerPool,
        session_id: &str,
        context_tokens: u64,
        context_limit: u64,
        output_tokens: u64,
    ) -> Arc<SessionRuntime> {
        let cwd = std::env::temp_dir();
        let now = now_ms();
        let workspace_key = workspace_key_for(&cwd);
        let mut summary = build_initial_summary(
            session_id.to_string(),
            None,
            SessionMode::Sync,
            &cwd,
            &workspace_key,
            "test-provider",
            "test-model",
            "test prompt",
            now,
        );
        summary.status = WorkerStatus::Thinking;
        summary.context_tokens = context_tokens;
        summary.context_limit = context_limit;
        summary.output_tokens = output_tokens;
        let (cancel_tx, _cancel_rx) = watch::channel(false);
        let runtime = Arc::new(SessionRuntime {
            summary: Mutex::new(summary),
            cancel_tx: Mutex::new(Some(cancel_tx)),
            cancel_reason: Mutex::new(None),
            queue_ticket: AtomicU64::new(0),
            worktree_repo_root: Mutex::new(None),
        });
        pool.insert_runtime(session_id, runtime.clone());
        runtime
    }

    #[test]
    fn cancel_session_defaults_to_user_cancelled_and_keeps_explicit_reasons() {
        let (pool, _dir) = test_pool();
        seed_runtime(&pool, "sess-default", 0, 0, 0);
        let response = pool.cancel_session("sess-default", None);
        assert_eq!(response.status, CANCEL_STATUS_CANCELLING);
        assert_eq!(
            pool.take_cancel_reason("sess-default").as_deref(),
            Some(CANCEL_REASON_USER_CANCELLED)
        );

        seed_runtime(&pool, "sess-explicit", 0, 0, 0);
        let _ = pool.cancel_session("sess-explicit", Some("shutdown"));
        assert_eq!(
            pool.take_cancel_reason("sess-explicit").as_deref(),
            Some("shutdown")
        );
    }

    #[test]
    fn cancel_reason_classification_distinguishes_client_user_and_timeout() {
        assert_eq!(
            classify_cancel_reason(&AcpError::Cancelled, None),
            CANCEL_REASON_USER_CANCELLED
        );
        assert_eq!(
            classify_cancel_reason(
                &AcpError::Cancelled,
                Some("client_disconnected".to_string()),
            ),
            CANCEL_REASON_CLIENT_DISCONNECTED
        );
        assert_eq!(
            classify_cancel_reason(&AcpError::Cancelled, Some("batch_cancel".to_string())),
            "batch_cancel"
        );
        assert_eq!(
            classify_cancel_reason(&AcpError::TimedOut, None),
            CANCEL_REASON_TIMEOUT
        );
        assert_eq!(
            classify_cancel_reason(&AcpError::TimedOut, Some("client_disconnected".to_string())),
            CANCEL_REASON_TIMEOUT
        );
        assert_eq!(
            classify_cancel_reason(&AcpError::Cancelled, Some("   ".to_string())),
            CANCEL_REASON_USER_CANCELLED
        );
    }

    #[tokio::test]
    async fn cancel_bridge_marks_client_disconnected_once() {
        let (pool, _dir) = test_pool();
        let runtime = seed_runtime(&pool, "sess-bridge", 0, 0, 0);
        let (source_tx, source_rx) = watch::channel(false);
        let target_tx = lock_unpoison(&runtime.cancel_tx)
            .clone()
            .expect("cancel sender");
        let mut target_rx = target_tx.subscribe();
        let handle = pool.spawn_cancel_bridge("sess-bridge", source_rx, target_tx);

        let _ = source_tx.send_replace(true);
        tokio::time::timeout(Duration::from_secs(1), wait_watch_true(&mut target_rx))
            .await
            .expect("cancel bridge did not forward the signal");
        handle.await.expect("join cancel bridge");

        // A reason-less HTTP cancel must not overwrite the recorded disconnect.
        let _ = pool.cancel_session("sess-bridge", None);
        assert_eq!(
            pool.take_cancel_reason("sess-bridge").as_deref(),
            Some(CANCEL_REASON_CLIENT_DISCONNECTED)
        );
        assert!(lock_unpoison(&runtime.summary).cancelling);
    }

    #[test]
    fn usage_update_and_finish_session_preserve_positive_counts() {
        let (pool, _dir) = test_pool();
        seed_runtime(&pool, "sess-usage", 10, 100, 5);

        pool.handle_acp_event(
            "sess-usage",
            "turn-usage",
            AcpEvent::UsageUpdate {
                usage: json!({}),
                context_tokens: 0,
                context_limit: 0,
                output_tokens: 0,
            },
        );
        let summary = pool.session_summary("sess-usage").expect("session summary");
        assert_eq!(summary.context_tokens, 10);
        assert_eq!(summary.context_limit, 100);
        assert_eq!(summary.output_tokens, 5);

        pool.handle_acp_event(
            "sess-usage",
            "turn-usage",
            AcpEvent::UsageUpdate {
                usage: json!({"used": 20, "size": 200}),
                context_tokens: 20,
                context_limit: 0,
                output_tokens: 8,
            },
        );
        let summary = pool.session_summary("sess-usage").expect("session summary");
        assert_eq!(summary.context_tokens, 20);
        assert_eq!(summary.context_limit, 100);
        assert_eq!(summary.output_tokens, 8);

        let finished = pool
            .finish_session(
                "sess-usage",
                WorkerStatus::Completed,
                Some("completed".to_string()),
                None,
                Some((0, 0, 0)),
                None,
                None,
                None,
            )
            .expect("finished session");
        assert_eq!(finished.context_tokens, 20);
        assert_eq!(finished.context_limit, 100);
        assert_eq!(finished.output_tokens, 8);
    }

    #[test]
    fn sanitize_error_message_preserves_long_multiline_diagnostics() {
        let filler = "trace ".repeat(800);
        let raw = format!(
            "worker failed\n{filler}\napi_key=topsecret Bearer abc123 \
             https://user:pass@example.test/path sk-live-token"
        );
        let sanitized = sanitize_error_message(&raw);
        assert!(
            sanitized.chars().count() >= 4_096,
            "long diagnostics must not be truncated at the old 500-char limit"
        );
        assert!(sanitized.contains("worker failed"));
        assert!(sanitized.contains('\n'));
        assert!(sanitized.contains("[redacted]"));
        assert!(!sanitized.contains("topsecret"));
        assert!(!sanitized.contains("abc123"));
        assert!(!sanitized.contains("user:pass"));
        assert!(!sanitized.contains("sk-live-token"));
    }

    #[test]
    fn sanitize_error_message_bounds_text_and_marks_truncation() {
        let raw = "x".repeat(ERROR_SUMMARY_MAX_CHARS + 100);
        let sanitized = sanitize_error_message(&raw);
        assert_eq!(sanitized.chars().count(), ERROR_SUMMARY_MAX_CHARS);
        assert!(sanitized.ends_with("..."));
    }

    #[test]
    fn sanitizer_redacts_colon_and_basic_auth_credentials() {
        let sanitized = sanitize_error_message(
            "api_key: supersecret password:hunter2 Authorization: Basic dXNlcjpwYXNz \
             proxy-authorization: Bearer abc123",
        );
        assert!(sanitized.contains("api_key:"));
        assert!(sanitized.contains("Authorization: Basic"));
        assert!(!sanitized.contains("supersecret"));
        assert!(!sanitized.contains("hunter2"));
        assert!(!sanitized.contains("dXNlcjpwYXNz"));
        assert!(!sanitized.contains("abc123"));
    }

    #[test]
    fn finish_session_records_sanitized_diagnostics_and_lifecycle_payload() {
        let (pool, _dir) = test_pool();
        seed_runtime(&pool, "sess-error-detail", 0, 0, 0);
        let message = format!(
            "worker crashed: api_key=supersecret\n{}",
            "stack frame\n".repeat(500)
        );
        let stderr_tail = "stderr api_key=hidden Bearer abc123 https://user:pass@example.test/x";
        let summary = pool
            .finish_session(
                "sess-error-detail",
                WorkerStatus::Error,
                Some("worker_error".to_string()),
                None,
                None,
                Some("worker_exited"),
                Some(message.as_str()),
                Some(stderr_tail),
            )
            .expect("finished session");

        assert_eq!(summary.error_code.as_deref(), Some("worker_exited"));
        let error_message = summary.error_message.expect("error message");
        assert!(error_message.chars().count() >= 4_096);
        assert!(!error_message.contains("supersecret"));
        assert!(error_message.contains("api_key=[redacted]"));
        let stderr_tail = summary.stderr_tail.expect("stderr tail");
        assert!(!stderr_tail.contains("hidden"));
        assert!(!stderr_tail.contains("abc123"));
        assert!(!stderr_tail.contains("user:pass"));
        assert!(!summary.last_summary.is_empty());
        assert!(summary.last_summary.chars().count() <= SUMMARY_TAIL_CHARS);

        let events = pool
            .storage()
            .query_session_events("sess-error-detail", None, None, 10)
            .expect("query lifecycle events");
        let lifecycle = events
            .iter()
            .find(|event| event.event_type == EVENT_SESSION_LIFECYCLE)
            .expect("error lifecycle event");
        assert_eq!(
            lifecycle.payload["error_code"].as_str(),
            Some("worker_exited")
        );
        assert_eq!(
            lifecycle.payload["error_message"].as_str(),
            Some(error_message.as_str())
        );
        assert_eq!(
            lifecycle.payload["error"].as_str(),
            Some(error_message.as_str())
        );
        assert_eq!(
            lifecycle.payload["stderr_tail"].as_str(),
            Some(stderr_tail.as_str())
        );

        let completed = pool
            .finish_session(
                "sess-error-detail",
                WorkerStatus::Completed,
                Some("completed".to_string()),
                None,
                None,
                None,
                None,
                None,
            )
            .expect("completed session");
        assert!(completed.error_code.is_none());
        assert!(completed.error_message.is_none());
        assert!(completed.stderr_tail.is_none());
    }

    #[test]
    fn abandoned_run_sync_bridge_marks_session_cancelled() {
        let (pool, _dir) = test_pool();
        let runtime = seed_runtime(&pool, "sess-abandoned", 0, 0, 0);
        let guard = RunSyncBridgeGuard {
            handle: None,
            runtime,
            pool: pool.clone(),
            session_id: "sess-abandoned".to_string(),
            armed: true,
        };
        drop(guard);

        let summary = pool.session_summary("sess-abandoned").expect("summary");
        assert_eq!(summary.status, WorkerStatus::Cancelled);
        assert!(!summary.cancelling);
        assert!(summary.active_tool.is_none());
        assert!(summary.active_turn_id.is_none());
        assert_eq!(
            summary.exit_reason.as_deref(),
            Some(CANCEL_REASON_CLIENT_DISCONNECTED)
        );
        assert!(summary.ended_at_ms.is_some());
        assert_eq!(pool.health().active_sessions, 0);
    }

    #[test]
    fn finish_session_falls_back_to_exit_reason_for_error_code() {
        let (pool, _dir) = test_pool();
        seed_runtime(&pool, "sess-error-code", 0, 0, 0);
        let summary = pool
            .finish_session(
                "sess-error-code",
                WorkerStatus::Error,
                Some("legacy_failure".to_string()),
                None,
                None,
                None,
                None,
                None,
            )
            .expect("finished session");
        assert_eq!(summary.error_code.as_deref(), Some("legacy_failure"));
    }

    #[test]
    fn snapshot_includes_persisted_error_diagnostics() {
        let (pool, _dir) = test_pool();
        let cwd = std::env::temp_dir();
        let workspace_key = workspace_key_for(&cwd);
        let mut summary = build_initial_summary(
            "sess-persisted-snapshot".to_string(),
            None,
            SessionMode::Sync,
            &cwd,
            &workspace_key,
            "test-provider",
            "test-model",
            "persisted error",
            1_000,
        );
        summary.status = WorkerStatus::Error;
        summary.error_code = Some("worker_exited".to_string());
        summary.error_message = Some("persisted failure".to_string());
        summary.stderr_tail = Some("persisted stderr tail".to_string());
        summary.ended_at_ms = Some(2_000);
        summary.updated_at_ms = 2_000;
        pool.storage()
            .upsert_session(&summary)
            .expect("persist error session");

        let snapshot = pool.snapshot();
        let persisted = snapshot
            .sessions_recent
            .iter()
            .find(|session| session.session_id == "sess-persisted-snapshot")
            .expect("persisted session in snapshot");
        assert_eq!(persisted.error_code.as_deref(), Some("worker_exited"));
        assert_eq!(
            persisted.error_message.as_deref(),
            Some("persisted failure")
        );
        assert_eq!(
            persisted.stderr_tail.as_deref(),
            Some("persisted stderr tail")
        );
    }

    #[test]
    fn boot_id_is_non_empty_and_unique_per_pool() {
        let (pool_a, _dir_a) = test_pool();
        let (pool_b, _dir_b) = test_pool();
        assert!(!pool_a.boot_id().trim().is_empty());
        assert!(!pool_b.boot_id().trim().is_empty());
        assert_ne!(pool_a.boot_id(), pool_b.boot_id());
    }

    #[test]
    fn spawn_batch_rejects_more_than_max_batch_tasks() {
        let (pool, _dir) = test_pool();
        let tasks: Vec<RunTaskRequest> = (0..=crate::models::MAX_BATCH_TASKS)
            .map(|index| RunTaskRequest {
                prompt: format!("task {index}"),
                ..RunTaskRequest::default()
            })
            .collect();
        let result = pool.spawn_batch(SpawnBatchRequest {
            tasks,
            batch_id: None,
        });
        assert!(matches!(result, Err(PoolError::InvalidRequest(_))));
    }

    #[test]
    fn unsafe_identifiers_are_rejected_for_session_and_batch() {
        for invalid in [
            "../x", ".hidden", "a..b", ".", "-bad", "a/b", "a\\b", "a\0b",
        ] {
            assert!(
                validate_safe_session_id(invalid).is_err(),
                "session_id should reject {invalid:?}"
            );
            assert!(
                validate_safe_batch_id(invalid).is_err(),
                "batch_id should reject {invalid:?}"
            );
        }
        let too_long = "a".repeat(129);
        assert!(validate_safe_session_id(&too_long).is_err());
        assert!(validate_safe_batch_id(&too_long).is_err());
        assert_eq!(validate_safe_session_id("sess_01.a-b"), Ok("sess_01.a-b"));
        assert_eq!(validate_safe_batch_id("batch-1"), Ok("batch-1"));
    }

    #[test]
    fn thought_chunks_only_update_preview_and_chars() {
        let (pool, _dir) = test_pool();
        seed_runtime(&pool, "sess-thought", 0, 0, 0);
        let _ = pool.update_session("sess-thought", false, false, |summary| {
            summary.last_summary = "existing summary".to_string();
        });
        pool.handle_acp_event(
            "sess-thought",
            "turn-thought",
            AcpEvent::AgentThoughtChunk {
                block_id: None,
                delta: "thinking...".to_string(),
                content: json!({"type": "thought", "text": "thinking..."}),
            },
        );
        let summary = pool.session_summary("sess-thought").expect("summary");
        assert_eq!(summary.last_thought_preview.as_deref(), Some("thinking..."));
        assert_eq!(summary.thought_chars, "thinking...".chars().count() as u64);
        assert_eq!(summary.last_summary, "existing summary");
    }

    #[test]
    fn message_chunks_update_summary_and_message_chars() {
        let (pool, _dir) = test_pool();
        seed_runtime(&pool, "sess-message", 0, 0, 0);
        pool.handle_acp_event(
            "sess-message",
            "turn-message",
            AcpEvent::AgentMessageChunk {
                block_id: None,
                delta: "hello world".to_string(),
                content: json!({"type": "text", "text": "hello world"}),
            },
        );
        let summary = pool.session_summary("sess-message").expect("summary");
        assert_eq!(summary.last_summary, "hello world");
        assert_eq!(summary.message_chars, "hello world".chars().count() as u64);
    }

    #[test]
    fn reap_stale_sessions_only_reclaims_terminal_sessions_beyond_limit() {
        let (pool, _dir) = test_pool();
        let total = RECENT_SESSION_LIMIT + 5;
        for index in 0..total {
            let session_id = format!("sess-reap-{index:04}");
            seed_runtime(&pool, &session_id, 0, 0, 0);
            let status = if index == total - 1 {
                WorkerStatus::Thinking
            } else {
                WorkerStatus::Completed
            };
            let _ = pool.update_session(&session_id, false, false, |summary| {
                summary.status = status;
                summary.updated_at_ms = index as i64;
            });
        }
        pool.reap_stale_sessions();
        let remaining = pool.session_summary("sess-reap-0000");
        assert!(remaining.is_none());
        let newest_id = format!("sess-reap-{:04}", total - 1);
        let kept = pool.session_summary(&newest_id);
        assert!(kept.is_some());
        let sessions = read_unpoison(&pool.inner.sessions);
        assert_eq!(sessions.len(), RECENT_SESSION_LIMIT + 1);
    }

    #[test]
    fn build_initial_summary_initializes_new_fields() {
        let cwd = std::env::temp_dir();
        let workspace_key = workspace_key_for(&cwd);
        let summary = build_initial_summary(
            "sess-init".to_string(),
            Some("batch-init".to_string()),
            SessionMode::Batch,
            &cwd,
            &workspace_key,
            "provider",
            "model",
            "prompt",
            1_000,
        );
        assert_eq!(summary.last_thought_preview, None);
        assert_eq!(summary.stop_reason, None);
        assert!(!summary.truncated_incomplete);
        assert_eq!(summary.continuation_rounds, 0);
        assert_eq!(summary.auto_continue_rounds, 0);
        assert!(!summary.auto_continue_active);
        assert_eq!(summary.thought_chars, 0);
        assert_eq!(summary.message_chars, 0);
        assert!(!summary.auth_enabled);
    }
}
