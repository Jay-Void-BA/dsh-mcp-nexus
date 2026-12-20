use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::config::{ApprovalPolicy, RuntimeConfig};

pub const CANCEL_STATUS_CANCELLING: &str = "cancelling";
pub const CANCEL_STATUS_CANCELLED: &str = "cancelled";
pub const APPROVAL_DECISION_ALLOW_ONCE: &str = "allow_once";
pub const APPROVAL_DECISION_REJECT_ONCE: &str = "reject_once";
pub const HEALTH_STATUS_OK: &str = "ok";

pub const STOP_REASON_END_TURN: &str = "end_turn";
pub const STOP_REASON_MAX_TOKENS: &str = "max_tokens";
pub const STOP_REASON_MAX_TURN_REQUESTS: &str = "max_turn_requests";
pub const STOP_REASON_REFUSAL: &str = "refusal";
pub const STOP_REASON_CANCELLED: &str = "cancelled";

pub const EXIT_REASON_TRUNCATED_INCOMPLETE: &str = "truncated_incomplete";
pub const EXIT_REASON_EMPTY_OUTPUT: &str = "empty_output";

pub const MAX_BATCH_TASKS: usize = 64;
pub const MAX_JSONRPC_BATCH_ITEMS: usize = 64;
pub const MAX_STDOUT_LINE_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WorkerStatus {
    Idle,
    Queued,
    Thinking,
    ToolRunning,
    AwaitingApproval,
    Completed,
    Error,
    Cancelled,
}

impl WorkerStatus {
    pub fn is_terminal(&self) -> bool {
        matches!(self, Self::Completed | Self::Error | Self::Cancelled)
    }

    pub fn is_active(&self) -> bool {
        matches!(
            self,
            Self::Thinking | Self::ToolRunning | Self::AwaitingApproval
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionMode {
    Sync,
    Batch,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionSummary {
    pub session_id: String,
    #[serde(default)]
    pub acp_session_id: Option<String>,
    pub batch_id: Option<String>,
    pub label: Option<String>,
    pub status: WorkerStatus,
    pub mode: SessionMode,
    pub cwd: String,
    pub workspace_key: String,
    pub worktree_path: Option<String>,
    pub worktree_branch: Option<String>,
    pub provider: String,
    pub model: String,
    pub queue_rank: Option<usize>,
    pub started_at_ms: i64,
    pub updated_at_ms: i64,
    pub ended_at_ms: Option<i64>,
    pub duration_ms: i64,
    pub prompt_preview: String,
    pub last_summary: String,
    #[serde(default)]
    pub last_thought_preview: Option<String>,
    #[serde(default)]
    pub stop_reason: Option<String>,
    #[serde(default)]
    pub truncated_incomplete: bool,
    #[serde(default)]
    pub continuation_rounds: u32,
    #[serde(default)]
    pub auto_continue_rounds: u32,
    #[serde(default)]
    pub auto_continue_active: bool,
    #[serde(default)]
    pub thought_chars: u64,
    #[serde(default)]
    pub message_chars: u64,
    #[serde(default)]
    pub auth_enabled: bool,
    pub active_tool: Option<String>,
    pub active_turn_id: Option<String>,
    pub tool_call_count: u32,
    pub context_tokens: u64,
    pub context_limit: u64,
    pub output_tokens: u64,
    pub exit_reason: Option<String>,
    #[serde(default)]
    pub error_code: Option<String>,
    #[serde(default)]
    pub error_message: Option<String>,
    #[serde(default)]
    pub stderr_tail: Option<String>,
    pub cancelling: bool,
    pub pending_approval_count: u32,
    pub pid: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BatchSummary {
    pub batch_id: String,
    pub total: usize,
    pub completed: usize,
    pub running: usize,
    pub queued: usize,
    pub awaiting_approval: usize,
    pub failed: usize,
    pub cancelled: usize,
    pub session_ids: Vec<String>,
    pub created_at_ms: i64,
    pub polling: bool,
    pub waiting: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PendingApproval {
    pub request_id: String,
    pub session_id: String,
    pub turn_id: String,
    pub batch_id: Option<String>,
    pub tool_name: String,
    pub summary: String,
    pub args: Value,
    pub cwd: String,
    pub workspace_key: String,
    pub is_mutating: bool,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConflictSeverity {
    Shared,
    WriteRisk,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceConflict {
    pub workspace_key: String,
    pub cwd: String,
    pub severity: ConflictSeverity,
    pub session_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PoolMetrics {
    pub ts_ms: i64,
    pub running: usize,
    pub queued: usize,
    pub idle: usize,
    pub active_workers: usize,
    pub max_concurrency: usize,
    pub draining: bool,
    pub draining_excess: usize,
    pub rss_mb: f64,
    pub open_fds: u64,
    pub fd_limit: u64,
    pub upstream_url: String,
    pub upstream_healthy: bool,
    pub upstream_p50_ms: u64,
    pub upstream_p95_ms: u64,
    pub upstream_429_1m: u64,
    pub upstream_err_rate_1m: f64,
    pub upstream_last_status: Option<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WsEnvelope {
    pub seq_id: u64,
    pub ts_ms: i64,
    #[serde(rename = "type")]
    pub event_type: String,
    pub session_id: Option<String>,
    pub batch_id: Option<String>,
    pub payload: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GatewayMeta {
    pub server: String,
    pub version: String,
    #[serde(default)]
    pub boot_id: String,
    pub bind_addr: String,
    pub pid: u32,
    pub started_at_ms: i64,
    pub default_provider: String,
    pub default_model: String,
    pub default_timeout_ms: u64,
    pub max_timeout_ms: u64,
    pub sqlite_wal_ok: bool,
    pub sqlite_size_bytes: u64,
    pub dsh_bin: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SystemSnapshot {
    pub snapshot_seq: u64,
    #[serde(default)]
    pub boot_id: String,
    pub config: RuntimeConfig,
    pub metrics_history_60s: Vec<PoolMetrics>,
    pub sessions_active: Vec<SessionSummary>,
    pub sessions_queued: Vec<SessionSummary>,
    pub sessions_recent: Vec<SessionSummary>,
    pub batches: Vec<BatchSummary>,
    pub pending_approvals: Vec<PendingApproval>,
    pub conflicts: Vec<WorkspaceConflict>,
    pub gateway_meta: GatewayMeta,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CancelRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CancelResponse {
    pub session_id: String,
    pub status: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BatchCancelRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub batch_id: Option<String>,
}

impl BatchCancelRequest {
    pub fn has_selector(&self) -> bool {
        self.batch_id
            .as_deref()
            .is_some_and(|batch_id| !batch_id.trim().is_empty())
            || self.session_ids.as_ref().is_some_and(|ids| !ids.is_empty())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BatchCancelItem {
    pub session_id: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BatchCancelResponse {
    pub items: Vec<BatchCancelItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResolveApprovalRequest {
    pub decision: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_action_id: Option<String>,
}

impl ResolveApprovalRequest {
    pub fn is_valid_decision(&self) -> bool {
        matches!(
            self.decision.as_str(),
            APPROVAL_DECISION_ALLOW_ONCE | APPROVAL_DECISION_REJECT_ONCE
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResolveApprovalResponse {
    pub request_id: String,
    pub decision: String,
    pub resolved_by: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConcurrencyPatchRequest {
    pub max_concurrency: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConcurrencyPatchResponse {
    pub max_concurrency: usize,
    pub running: usize,
    pub draining: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ConfigPatchRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_concurrency: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_timeout_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_timeout_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spawn_jitter_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idle_ttl_secs: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_live_workers: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dsh_bin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sqlite_max_mb: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sqlite_retention_days: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_policy: Option<ApprovalPolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
}

impl ConfigPatchRequest {
    pub fn is_empty(&self) -> bool {
        self.max_concurrency.is_none()
            && self.default_timeout_ms.is_none()
            && self.max_timeout_ms.is_none()
            && self.spawn_jitter_ms.is_none()
            && self.idle_ttl_secs.is_none()
            && self.max_live_workers.is_none()
            && self.upstream_url.is_none()
            && self.dsh_bin.is_none()
            && self.sqlite_max_mb.is_none()
            && self.sqlite_retention_days.is_none()
            && self.approval_policy.is_none()
            && self.default_provider.is_none()
            && self.default_model.is_none()
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SessionsQuery {
    #[serde(default)]
    pub q: Option<String>,
    #[serde(default)]
    pub status: Option<WorkerStatus>,
    #[serde(default)]
    pub mode: Option<SessionMode>,
    #[serde(default)]
    pub batch_id: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub sort_by: Option<String>,
    #[serde(default)]
    pub sort_dir: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub cursor: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct EventsQuery {
    #[serde(default)]
    pub after_seq: Option<u64>,
    #[serde(default)]
    pub before_seq: Option<u64>,
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HealthResponse {
    pub status: String,
    pub version: String,
    #[serde(default)]
    pub boot_id: String,
    pub pid: u32,
    pub started_at_ms: i64,
    pub uptime_ms: i64,
    pub draining: bool,
    pub active_sessions: usize,
    pub queued_sessions: usize,
    pub pending_approvals: usize,
    pub sqlite_wal_ok: bool,
    pub upstream_healthy: bool,
}
