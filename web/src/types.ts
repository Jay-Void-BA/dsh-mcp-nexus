/* ============================================================================
   DSH MCP Nexus — shared TypeScript contracts
   Mirrors docs/UI_UX_SPEC.md §5 (WS envelope + REST) and the Rust serde models
   in src/models.rs, src/config.rs and src/acp.rs. Keep field names verbatim.
   ========================================================================== */

import type { I18nRef } from './i18n';

/** Structured UI copy shared with the zero-dependency i18n runtime. */
export type { I18nRef } from './i18n';

/* ----------------------------------------------------------------------------
   JSON primitives
   -------------------------------------------------------------------------- */

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

/* ----------------------------------------------------------------------------
   Worker / session enums (serde rename_all = "kebab-case" / "lowercase")
   -------------------------------------------------------------------------- */

export type WorkerStatus =
  | 'idle'
  | 'queued'
  | 'thinking'
  | 'tool-running'
  | 'awaiting-approval'
  | 'completed'
  | 'error'
  | 'cancelled';

export const WORKER_STATUSES: readonly WorkerStatus[] = [
  'idle',
  'queued',
  'thinking',
  'tool-running',
  'awaiting-approval',
  'completed',
  'error',
  'cancelled',
] as const;

export type ActiveWorkerStatus = 'thinking' | 'tool-running' | 'awaiting-approval';
export type TerminalWorkerStatus = 'completed' | 'error' | 'cancelled';

export type SessionMode = 'sync' | 'batch';

export type ConflictSeverity = 'shared' | 'write_risk';

/** ACP stop reason vocabulary frozen for BP0-1 / P0-2. */
export type StopReason =
  | 'end_turn'
  | 'max_tokens'
  | 'max_turn_requests'
  | 'refusal'
  | 'cancelled';

/* ----------------------------------------------------------------------------
   Core entities (src/models.rs)
   -------------------------------------------------------------------------- */

export interface SessionSummary {
  session_id: string;
  batch_id?: string | null;
  label?: string | null;
  status: WorkerStatus;
  mode: SessionMode;
  cwd: string;
  workspace_key: string;
  worktree_path?: string | null;
  worktree_branch?: string | null;
  provider: string;
  model: string;
  queue_rank?: number | null;
  started_at_ms: number;
  updated_at_ms: number;
  ended_at_ms?: number | null;
  duration_ms: number;
  prompt_preview: string;
  last_summary: string;
  /** Latest assistant output text; never mixed with agent_thought_chunk. */
  last_thought_preview?: string | null;
  stop_reason?: StopReason | null;
  truncated_incomplete?: boolean;
  /** Number of automatic continuation rounds attempted (0..=2). */
  continuation_rounds?: number;
  /** Alias aligned with the Rust wire field. */
  auto_continue_rounds?: number;
  auto_continue_active?: boolean;
  thought_chars?: number;
  message_chars?: number;
  auth_enabled?: boolean;
  active_tool?: string | null;
  active_turn_id?: string | null;
  tool_call_count: number;
  context_tokens: number;
  context_limit: number;
  output_tokens: number;
  exit_reason?: string | null;
  error_code?: string | null;
  error_message?: string | null;
  stderr_tail?: string | null;
  cancelling: boolean;
  pending_approval_count: number;
  pid?: number | null;
}

export interface BatchSummary {
  batch_id: string;
  total: number;
  completed: number;
  running: number;
  queued: number;
  awaiting_approval: number;
  failed: number;
  cancelled: number;
  session_ids: string[];
  created_at_ms: number;
  polling: boolean;
  waiting: boolean;
}

/** Payload of permission_requested; also a row in GET /api/snapshot. */
export interface PermissionRequest {
  request_id: string;
  session_id: string;
  turn_id: string;
  batch_id: string | null;
  tool_name: string;
  summary: string;
  args: JsonValue;
  cwd: string;
  workspace_key: string;
  is_mutating: boolean;
  created_at_ms: number;
}

/** Rust model name for the same entity. */
export interface PendingApproval {
  request_id: string;
  session_id: string;
  turn_id: string;
  batch_id: string | null;
  tool_name: string;
  summary: string;
  args: JsonValue;
  cwd: string;
  workspace_key: string;
  is_mutating: boolean;
  created_at_ms: number;
}

export type PermissionDecision =
  | 'allow_once'
  | 'reject_once'
  | 'policy_allow'
  | 'expired_cancelled';

/** Decisions accepted by POST /api/approvals/:request_id/resolve. */
export type ResolvablePermissionDecision = 'allow_once' | 'reject_once';

export interface PoolMetrics {
  ts_ms: number;
  running: number;
  queued: number;
  idle: number;
  active_workers: number;
  max_concurrency: number;
  draining: boolean;
  draining_excess: number;
  rss_mb: number;
  open_fds: number;
  fd_limit: number;
  upstream_url: string;
  upstream_healthy: boolean;
  upstream_p50_ms: number;
  upstream_p95_ms: number;
  upstream_429_1m: number;
  upstream_err_rate_1m: number;
  upstream_last_status: number | null;
}

export interface ConflictGroup {
  workspace_key: string;
  cwd: string;
  severity: ConflictSeverity;
  session_ids: string[];
}

export interface WorkspaceConflict {
  workspace_key: string;
  cwd: string;
  severity: ConflictSeverity;
  session_ids: string[];
}

/* ----------------------------------------------------------------------------
   Gateway configuration (src/config.rs)
   -------------------------------------------------------------------------- */

export type ApprovalMode = 'ask' | 'reject';

export interface ApprovalPolicy {
  default_mode: ApprovalMode;
  auto_allow_read_only: boolean;
  allow_tools: string[];
  deny_patterns: string[];
}

export interface GatewayConfig {
  max_concurrency: number;
  default_timeout_ms: number;
  max_timeout_ms: number;
  spawn_jitter_ms: number;
  idle_ttl_secs: number;
  max_live_workers: number;
  upstream_url: string;
  dsh_bin: string;
  sqlite_max_mb: number;
  sqlite_retention_days: number;
  approval_policy: ApprovalPolicy;
  default_provider: string;
  default_model: string;
  max_continuation_rounds?: number;
  response_idle_timeout_ms?: number;
  exports_path?: string | null;
}

export interface RuntimeConfig {
  max_concurrency: number;
  default_timeout_ms: number;
  max_timeout_ms: number;
  spawn_jitter_ms: number;
  idle_ttl_secs: number;
  max_live_workers: number;
  upstream_url: string;
  dsh_bin: string;
  sqlite_max_mb: number;
  sqlite_retention_days: number;
  approval_policy: ApprovalPolicy;
  default_provider: string;
  default_model: string;
  max_continuation_rounds?: number;
  response_idle_timeout_ms?: number;
  exports_path?: string | null;
}

export interface GatewayMeta {
  server: string;
  version: string;
  /** Unique process boot id; changes on every gateway restart (P0-6). */
  boot_id?: string;
  bind_addr: string;
  pid: number;
  started_at_ms: number;
  default_provider: string;
  default_model: string;
  default_timeout_ms: number;
  max_timeout_ms: number;
  sqlite_wal_ok: boolean;
  sqlite_size_bytes: number;
  dsh_bin: string;
}

/* ----------------------------------------------------------------------------
   Snapshot / history / health responses
   -------------------------------------------------------------------------- */

export interface SnapshotResponse {
  snapshot_seq: number;
  boot_id?: string;
  config: GatewayConfig;
  metrics_history_60s: PoolMetrics[];
  sessions_active: SessionSummary[];
  sessions_queued: SessionSummary[];
  sessions_recent: SessionSummary[];
  batches: BatchSummary[];
  pending_approvals: PermissionRequest[];
  conflicts: ConflictGroup[];
  gateway_meta: GatewayMeta;
}

export interface SystemSnapshot {
  snapshot_seq: number;
  boot_id?: string;
  config: RuntimeConfig;
  metrics_history_60s: PoolMetrics[];
  sessions_active: SessionSummary[];
  sessions_queued: SessionSummary[];
  sessions_recent: SessionSummary[];
  batches: BatchSummary[];
  pending_approvals: PendingApproval[];
  conflicts: WorkspaceConflict[];
  gateway_meta: GatewayMeta;
}

export interface HistoryQuery {
  q?: string;
  status?: WorkerStatus;
  mode?: SessionMode;
  batch_id?: string;
  cwd?: string;
  sort_by?: string;
  sort_dir?: 'asc' | 'desc';
  limit?: number;
  cursor?: string;
}

export interface HistoryResponse {
  items: SessionSummary[];
  next_cursor: string | null;
  total_returned: number;
}

export type SessionEventsQuery = {
  after_seq?: number;
  before_seq?: number;
  limit?: number;
};

export interface SessionEventsResponse {
  session_id?: string;
  /** Correlated envelope union: `type` narrows `payload` (unlike EventEnvelope<ConsoleEventType>). */
  events: ConsoleEvent[];
  has_more?: boolean;
  next_before_seq?: number | null;
}

export interface HealthResponse {
  status: string;
  version: string;
  boot_id?: string;
  pid: number;
  started_at_ms: number;
  uptime_ms: number;
  draining: boolean;
  active_sessions: number;
  queued_sessions: number;
  pending_approvals: number;
  sqlite_wal_ok: boolean;
  upstream_healthy: boolean;
}

/* ----------------------------------------------------------------------------
   WebSocket envelope (UI_UX_SPEC §5.1)
   -------------------------------------------------------------------------- */

export type ConsoleEventType =
  | 'session_lifecycle'
  | 'session_update'
  | 'permission_requested'
  | 'permission_resolved'
  | 'pool_metrics'
  | 'conflict_update'
  | 'sync_control';

export const CONSOLE_EVENT_TYPES: readonly ConsoleEventType[] = [
  'session_lifecycle',
  'session_update',
  'permission_requested',
  'permission_resolved',
  'pool_metrics',
  'conflict_update',
  'sync_control',
] as const;

export interface SessionLifecyclePayload {
  session_id: string;
  batch_id: string | null;
  label: string | null;
  status: WorkerStatus;
  mode: SessionMode;
  cwd: string;
  workspace_key: string;
  worktree_path: string | null;
  worktree_branch: string | null;
  provider: string;
  model: string;
  queue_rank: number | null;
  active_turn_id: string | null;
  active_tool: string | null;
  exit_reason: string | null;
  error_code?: string | null;
  error?: string | null;
  error_message?: string | null;
  stderr_tail?: string | null;
  cancelling: boolean;
  pending_approval_count: number;
  duration_ms: number;
  started_at_ms?: number;
  ended_at_ms?: number | null;
  prompt_preview?: string;
  tool_call_count?: number;
  context_tokens?: number;
  context_limit?: number;
  output_tokens?: number;
  pid: number | null;
  last_summary?: string;
  last_thought_preview?: string | null;
  stop_reason?: StopReason | null;
  truncated_incomplete?: boolean;
  continuation_rounds?: number;
  auto_continue_rounds?: number;
  auto_continue_active?: boolean;
  thought_chars?: number;
  message_chars?: number;
  auth_enabled?: boolean;
}

export type SessionUpdateKind =
  | 'user_prompt'
  | 'agent_thought_chunk'
  | 'agent_message_chunk'
  | 'tool_call'
  | 'tool_call_update'
  | 'usage_update';

export interface UserPromptUpdate {
  kind: 'user_prompt';
  turn_id: string;
  block_id: string | null;
  content: JsonValue;
  delta: string;
}

export interface AgentThoughtChunkUpdate {
  kind: 'agent_thought_chunk';
  turn_id: string;
  block_id: string | null;
  delta: string;
  content: JsonValue;
}

export interface AgentMessageChunkUpdate {
  kind: 'agent_message_chunk';
  turn_id: string;
  block_id: string | null;
  delta: string;
  content: JsonValue;
}

export interface ToolCallUpdate {
  kind: 'tool_call';
  turn_id: string;
  tool_call_id: string;
  tool_name: string;
  tool_status: string;
  args: JsonValue;
  result: JsonValue | null;
}

export interface ToolCallUpdateDelta {
  kind: 'tool_call_update';
  turn_id: string;
  tool_call_id: string;
  tool_name: string | null;
  tool_status: string | null;
  args: JsonValue | null;
  result: JsonValue | null;
}

export interface UsageUpdate {
  kind: 'usage_update';
  turn_id: string;
  usage: JsonValue;
  context_tokens: number;
  context_limit: number;
  output_tokens: number;
}

export interface UnknownSessionUpdate {
  kind: string;
  turn_id: string;
  params?: JsonValue;
  block_id?: string | null;
  delta?: string;
  content?: JsonValue;
  tool_call_id?: string;
  tool_name?: string;
  tool_status?: string;
  args?: JsonValue;
  result?: JsonValue | null;
  context_tokens?: number;
  context_limit?: number;
  output_tokens?: number;
  usage?: JsonValue;
  /** Stable semantic code for view logic (e.g. gap_exceeded). */
  code?: "gap_exceeded" | string;
  /** Structured copy so dividers re-render instantly on locale changes. */
  i18nRef?: I18nRef;
}

export type SessionUpdatePayload =
  | UserPromptUpdate
  | AgentThoughtChunkUpdate
  | AgentMessageChunkUpdate
  | ToolCallUpdate
  | ToolCallUpdateDelta
  | UsageUpdate
  | UnknownSessionUpdate;

export interface PermissionResolvedPayload {
  request_id: string;
  session_id: string;
  turn_id: string;
  batch_id: string | null;
  tool_name: string;
  decision: PermissionDecision;
  resolved_by: string;
  client_action_id: string | null;
}

export interface ConflictUpdatePayload {
  conflicts: ConflictGroup[];
  count: number;
}

export type SyncControlPhase = 'replay_start' | 'replay_end' | 'gap_exceeded';

export interface SyncControlPayload {
  phase: SyncControlPhase;
  /** Unique gateway process boot id (P0-6). */
  boot_id?: string;
  from_seq?: number;
  to_seq?: number;
  dropped_count?: number;
  requested_seq?: number;
  oldest_available_seq?: number;
  latest_seq?: number;
}

export interface EventPayloadMap {
  session_lifecycle: SessionLifecyclePayload;
  session_update: SessionUpdatePayload;
  permission_requested: PermissionRequest;
  permission_resolved: PermissionResolvedPayload;
  pool_metrics: PoolMetrics;
  conflict_update: ConflictUpdatePayload;
  sync_control: SyncControlPayload;
}

export interface EventEnvelope<T extends ConsoleEventType = ConsoleEventType> {
  seq_id: number;
  ts_ms: number;
  type: T;
  session_id: string | null;
  batch_id: string | null;
  payload: EventPayloadMap[T];
}

export type ConsoleEvent = {
  [K in ConsoleEventType]: EventEnvelope<K>;
}[ConsoleEventType];

/** Union of all event payload shapes, discriminated by EventEnvelope.type. */
export type ConsoleEventPayload = EventPayloadMap[ConsoleEventType];

/** Alias used by stream/replay components. */
export type SessionEvent = ConsoleEvent;

/* ----------------------------------------------------------------------------
   REST request / response bodies (UI_UX_SPEC §5.2 + src/models.rs)
   -------------------------------------------------------------------------- */

export type CancelStatus = 'cancelling' | 'cancelled';

export interface CancelSessionRequest {
  reason?: string;
}

export interface CancelSessionResponse {
  session_id: string;
  status: CancelStatus;
}

export interface BatchCancelRequest {
  session_ids?: string[];
  batch_id?: string;
}

export interface BatchCancelItem {
  session_id: string;
  status: string;
  error?: string;
}

export interface BatchCancelResponse {
  items: BatchCancelItem[];
}

export interface ResolvePermissionRequest {
  decision: ResolvablePermissionDecision;
  client_action_id: string;
}

export interface ResolvePermissionResponse {
  request_id: string;
  decision: PermissionDecision;
  resolved_by: string;
}

export interface ConcurrencyPatchRequest {
  max_concurrency: number;
}

export interface ConcurrencyPatchResponse {
  max_concurrency: number;
  running: number;
  draining: boolean;
}

export interface ConfigPatchRequest {
  max_concurrency?: number;
  default_timeout_ms?: number;
  max_timeout_ms?: number;
  spawn_jitter_ms?: number;
  idle_ttl_secs?: number;
  max_live_workers?: number;
  upstream_url?: string;
  dsh_bin?: string;
  sqlite_max_mb?: number;
  sqlite_retention_days?: number;
  approval_policy?: ApprovalPolicy;
  default_provider?: string;
  default_model?: string;
}

export interface ApiErrorBody {
  code?: string;
  message?: string;
  error?: string | { code?: string; message?: string };
  details?: JsonValue;
}

/* ----------------------------------------------------------------------------
   Front-end shared UI state
   -------------------------------------------------------------------------- */

export type ConnectionStatus =
  | 'hydrating'
  | 'connected'
  | 'reconnecting'
  | 'resyncing'
  | 'offline_manual';

export type DensityMode = 'compact' | 'comfortable';

export type ConsoleView = 'live' | 'history';

export type ToastKind = 'info' | 'success' | 'warning' | 'error';

export interface Toast extends ToastMessage {
  kind: ToastKind;
  title: string;
  message?: string;
  /** Structured copy; the string fields above remain as compatibility fallbacks. */
  titleRef?: I18nRef;
  messageRef?: I18nRef;
  createdAt: number;
  timeoutMs: number;
}

export type ToastInput = Omit<
  Toast,
  'id' | 'createdAt' | 'timeoutMs' | 'tone' | 'text'
> & {
  id?: string;
  createdAt?: number;
  /** Auto-dismiss delay in ms; createToast() supplies the default when omitted. */
  timeoutMs?: number;
};

export type SystemNoticeKind = 'info' | 'warning' | 'error' | 'sync';

export interface SystemNotice {
  id: string;
  kind: SystemNoticeKind;
  /** Legacy plain-text fallback retained for existing banner consumers. */
  message: string;
  title?: string;
  titleRef?: I18nRef;
  messageRef?: I18nRef;
  createdAt: number;
  sessionId?: string;
}

export interface SessionFilter {
  statuses: WorkerStatus[];
  search: string;
  conflictOnly: boolean;
  mode: SessionMode | 'all';
  batchId: string | null;
  cwdPrefix: string;
}

export type CancelTarget =
  | { kind: 'session'; sessionId: string }
  | { kind: 'batch'; batchId: string; sessionIds?: string[] };

export interface CancelConfirmState {
  target: CancelTarget;
  startedAt: number;
  expiresAt: number;
  remainingMs: number;
}

export interface DrainState {
  running: number;
  maxConcurrency: number;
  targetMax: number;
  draining: boolean;
  drainingExcess: number;
}

export type WorkerStatusCounts = Record<WorkerStatus, number>;


/* ----------------------------------------------------------------------------
   Locked public contracts for parallel UI work (DSH-C task)
   These names are stable imports for components D/E. Do not rename fields.
   -------------------------------------------------------------------------- */

export type ConnectionState =
  | 'hydrating'
  | 'connected'
  | 'reconnecting'
  | 'resyncing'
  | 'offline_manual';

/** Token auth status frozen for TokenAuthModal (P0-7). */
export interface AuthState {
  unauthorized: boolean;
  tokenPresent: boolean;
}

export type NavView = 'live' | 'history';

/** WebSocket unified envelope (UI_UX_SPEC §5.1). */
export interface WsEnvelope {
  seq_id: number;
  ts_ms: number;
  type: string;
  session_id?: string | null;
  batch_id?: string | null;
  payload: Record<string, unknown>;
}

/** One renderable event-stream block, already merged from rAF frame batches. */
export interface StreamBlock {
  id: string;
  seq_id: number;
  ts_ms: number;
  kind:
    | 'user_prompt'
    | 'agent_thought_chunk'
    | 'agent_message_chunk'
    | 'tool_call'
    | 'usage_update'
    | 'permission_audit'
    | 'system_divider';
  block_id?: string;
  text: string;
  tool_call_id?: string;
  tool_name?: string;
  tool_status?: string;
  args?: unknown;
  result?: unknown;
  duration_ms?: number;
  usage?: {
    context_tokens?: number;
    context_limit?: number;
    output_tokens?: number;
  };
  /** Stable semantic code for structured view logic (e.g. gap_exceeded). */
  code?: "gap_exceeded" | string;
  /** Locale-independent copy reference; renders live on locale changes. */
  i18nRef?: I18nRef;
  raw: unknown;
}

export interface ToastMessage {
  id: string;
  tone: 'neutral' | 'success' | 'warning' | 'danger';
  text: string;
}
