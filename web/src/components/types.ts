import type { I18nRef, TranslationKey } from "../i18n";
import type {
  AuthState as RootAuthState,
  BatchSummary,
  ConflictGroup as RootConflictGroup,
  ConflictSeverity as RootConflictSeverity,
  ConnectionState as RootConnectionState,
  ConsoleView,
  DensityMode,
  PermissionDecision,
  PermissionRequest,
  PoolMetrics as RootPoolMetrics,
  SessionMode as RootSessionMode,
  SessionSummary as RootSessionSummary,
  StopReason as RootStopReason,
  StreamBlock,
  WorkerStatus as RootWorkerStatus,
} from "../types";

export type { BatchSummary } from "../types";

/**
 * Local shared contract for the DSH MCP Nexus component library.
 *
 * Source of truth: docs/UI_UX_SPEC.md (sections 2, 4, 5 and 6) plus the shared
 * application contract in ../types.ts. Core enums, SessionSummary, PoolMetrics,
 * PermissionRequest and StreamBlock are re-exported from ../types.ts; this file
 * only adds optional view-model fields and component-only display types.
 * No component may invent a different status vocabulary, approval decision or
 * WebSocket connection phase.
 */

/* -------------------------------------------------------------------------- */
/* Design token references (CSS custom properties with offline-safe fallbacks) */
/* -------------------------------------------------------------------------- */

export const TOKENS = {
  bgCanvas: "var(--bg-canvas, #0B0F14)",
  bgSurface: "var(--bg-surface, #111720)",
  bgSurfaceElevated: "var(--bg-surface-elevated, #17202C)",
  bgSurfaceInset: "var(--bg-surface-inset, #080C10)",
  bgHover: "var(--bg-hover, #1D2836)",
  bgBackdrop: "var(--bg-backdrop, rgba(8, 12, 16, 0.72))",
  borderSubtle: "var(--border-subtle, #1F2A37)",
  borderDefault: "var(--border-default, #2D3B4E)",
  borderControl: "var(--border-control, #5A718F)",
  borderStrong: "var(--border-strong, #6E87A8)",
  textPrimary: "var(--text-primary, #E6EDF5)",
  textSecondary: "var(--text-secondary, #9FB0C4)",
  textMuted: "var(--text-muted, #8A9DB2)",
  textInverse: "var(--text-inverse, #080C10)",
  signalCyan: "var(--signal-cyan, #38BDF8)",
  signalCyanText: "var(--signal-cyan-text, #7DD3FC)",
  signalCyanTint: "var(--signal-cyan-tint, #0C2538)",
  signalTeal: "var(--signal-teal, #2DD4BF)",
  signalTealTint: "var(--signal-teal-tint, #0B2A2B)",
  signalJade: "var(--signal-jade, #34D399)",
  signalJadeText: "var(--signal-jade-text, #6EE7B7)",
  signalJadeTint: "var(--signal-jade-tint, #0C2B22)",
  signalAmber: "var(--signal-amber, #FBBF24)",
  signalAmberTint: "var(--signal-amber-tint, #33240B)",
  signalOrange: "var(--signal-orange, #FB923C)",
  signalOrangeTint: "var(--signal-orange-tint, #361E0D)",
  signalRed: "var(--signal-red, #F87171)",
  signalRedText: "var(--signal-red-text, #FCA5A5)",
  signalRedTint: "var(--signal-red-tint, #3B1219)",
  signalIdle: "var(--signal-idle, #8A9DB2)",
  signalQueued: "var(--signal-queued, #9FB0C4)",
  signalCancelled: "var(--signal-cancelled, #B8A5B0)",
  actionApproveBg: "var(--action-approve-bg, #047857)",
  actionApproveHover: "var(--action-approve-hover, #059669)",
  actionDangerBg: "var(--action-danger-bg, #B91C1C)",
  actionDangerHover: "var(--action-danger-hover, #DC2626)",
  focusRing: "var(--focus-ring, #38BDF8)",
  // Offline-first CJK stack (§4.1): no external font CDN, no vendor-specific
  // (e.g. vendor-proprietary) families. PingFang SC / Hiragino Sans GB cover macOS,
  // Noto Sans CJK SC covers Linux, Microsoft YaHei covers Windows.
  fontSans:
    'var(--font-sans, "IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", "Microsoft YaHei", "Helvetica Neue", Arial, sans-serif)',
  fontMono:
    'var(--font-mono, "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace)',
  textXs: "var(--text-xs, 0.75rem)",
  textSm: "var(--text-sm, 0.8125rem)",
  textBase: "var(--text-base, 0.875rem)",
  textMd: "var(--text-md, 1rem)",
  textLg: "var(--text-lg, 1.125rem)",
  leadingTight: "var(--leading-tight, 1.3)",
  leadingNormal: "var(--leading-normal, 1.55)",
  leadingCode: "var(--leading-code, 1.48)",
  measureProse: "var(--measure-prose, 72ch)",
  space1: "var(--space-1, 4px)",
  space2: "var(--space-2, 8px)",
  space3: "var(--space-3, 12px)",
  space4: "var(--space-4, 16px)",
  space5: "var(--space-5, 20px)",
  space6: "var(--space-6, 24px)",
  radiusXs: "var(--radius-xs, 2px)",
  radiusSm: "var(--radius-sm, 4px)",
  radiusMd: "var(--radius-md, 6px)",
  durationFast: "var(--dur-fast, 140ms)",
  durationBase: "var(--dur-base, 220ms)",
  easeOut: "var(--ease-out, cubic-bezier(0.16, 1, 0.3, 1))",
} as const;

/* -------------------------------------------------------------------------- */
/* Core vocabularies                                                          */
/* -------------------------------------------------------------------------- */

export type WorkerStatus = RootWorkerStatus;

export type Density = DensityMode;

export type AppMode = ConsoleView;

export type SessionMode = RootSessionMode;

export type ConflictSeverity = RootConflictSeverity;

export type ToolRisk = "read_only" | "mutating" | "shell";

export type ApprovalDecision = PermissionDecision;

export type StopReason = RootStopReason;

/** Frozen token auth status consumed by TokenAuthModal (P0-7). */
export type AuthState = RootAuthState;

export type ApprovalStatus = "pending" | "submitting" | "resolved" | "expired_cancelled";

/** Raw transport status from the shared store. */
export type ConnectionStatus = RootConnectionState;

/** Visual phase used by the top-bar indicator. */
export type ConnectionPhase = "connected" | "reconnecting" | "catching_up" | "disconnected";

export type ReadinessStatus = "checking" | "ready" | "degraded" | "offline";

export interface WorkerStatusMeta {
  readonly label: string;
  readonly shortLabel: string;
  readonly token: string;
  readonly fallback: string;
}

export const WORKER_STATUS_META: Record<WorkerStatus, WorkerStatusMeta> = {
  idle: {
    label: "Idle",
    shortLabel: "Idle",
    token: "--signal-idle",
    fallback: "#8A9DB2",
  },
  queued: {
    label: "Queued",
    shortLabel: "Queued",
    token: "--signal-queued",
    fallback: "#9FB0C4",
  },
  thinking: {
    label: "Thinking",
    shortLabel: "Thinking",
    token: "--signal-cyan",
    fallback: "#38BDF8",
  },
  "tool-running": {
    label: "Running tool",
    shortLabel: "Running",
    token: "--signal-teal",
    fallback: "#2DD4BF",
  },
  "awaiting-approval": {
    label: "Needs approval",
    shortLabel: "Approval",
    token: "--signal-amber",
    fallback: "#FBBF24",
  },
  completed: {
    label: "Completed",
    shortLabel: "Done",
    token: "--signal-jade",
    fallback: "#34D399",
  },
  error: {
    label: "Error",
    shortLabel: "Error",
    token: "--signal-red",
    fallback: "#F87171",
  },
  cancelled: {
    label: "Cancelled",
    shortLabel: "Cancelled",
    token: "--signal-cancelled",
    fallback: "#B8A5B0",
  },
};

export const WORKER_STATUS_ORDER: readonly WorkerStatus[] = [
  "idle",
  "queued",
  "thinking",
  "tool-running",
  "awaiting-approval",
  "completed",
  "error",
  "cancelled",
];

export function workerStatusColor(status: WorkerStatus): string {
  const meta = WORKER_STATUS_META[status];
  return `var(${meta.token}, ${meta.fallback})`;
}

export function workerStatusLabel(status: WorkerStatus): string {
  return WORKER_STATUS_META[status].label;
}

/** Display helpers that bridge the shared SessionSummary to the dense UI. */
export function sessionWorkerId(session: RootSessionSummary & SessionViewExtras): string {
  return session.worker_id ?? session.label ?? session.session_id;
}

export function sessionContextUsed(session: RootSessionSummary & SessionViewExtras): number {
  return session.context_used ?? session.context_tokens ?? 0;
}

export function sessionSummaryText(session: RootSessionSummary & SessionViewExtras): string {
  return session.summary ?? session.last_summary ?? "";
}

export function sessionToolName(session: RootSessionSummary & SessionViewExtras): string | null {
  return session.tool_name ?? session.active_tool ?? null;
}

export function sessionPromptText(session: RootSessionSummary & SessionViewExtras): string {
  return session.prompt_excerpt ?? session.prompt_preview ?? "";
}

export function sessionOutputTokens(session: RootSessionSummary & SessionViewExtras): number {
  return session.tokens_out ?? session.output_tokens ?? 0;
}

/* -------------------------------------------------------------------------- */
/* Gateway and session contracts                                              */
/* -------------------------------------------------------------------------- */

export interface TokenUsage {
  context_tokens?: number;
  context_limit?: number;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
}

/**
 * View-model extension on top of the shared Rust/serde SessionSummary.
 * The extra fields are optional so a raw SessionSummary[] from the store can
 * be passed to every component without an adapter at the assembly layer.
 */
export interface SessionViewExtras {
  worker_id?: string;
  summary?: string;
  /** Separate thought preview; never concatenated into last_summary. */
  thought_preview?: string | null;
  last_thought_preview?: string | null;
  stop_reason?: StopReason | null;
  truncated_incomplete?: boolean;
  continuation_rounds?: number;
  auto_continue_active?: boolean;
  thought_chars?: number;
  message_chars?: number;
  auth_enabled?: boolean;
  tool_name?: string | null;
  context_used?: number;
  tokens_in?: number;
  tokens_out?: number;
  conflict?: ConflictSeverity | null;
  is_read_only?: boolean;
  batch_total?: number;
  batch_done?: number;
  batch_approvals?: number;
  event_count?: number;
  prompt_excerpt?: string;
}

export type WorkerSession = RootSessionSummary & SessionViewExtras;
export type HistorySession = WorkerSession;

export interface PoolMetrics extends RootPoolMetrics {
  rss_limit_mb?: number;
  sampled_at_ms?: number;
}

export interface TelemetryPoint {
  ts_ms: number;
  latency_ms: number;
  rate_429_1m: number;
}

export interface ConflictGroup extends RootConflictGroup {}

export interface TopologyNodeHealth {
  status: "healthy" | "draining" | "degraded" | "offline";
  latency_ms?: number;
  detail?: string;
}

export interface TopologyMetrics {
  throughput_per_min: number;
  running: number;
  queued: number;
  max_concurrency: number;
  gateway: TopologyNodeHealth;
  upstream: TopologyNodeHealth;
  active_batches?: number;
  active_sync?: number;
}

export interface ConnectionInfo {
  last_event_id?: number;
  latest_seq?: number;
  catch_up_from_seq?: number;
  catch_up_to_seq?: number;
  last_event_age_ms?: number;
  retry_in_ms?: number;
  reconnect_attempt?: number;
  gap_exceeded?: boolean;
}

/* -------------------------------------------------------------------------- */
/* Approval contracts                                                         */
/* -------------------------------------------------------------------------- */

export interface ApprovalRequest extends PermissionRequest {
  worker_id?: string;
  args_summary?: string;
  is_read_only?: boolean;
  tool_risk?: ToolRisk;
  status?: ApprovalStatus;
  decision?: ApprovalDecision;
  resolved_at_ms?: number;
  close_reason?: string;
  policy_hint?: string;
  workspace_conflict?: boolean;
}

/* -------------------------------------------------------------------------- */
/* Session stream contracts                                                   */
/* -------------------------------------------------------------------------- */

/**
 * A renderable stream block. The shared store emits StreamBlock values; the
 * optional legacy fields keep direct ConsoleEvent adapters comfortable.
 */
export type SessionEventKind =
  | StreamBlock["kind"]
  | "tool_call_update"
  | "permission_resolved"
  | "session_lifecycle";

export type SessionEvent = Omit<StreamBlock, "kind" | "text"> & {
  kind: SessionEventKind;
  text?: string;
  content?: string;
  char_count?: number;
  summary?: string;
  decision?: ApprovalDecision;
  resolved_by?: string;
  status?: WorkerStatus;
  reason?: string;
  error_code?: string | null;
  error_message?: string | null;
  stderr_tail?: string | null;
  tone?: "neutral" | "warning" | "success";
  request_id?: string;
  /** Stable semantic code for view logic (e.g. `gap_exceeded`), never English copy. */
  code?: string;
  /** Structured copy so dividers re-render instantly on locale changes. */
  i18nRef?: I18nRef;
};

/**
 * Locale-independent labels for the eight event-stream block kinds. Components
 * translate via `useI18n()`; the English constants below stay as a fallback for
 * non-React consumers and for backwards compatibility with earlier importers.
 */
export const SESSION_EVENT_KIND_KEYS: Record<SessionEventKind, TranslationKey> = {
  user_prompt: "event.kind.prompt",
  agent_thought_chunk: "event.kind.thinking",
  agent_message_chunk: "event.kind.assistant",
  tool_call: "event.kind.toolCall",
  tool_call_update: "event.kind.toolUpdate",
  usage_update: "event.kind.usage",
  permission_audit: "event.kind.permission",
  permission_resolved: "event.kind.permission",
  session_lifecycle: "event.kind.lifecycle",
  system_divider: "event.kind.system",
};

export const SESSION_EVENT_KIND_LABELS: Record<SessionEventKind, string> = {
  user_prompt: "Prompt",
  agent_thought_chunk: "Thinking",
  agent_message_chunk: "Assistant",
  tool_call: "Tool call",
  tool_call_update: "Tool update",
  usage_update: "Usage",
  permission_audit: "Permission",
  permission_resolved: "Permission",
  session_lifecycle: "Lifecycle",
  system_divider: "System",
};


/* -------------------------------------------------------------------------- */
/* History and readiness contracts                                            */
/* -------------------------------------------------------------------------- */

export type HistoryStatusFilter = WorkerStatus | "all";
export type HistoryModeFilter = SessionMode | "all";
export type HistoryTimeRange = "all" | "1h" | "24h" | "7d";
export type HistorySort = "newest" | "oldest" | "duration" | "tokens";

export interface HistoryFilters {
  query: string;
  status: HistoryStatusFilter;
  mode: HistoryModeFilter;
  timeRange: HistoryTimeRange;
  sort: HistorySort;
}

export interface ReadinessSlice {
  status?: ReadinessStatus;
  detail?: string;
}

export interface GatewayReadiness extends ReadinessSlice {
  url?: string;
  latency_ms?: number;
}

export interface SlotReadiness extends ReadinessSlice {
  total?: number;
  used?: number;
  queued?: number;
}

export interface UpstreamReadiness extends ReadinessSlice {
  url?: string;
  latency_ms?: number;
  error_rate_1m?: number;
}

export interface WalReadiness extends ReadinessSlice {
  lag_frames?: number;
}

export interface ReadinessSnapshot {
  gateway?: GatewayReadiness;
  slots?: SlotReadiness;
  upstream?: UpstreamReadiness;
  wal?: WalReadiness;
}

export interface ReadinessItem {
  id: "gateway" | "slots" | "upstream" | "wal";
  label: string;
  status: ReadinessStatus;
  summary: string;
  detail?: string;
  latency_ms?: number;
}

/* -------------------------------------------------------------------------- */
/* Shared presentational helpers                                              */
/* -------------------------------------------------------------------------- */

export const DENSITY_LANE_HEIGHT: Record<Density, number> = {
  comfortable: 64,
  compact: 48,
};

export function clampConcurrency(value: number): number {
  if (!Number.isFinite(value)) return 8;
  return Math.min(32, Math.max(1, Math.round(value)));
}

/* -------------------------------------------------------------------------- */
/* Frozen component Props contracts for Wave 2A parallel UI work              */
/* -------------------------------------------------------------------------- */

export interface TopologySwimlanesProps {
  sessions: readonly WorkerSession[];
  metrics: TopologyMetrics;
  density: Density;
  batches?: readonly BatchSummary[];
  conflicts?: readonly ConflictGroup[];
  selectedSessionId?: string | null;
  selectedSessionIds?: readonly string[];
  onSelectSession: (sessionId: string) => void;
  onSelectionChange?: (sessionIds: string[]) => void;
  onCancelBatch?: (batchId: string, sessionIds: string[]) => void | Promise<void>;
  onFilterStatus?: (status: WorkerStatus | "all") => void;
  conflictFilterActive?: boolean;
  onToggleConflictFilter?: () => void;
  className?: string;
  emptyMessage?: string;
}

export interface HistoryReplayProps {
  sessions: readonly HistorySession[];
  selectedSessionId?: string | null;
  events: readonly SessionEvent[];
  density?: Density;
  loading?: boolean;
  eventsLoading?: boolean;
  hasMoreEvents?: boolean;
  loadingOlderEvents?: boolean;
  onLoadOlderEvents?: () => void | Promise<void>;
  maxContinuationRounds?: number;
  onSelectSession: (sessionId: string) => void;
  onQueryChange?: (filters: HistoryFilters) => void;
  className?: string;
}

export interface SessionDetailStreamProps {
  session?: WorkerSession | null;
  events: readonly SessionEvent[];
  pendingApproval?: ApprovalRequest | null;
  density?: Density;
  readOnly?: boolean;
  hasMoreEvents?: boolean;
  loadingOlderEvents?: boolean;
  onLoadOlderEvents?: () => void | Promise<void>;
  maxContinuationRounds?: number;
  onCancelSession?: (sessionId: string) => void | Promise<void>;
  batchSessions?: readonly WorkerSession[];
  onCancelBatch?: (batchId: string, sessionIds: string[]) => void | Promise<void>;
  onOpenApprovals?: (requestId?: string) => void;
  onResolveApproval?: (
    requestId: string,
    decision: "allow_once" | "reject_once",
  ) => void | Promise<void>;
  /** Session ids whose cancel request is in flight; their approvals stay locked. */
  cancellingSessionIds?: readonly string[];
  jumpToSeq?: number | null;
  onJumpComplete?: () => void;
  className?: string;
  emptyMessage?: string;
}

export interface BatchCancelDialogProps {
  open: boolean;
  batchId: string;
  sessions: readonly WorkerSession[];
  onClose: () => void;
  onConfirm: (batchId: string, sessionIds: string[]) => void | Promise<void>;
}

export interface TokenAuthModalProps {
  open: boolean;
  auth: AuthState;
  onSubmit: (token: string) => void | Promise<void>;
  onClear?: () => void | Promise<void>;
  onClose?: () => void;
  errorMessage?: string;
  className?: string;
}
