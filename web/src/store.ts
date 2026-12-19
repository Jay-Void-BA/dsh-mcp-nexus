/* ============================================================================
   DSH MCP Nexus — lightweight external store for the live console.
   React 18 useSyncExternalStore, zero third-party state libraries.
   - WebSocket /api/ws?last_event_id=<seq> with exponential backoff + jitter
   - resyncing gate for replayed frames; gap_exceeded -> GET /api/snapshot
   - single requestAnimationFrame flush per frame with chunk merging
   - graceful drain, selection, filters, density, focus mode, cancel timer
   - toast queue and pending approval management
   ========================================================================== */

import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import type { ReactNode } from 'react';

import {
  ApiError,
  WS_PATH,
  cancelBatch as apiCancelBatch,
  cancelSession as apiCancelSession,
  fetchSnapshot,
  getSessionEvents,
  patchConfig,
  resolveApproval as apiResolveApproval,
} from './api';
import { translate } from './i18n';
import type {
  I18nRef,
  TranslationKey,
  TranslationParams,
} from './i18n';
import type {
  ApprovalPolicy,
  BatchSummary,
  CancelConfirmState,
  CancelTarget,
  ConflictGroup,
  ConsoleEvent,
  ConnectionStatus,
  DensityMode,
  DrainState,
  EventEnvelope,
  GatewayConfig,
  GatewayMeta,
  PermissionRequest,
  PoolMetrics,
  ResolvablePermissionDecision,
  SessionEventsQuery,
  SessionFilter,
  SessionLifecyclePayload,
  SessionSummary,
  SessionUpdatePayload,
  SnapshotResponse,
  SystemNotice,
  Toast,
  ToastInput,
  WorkerStatus,
} from './types';
import { CONSOLE_EVENT_TYPES, WORKER_STATUSES } from './types';

/* ----------------------------------------------------------------------------
   Constants
   -------------------------------------------------------------------------- */

const DENSITY_STORAGE_KEY = 'dsh-mcp-nexus:density';

export const CANCEL_CONFIRM_WINDOW_MS = 3000;
export const MAX_CACHED_EVENTS_PER_SESSION = 5000;
export const MAX_CACHED_TEXT_BYTES = 4 * 1024 * 1024;
export const MAX_METRICS_HISTORY = 300;

const MAX_RECONNECT_ATTEMPTS = 8;
const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 15000;
const RECONNECT_JITTER = 0.2;
const HEARTBEAT_TIMEOUT_MS = 15000;
const HEARTBEAT_INTERVAL_MS = 5000;
const MAX_INCOMING_QUEUE = 20000;

const DEFAULT_FILTER: SessionFilter = {
  statuses: [],
  search: '',
  conflictOnly: false,
  mode: 'all',
  batchId: null,
  cwdPrefix: '',
};

/* ----------------------------------------------------------------------------
   State + action contracts
   -------------------------------------------------------------------------- */

export interface ConsoleState {
  connection: ConnectionStatus;
  resyncing: boolean;
  reconnectAttempt: number;
  lastSeq: number;
  snapshotLoadedAt: number | null;

  config: GatewayConfig | null;
  gatewayMeta: GatewayMeta | null;
  metrics: PoolMetrics | null;
  metricsHistory: PoolMetrics[];
  /** Fixed-length 300-slot ring mirror of metricsHistory for chart consumers. */
  metricsRing: PoolMetrics[];
  sessions: SessionSummary[];
  batches: BatchSummary[];
  pendingApprovals: PermissionRequest[];
  conflicts: ConflictGroup[];

  selectedSessionId: string | null;
  sessionEvents: Record<string, ConsoleEvent[]>;
  eventsLoading: Record<string, boolean>;
  eventsHasMore: Record<string, boolean>;
  /** Batch ids explicitly collapsed in the Antigravity → DSH tree. */
  collapsedBatches: Record<string, boolean>;

  filter: SessionFilter;
  density: DensityMode;
  focusMode: boolean;

  cancelConfirm: CancelConfirmState | null;
  toasts: Toast[];
  /** Polite aria-atomic announcement for approval count / reconnect recovery. */
  liveAnnouncement: string;
  /** Structured copy for instant locale re-rendering of the live region. */
  liveAnnouncementRef?: I18nRef | null;
  systemNotices: SystemNotice[];
  resolvingApprovals: Record<string, boolean>;
  cancellingSessions: Record<string, boolean>;
}

export interface LoadSessionEventsOptions {
  beforeSeq?: number;
  afterSeq?: number;
  limit?: number;
  force?: boolean;
}

export interface ConsoleActions {
  start(): void;
  stop(): void;
  reconnect(): void;
  refreshSnapshot(): Promise<SnapshotResponse | null>;
  selectSession(sessionId: string | null): void;
  /** Expand a collapsed parent batch when locating/selecting a session. */
  ensureSessionVisible(sessionId: string): void;
  toggleBatchCollapsed(batchId: string): void;
  setBatchCollapsed(batchId: string, collapsed: boolean): void;
  expandAllBatches(): void;
  collapseAllBatches(batchIds: string[]): void;
  loadSessionEvents(sessionId: string, options?: LoadSessionEventsOptions): Promise<void>;
  /** Transparent backwards pagination via before_seq. */
  loadOlderEvents(sessionId: string): Promise<void>;
  setFilter(patch: Partial<SessionFilter>): void;
  resetFilter(): void;
  setDensity(density: DensityMode): void;
  toggleDensity(): void;
  setFocusMode(enabled: boolean): void;
  toggleFocusMode(): void;
  beginCancelSession(sessionId: string): void;
  beginCancelBatch(batchId: string, sessionIds?: string[]): void;
  confirmCancel(): Promise<void>;
  dismissCancel(): void;
  pushToast(input: ToastInput): string;
  dismissToast(id: string): void;
  resolvePermission(requestId: string, decision: ResolvablePermissionDecision): Promise<void>;
  patchConcurrency(maxConcurrency: number): Promise<void>;
  updateApprovalPolicy(policy: ApprovalPolicy): Promise<void>;
  dismissSystemNotice(id: string): void;
  clearSystemNotices(): void;
}

export interface ConsoleProviderProps {
  store?: ConsoleStore;
  autoConnect?: boolean;
  children?: ReactNode;
}

/* ----------------------------------------------------------------------------
   Small pure helpers
   -------------------------------------------------------------------------- */

function readStoredDensity(): DensityMode {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(DENSITY_STORAGE_KEY);
      if (raw === 'compact' || raw === 'comfortable') return raw;
    }
  } catch {
    /* localStorage may be unavailable in locked-down contexts. */
  }
  return 'comfortable';
}

let uidCounter = 0;

function uid(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  uidCounter += 1;
  return prefix + '-' + Date.now().toString(36) + '-' + uidCounter.toString(36);
}

function describeError(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}

/** One-level structural equality, suitable for selector results. */
export function shallowEqual<T>(left: T, right: T): boolean {
  if (Object.is(left, right)) return true;
  if (
    left === null ||
    right === null ||
    typeof left !== 'object' ||
    typeof right !== 'object'
  ) {
    return false;
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord);
  const rightKeys = Object.keys(rightRecord);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => Object.is(leftRecord[key], rightRecord[key]));
}

function i18nRef(
  key: TranslationKey,
  params?: TranslationParams,
): I18nRef {
  return params ? { key, params } : { key };
}

function englishText(key: TranslationKey, params?: TranslationParams): string {
  return translate('en', key, params);
}

function createToast(input: ToastInput): Toast {
  const tone: Toast['tone'] =
    input.kind === 'success'
      ? 'success'
      : input.kind === 'warning'
        ? 'warning'
        : input.kind === 'error'
          ? 'danger'
          : 'neutral';
  // Structured refs win when present so the legacy text fields always carry an
  // English fallback, even if a caller passes copy in a different language.
  const title = input.titleRef
    ? englishText(input.titleRef.key, input.titleRef.params)
    : input.title;
  const message = input.messageRef
    ? englishText(input.messageRef.key, input.messageRef.params)
    : input.message;
  return {
    id: input.id ?? uid('toast'),
    tone,
    text: message ? title + ' · ' + message : title,
    kind: input.kind,
    title,
    message,
    titleRef: input.titleRef,
    messageRef: input.messageRef,
    createdAt: input.createdAt ?? Date.now(),
    timeoutMs: input.timeoutMs ?? 5000,
  };
}

interface NoticeSeed {
  kind: SystemNotice['kind'];
  message: string;
  title?: string;
  titleRef?: I18nRef;
  messageRef?: I18nRef;
  sessionId?: string;
}

function createNotice(seed: NoticeSeed): SystemNotice {
  return {
    id: uid('notice'),
    kind: seed.kind,
    message: seed.message,
    title: seed.title,
    titleRef: seed.titleRef,
    messageRef: seed.messageRef,
    createdAt: Date.now(),
    sessionId: seed.sessionId,
  };
}

function isTerminalStatus(status: WorkerStatus): boolean {
  return status === 'completed' || status === 'error' || status === 'cancelled';
}

function isActiveStatus(status: WorkerStatus): boolean {
  return status === 'thinking' || status === 'tool-running' || status === 'awaiting-approval';
}

function mergeLifecycleSession(
  payload: SessionLifecyclePayload,
  tsMs: number,
  existing: SessionSummary | undefined,
): SessionSummary {
  const isError = payload.status === 'error';
  // A successful/active lifecycle transition retires stale diagnostics.
  const clearsDiagnostics =
    payload.status === 'queued' ||
    payload.status === 'thinking' ||
    payload.status === 'tool-running' ||
    payload.status === 'completed' ||
    payload.status === 'cancelled';
  return {
    session_id: payload.session_id,
    batch_id: payload.batch_id,
    label: payload.label ?? existing?.label ?? null,
    status: payload.status,
    mode: payload.mode,
    cwd: payload.cwd,
    workspace_key: payload.workspace_key,
    worktree_path: payload.worktree_path,
    worktree_branch: payload.worktree_branch,
    provider: payload.provider,
    model: payload.model,
    queue_rank: payload.queue_rank,
    started_at_ms: existing?.started_at_ms ?? Math.max(0, tsMs - payload.duration_ms),
    updated_at_ms: tsMs,
    ended_at_ms: isTerminalStatus(payload.status)
      ? existing?.ended_at_ms ?? tsMs
      : existing?.ended_at_ms ?? null,
    duration_ms: payload.duration_ms,
    prompt_preview: existing?.prompt_preview ?? '',
    last_summary: existing?.last_summary ?? '',
    active_tool: payload.active_tool,
    active_turn_id: payload.active_turn_id,
    tool_call_count: existing?.tool_call_count ?? 0,
    context_tokens: existing?.context_tokens ?? 0,
    context_limit: existing?.context_limit ?? 0,
    output_tokens: existing?.output_tokens ?? 0,
    exit_reason: payload.exit_reason,
    error_code:
      clearsDiagnostics
        ? null
        : payload.error_code ??
          (isError
            ? existing?.error_code ?? payload.exit_reason ?? null
            : existing?.error_code ?? null),
    error_message:
      clearsDiagnostics
        ? null
        : payload.error_message ??
          payload.error ??
          existing?.error_message ??
          null,
    stderr_tail:
      clearsDiagnostics ? null : payload.stderr_tail ?? existing?.stderr_tail ?? null,
    cancelling: payload.cancelling,
    pending_approval_count: payload.pending_approval_count,
    pid: payload.pid,
  };
}

function applyUpdateToSession(
  current: SessionSummary,
  payload: SessionUpdatePayload,
  tsMs: number,
): SessionSummary {
  const updated: SessionSummary = { ...current, updated_at_ms: tsMs };

  switch (payload.kind) {
    case 'user_prompt':
      updated.prompt_preview = (payload.delta || '').slice(0, 240);
      break;
    case 'agent_message_chunk':
    case 'agent_thought_chunk': {
      const combined = updated.last_summary + (payload.delta ?? '');
      updated.last_summary = combined.length > 200 ? combined.slice(-200) : combined;
      break;
    }
    case 'tool_call':
      updated.active_tool = payload.tool_name ?? null;
      updated.tool_call_count = updated.tool_call_count + 1;
      break;
    case 'tool_call_update': {
      const toolStatus = (payload.tool_status ?? '').toLowerCase();
      if (toolStatus === 'completed' || toolStatus === 'failed' || toolStatus === 'cancelled') {
        updated.active_tool = null;
      }
      break;
    }
    case 'usage_update': {
      // Bug 5: ACP may emit missing/zero counters before the first real usage
      // frame. Never let a zero overwrite a positive value already observed.
      const contextTokens = payload.context_tokens ?? 0;
      const contextLimit = payload.context_limit ?? 0;
      const outputTokens = payload.output_tokens ?? 0;
      if (contextTokens > 0) updated.context_tokens = contextTokens;
      if (contextLimit > 0) updated.context_limit = contextLimit;
      if (outputTokens > 0) updated.output_tokens = outputTokens;
      break;
    }
    default:
      break;
  }

  return updated;
}

/**
 * Snapshot payloads can legitimately omit usage for older rows. Keep positive
 * counters already observed instead of replacing them with zero values.
 */
function preservePositiveUsage(
  incoming: SessionSummary,
  existing: SessionSummary | undefined,
): SessionSummary {
  if (!existing) return incoming;
  return {
    ...incoming,
    context_tokens:
      incoming.context_tokens > 0 ? incoming.context_tokens : existing.context_tokens,
    context_limit:
      incoming.context_limit > 0 ? incoming.context_limit : existing.context_limit,
    output_tokens:
      incoming.output_tokens > 0 ? incoming.output_tokens : existing.output_tokens,
    error_code:
      incoming.error_code ?? (incoming.status === 'error' ? existing.error_code ?? null : null),
    error_message:
      incoming.error_message ??
      (incoming.status === 'error' ? existing.error_message ?? null : null),
    stderr_tail:
      incoming.stderr_tail ??
      (incoming.status === 'error' ? existing.stderr_tail ?? null : null),
  };
}

function buildWsUrl(lastSeq: number): string {
  const base =
    typeof document !== 'undefined'
      ? new URL(WS_PATH, document.baseURI)
      : new URL('http://127.0.0.1:3081/' + WS_PATH);
  base.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  if (Number.isFinite(lastSeq)) base.searchParams.set('last_event_id', String(Math.max(0, lastSeq)));
  return base.toString();
}

function parseEnvelope(raw: string): ConsoleEvent | null {
  try {
    const value = JSON.parse(raw) as Partial<EventEnvelope> | null;
    if (!value || typeof value.seq_id !== 'number' || typeof value.type !== 'string') return null;
    if (!(CONSOLE_EVENT_TYPES as readonly string[]).includes(value.type)) return null;
    if (!('payload' in value)) return null;
    return value as ConsoleEvent;
  } catch {
    return null;
  }
}

function mergeIncoming(events: ConsoleEvent[]): ConsoleEvent[] {
  const merged: ConsoleEvent[] = [];
  const chunkIndex = new Map<string, number>();

  for (const event of events) {
    if (event.type !== 'session_update' || !event.session_id) {
      merged.push(event);
      continue;
    }
    const payload = event.payload;
    if (payload.kind !== 'agent_message_chunk' && payload.kind !== 'agent_thought_chunk') {
      merged.push(event);
      continue;
    }
    const key = event.session_id + '\u0000' + (payload.block_id ?? '') + '\u0000' + payload.kind;
    const existingIndex = chunkIndex.get(key);
    if (existingIndex !== undefined) {
      const previous = merged[existingIndex];
      if (
        previous &&
        previous.type === 'session_update' &&
        (previous.payload.kind === 'agent_message_chunk' ||
          previous.payload.kind === 'agent_thought_chunk')
      ) {
        merged[existingIndex] = {
          ...previous,
          seq_id: event.seq_id,
          ts_ms: event.ts_ms,
          payload: {
            ...previous.payload,
            delta: (previous.payload.delta ?? '') + (payload.delta ?? ''),
          },
        } as ConsoleEvent;
        continue;
      }
    }
    chunkIndex.set(key, merged.length);
    merged.push(event);
  }

  return merged;
}

function estimateEventBytes(event: ConsoleEvent): number {
  try {
    return JSON.stringify(event).length * 2;
  } catch {
    return 1024;
  }
}

/**
 * Keep the newest blocks within both caps: 5,000 blocks or 4 MB of text.
 * Older blocks remain retrievable through GET /api/sessions/:id/events.
 */
function trimEventCache(events: ConsoleEvent[]): ConsoleEvent[] {
  if (events.length <= 1) return events;
  const kept: ConsoleEvent[] = [];
  let bytes = 0;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (kept.length >= MAX_CACHED_EVENTS_PER_SESSION) break;
    const event = events[index];
    if (!event) continue;
    const size = estimateEventBytes(event);
    if (kept.length > 0 && bytes + size > MAX_CACHED_TEXT_BYTES) break;
    bytes += size;
    kept.push(event);
  }
  return kept.reverse();
}

/* ----------------------------------------------------------------------------
   Store
   -------------------------------------------------------------------------- */

function createInitialState(): ConsoleState {
  return {
    connection: 'hydrating',
    resyncing: false,
    reconnectAttempt: 0,
    lastSeq: 0,
    snapshotLoadedAt: null,
    config: null,
    gatewayMeta: null,
    metrics: null,
    metricsHistory: [],
    metricsRing: [],
    sessions: [],
    batches: [],
    pendingApprovals: [],
    conflicts: [],
    selectedSessionId: null,
    sessionEvents: {},
    eventsLoading: {},
    eventsHasMore: {},
    collapsedBatches: {},
    filter: { ...DEFAULT_FILTER, statuses: [] },
    density: readStoredDensity(),
    focusMode: false,
    cancelConfirm: null,
    toasts: [],
    liveAnnouncement: '',
    liveAnnouncementRef: null,
    systemNotices: [],
    resolvingApprovals: {},
    cancellingSessions: {},
  };
}

export class ConsoleStore implements ConsoleActions {
  private state: ConsoleState;
  private listeners = new Set<() => void>();

  private socket: WebSocket | null = null;
  private incoming: ConsoleEvent[] = [];
  private rafHandle: number | null = null;
  private fallbackHandle: ReturnType<typeof setTimeout> | null = null;
  private reconnectHandle: ReturnType<typeof setTimeout> | null = null;
  private heartbeatHandle: ReturnType<typeof setInterval> | null = null;
  private cancelHandle: ReturnType<typeof setInterval> | null = null;
  private resyncFailsafeHandle: ReturnType<typeof setTimeout> | null = null;
  private toastTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Reused client_action_id per `requestId:decision` so a retry stays idempotent. */
  private readonly approvalActionIds = new Map<string, string>();

  private reconnectAttempt = 0;
  private hasOpened = false;
  private lastMessageAt = 0;
  private shouldRun = false;
  private resyncInFlight = false;
  private visibilityHandler: (() => void) | null = null;

  constructor() {
    this.state = createInitialState();
    this.applyDocumentPreferences();
  }

  get actions(): ConsoleActions {
    return this;
  }

  getState = (): ConsoleState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private commit(next: ConsoleState): void {
    this.state = next;
    for (const listener of Array.from(this.listeners)) listener();
  }

  private patch(updater: (state: ConsoleState) => Partial<ConsoleState>): void {
    this.commit({ ...this.state, ...updater(this.state) });
  }

  private applyDocumentPreferences(): void {
    if (typeof document === 'undefined') return;
    document.documentElement.dataset.density = this.state.density;
    document.documentElement.dataset.focusMode = String(this.state.focusMode);
  }

  /* ------------------------------ lifecycle ------------------------------ */

  start = (): void => {
    if (this.shouldRun) return;
    this.shouldRun = true;
    this.hasOpened = false;
    this.reconnectAttempt = 0;
    if (typeof document !== 'undefined') {
      this.visibilityHandler = () => {
        if (document.hidden) {
          if (this.rafHandle !== null) {
            cancelAnimationFrame(this.rafHandle);
            this.rafHandle = null;
          }
          this.scheduleFlush();
        } else {
          this.scheduleFlush();
        }
      };
      document.addEventListener('visibilitychange', this.visibilityHandler);
    }
    void this.bootstrap();
  };

  stop = (): void => {
    this.shouldRun = false;
    if (this.visibilityHandler && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityHandler);
      this.visibilityHandler = null;
    }
    this.teardownSocket();
    this.clearReconnectTimer();
    this.clearResyncFailsafe();
    if (this.rafHandle !== null) {
      cancelAnimationFrame(this.rafHandle);
      this.rafHandle = null;
    }
    if (this.fallbackHandle !== null) {
      clearTimeout(this.fallbackHandle);
      this.fallbackHandle = null;
    }
    if (this.cancelHandle !== null) {
      clearInterval(this.cancelHandle);
      this.cancelHandle = null;
    }
    for (const handle of this.toastTimers.values()) clearTimeout(handle);
    this.toastTimers.clear();
    this.incoming = [];
  };

  private async bootstrap(): Promise<void> {
    this.patch(() => ({ connection: 'hydrating', resyncing: false }));
    try {
      const snapshot = await fetchSnapshot();
      if (!this.shouldRun) return;
      this.applySnapshot(snapshot, false);
    } catch (error) {
      if (!this.shouldRun) return;
      const detail = describeError(error);
      this.addNotice({
        kind: 'error',
        message: 'Snapshot failed: ' + detail,
        title: 'Gateway error',
        titleRef: i18nRef('banner.gatewayError'),
        messageRef: i18nRef('notice.snapshotFailed', { error: detail }),
      });
    }
    if (!this.shouldRun) return;
    this.openSocket();
  }

  /* ------------------------------ WebSocket ------------------------------ */

  private openSocket(): void {
    if (!this.shouldRun) return;
    this.teardownSocket();

    let socket: WebSocket;
    try {
      socket = new WebSocket(buildWsUrl(this.state.lastSeq));
    } catch (error) {
      const detail = describeError(error);
      this.addNotice({
        kind: 'error',
        message: 'WebSocket open failed: ' + detail,
        title: 'Gateway error',
        titleRef: i18nRef('banner.gatewayError'),
        messageRef: i18nRef('notice.websocketOpenFailed', { error: detail }),
      });
      this.scheduleReconnect();
      return;
    }

    this.socket = socket;
    this.lastMessageAt = Date.now();

    socket.onopen = () => {
      if (this.socket !== socket) return;
      const resuming = this.hasOpened;
      this.hasOpened = true;
      this.reconnectAttempt = 0;
      this.lastMessageAt = Date.now();
      this.patch(() => ({
        connection: resuming ? 'resyncing' : 'connected',
        resyncing: resuming,
        reconnectAttempt: 0,
      }));
      this.startHeartbeat();
      if (resuming) this.armResyncFailsafe();
    };

    socket.onmessage = (message: MessageEvent) => {
      if (this.socket !== socket) return;
      this.lastMessageAt = Date.now();
      const envelope = parseEnvelope(typeof message.data === 'string' ? message.data : '');
      if (!envelope) return;
      this.incoming.push(envelope);
      if (this.incoming.length > MAX_INCOMING_QUEUE) {
        this.incoming.splice(0, this.incoming.length - MAX_INCOMING_QUEUE);
      }
      this.scheduleFlush();
    };

    socket.onerror = () => {
      try {
        socket.close();
      } catch {
        /* already closed */
      }
    };

    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.stopHeartbeat();
      if (!this.shouldRun) return;
      this.patch(() => ({ connection: 'reconnecting', resyncing: false }));
      this.scheduleReconnect();
    };
  }

  private teardownSocket(): void {
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    try {
      socket.close(1000, 'client teardown');
    } catch {
      /* already closed */
    }
    this.stopHeartbeat();
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatHandle = setInterval(() => {
      if (!this.socket) return;
      if (Date.now() - this.lastMessageAt > HEARTBEAT_TIMEOUT_MS) {
        try {
          this.socket.close(4000, 'heartbeat timeout');
        } catch {
          /* already closed */
        }
      }
    }, HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatHandle !== null) {
      clearInterval(this.heartbeatHandle);
      this.heartbeatHandle = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectHandle !== null) {
      clearTimeout(this.reconnectHandle);
      this.reconnectHandle = null;
    }
  }

  private scheduleReconnect(): void {
    if (!this.shouldRun) return;
    if (this.reconnectHandle !== null) return;
    this.reconnectAttempt += 1;
    this.patch(() => ({ reconnectAttempt: this.reconnectAttempt }));
    if (this.reconnectAttempt > MAX_RECONNECT_ATTEMPTS) {
      this.patch(() => ({ connection: 'offline_manual', resyncing: false }));
      return;
    }
    const exponential = Math.min(
      RECONNECT_MAX_MS,
      RECONNECT_BASE_MS * Math.pow(2, Math.max(0, this.reconnectAttempt - 1)),
    );
    const jitter = 1 + (Math.random() * 2 - 1) * RECONNECT_JITTER;
    const delay = Math.max(100, Math.round(exponential * jitter));
    this.reconnectHandle = setTimeout(() => {
      this.reconnectHandle = null;
      this.openSocket();
    }, delay);
  }

  reconnect = (): void => {
    this.shouldRun = true;
    this.reconnectAttempt = 0;
    this.clearReconnectTimer();
    this.patch(() => ({ connection: 'reconnecting', resyncing: false, reconnectAttempt: 0 }));
    this.teardownSocket();
    this.openSocket();
  };

  private armResyncFailsafe(): void {
    this.clearResyncFailsafe();
    this.resyncFailsafeHandle = setTimeout(() => {
      this.resyncFailsafeHandle = null;
      if (this.state.resyncing) {
        this.patch(() => ({ connection: 'connected', resyncing: false }));
        this.announcePendingApprovals();
      }
    }, 3000);
  }

  private clearResyncFailsafe(): void {
    if (this.resyncFailsafeHandle !== null) {
      clearTimeout(this.resyncFailsafeHandle);
      this.resyncFailsafeHandle = null;
    }
  }

  /* ------------------------- rAF frame batching ------------------------- */

  private scheduleFlush(): void {
    if (this.rafHandle !== null || this.fallbackHandle !== null) return;
    const hidden = typeof document !== 'undefined' && document.hidden;
    const canUseRaf =
      typeof window !== 'undefined' &&
      typeof window.requestAnimationFrame === 'function' &&
      !hidden;

    if (canUseRaf) {
      this.rafHandle = window.requestAnimationFrame(() => {
        this.rafHandle = null;
        this.flushQueue();
      });
      return;
    }

    this.fallbackHandle = setTimeout(() => {
      this.fallbackHandle = null;
      this.flushQueue();
    }, 50);
  }

  private flushQueue(): void {
    if (this.incoming.length === 0) return;
    const queued = this.incoming.splice(0, this.incoming.length);
    const merged = mergeIncoming(queued);
    const reduced = this.reduceEvents(merged);
    this.commit(reduced.state);
    for (const toast of reduced.addedToasts) this.scheduleToastDismiss(toast);
    if (reduced.gapExceeded || reduced.restartDetected) void this.resyncFromSnapshot();
    // A rollback flag means the "replay ended" frame belongs to the restarted
    // gateway; announcing recovery here would claim a connection we are about
    // to drop for the snapshot resync.
    if (reduced.replayEnded && !reduced.restartDetected) {
      this.clearResyncFailsafe();
      this.announcePendingApprovals();
    }
  }

  private reduceEvents(events: ConsoleEvent[]): {
    state: ConsoleState;
    addedToasts: Toast[];
    gapExceeded: boolean;
    replayEnded: boolean;
    restartDetected: boolean;
  } {
    const next: ConsoleState = {
      ...this.state,
      sessions: [...this.state.sessions],
      batches: [...this.state.batches],
      pendingApprovals: [...this.state.pendingApprovals],
      conflicts: [...this.state.conflicts],
      metricsHistory: [...this.state.metricsHistory],
      metricsRing: [...this.state.metricsRing],
      sessionEvents: { ...this.state.sessionEvents },
      toasts: [...this.state.toasts],
      systemNotices: [...this.state.systemNotices],
      resolvingApprovals: { ...this.state.resolvingApprovals },
      cancellingSessions: { ...this.state.cancellingSessions },
    };
    const cacheAdds = new Map<string, ConsoleEvent[]>();
    const addedToasts: Toast[] = [];
    let gapExceeded = false;
    let replayEnded = false;
    let restartDetected = false;

    for (const event of events) {
      if (event.seq_id > next.lastSeq) next.lastSeq = event.seq_id;
      const flags = this.reduceEvent(next, event, cacheAdds, addedToasts);
      if (flags.gapExceeded) gapExceeded = true;
      if (flags.replayEnded) replayEnded = true;
      if (flags.restartDetected) restartDetected = true;
    }

    if (cacheAdds.size > 0) {
      for (const [sessionId, additions] of cacheAdds) {
        const existing = next.sessionEvents[sessionId] ?? [];
        next.sessionEvents[sessionId] = trimEventCache(existing.concat(additions));
      }
    }

    if (addedToasts.length > 0) {
      next.toasts = next.toasts.concat(addedToasts).slice(-5);
    }

    return { state: next, addedToasts, gapExceeded, replayEnded, restartDetected };
  }

  private reduceEvent(
    state: ConsoleState,
    event: ConsoleEvent,
    cacheAdds: Map<string, ConsoleEvent[]>,
    addedToasts: Toast[],
  ): { gapExceeded: boolean; replayEnded: boolean; restartDetected: boolean } {
    let gapExceeded = false;
    let replayEnded = false;
    let restartDetected = false;

    switch (event.type) {
      case 'session_lifecycle': {
        const payload = event.payload;
        const index = state.sessions.findIndex(
          (session) => session.session_id === payload.session_id,
        );
        if (index >= 0) {
          state.sessions[index] = mergeLifecycleSession(
            payload,
            event.ts_ms,
            state.sessions[index],
          );
        } else {
          state.sessions.push(mergeLifecycleSession(payload, event.ts_ms, undefined));
        }
        break;
      }

      case 'session_update': {
        if (event.session_id) {
          const index = state.sessions.findIndex(
            (session) => session.session_id === event.session_id,
          );
          if (index >= 0) {
            state.sessions[index] = applyUpdateToSession(
              state.sessions[index],
              event.payload,
              event.ts_ms,
            );
          }
          if (Object.prototype.hasOwnProperty.call(state.sessionEvents, event.session_id)) {
            const list = cacheAdds.get(event.session_id) ?? [];
            list.push(event);
            cacheAdds.set(event.session_id, list);
          }
        }
        break;
      }

      case 'permission_requested': {
        const payload = event.payload;
        const existingIndex = state.pendingApprovals.findIndex(
          (approval) => approval.request_id === payload.request_id,
        );
        if (existingIndex >= 0) {
          state.pendingApprovals[existingIndex] = payload;
        } else {
          state.pendingApprovals.push(payload);
        }
        const sessionIndex = state.sessions.findIndex(
          (session) => session.session_id === payload.session_id,
        );
        if (sessionIndex >= 0) {
          const count = state.pendingApprovals.filter(
            (approval) => approval.session_id === payload.session_id,
          ).length;
          const announcementKey: TranslationKey =
            count === 1
              ? 'announce.approvalsPending.one'
              : 'announce.approvalsPending.other';
          const announcementParams = { count };
          state.liveAnnouncement = englishText(announcementKey, announcementParams);
          state.liveAnnouncementRef = i18nRef(announcementKey, announcementParams);
          state.sessions[sessionIndex] = {
            ...state.sessions[sessionIndex],
            status: 'awaiting-approval',
            active_tool: payload.tool_name,
            pending_approval_count: count,
            updated_at_ms: event.ts_ms,
          };
        }
        if (!state.resyncing) {
          addedToasts.push(
            createToast({
              kind: 'warning',
              title: 'Permission required',
              titleRef: i18nRef('toast.permissionRequired.title'),
              message: payload.tool_name + ' · ' + payload.cwd,
              messageRef: i18nRef('toast.permissionRequired.message', {
                tool: payload.tool_name,
                cwd: payload.cwd,
              }),
              timeoutMs: 6000,
            }),
          );
        }
        break;
      }

      case 'permission_resolved': {
        const payload = event.payload;
        this.clearApprovalActionIds(payload.request_id);
        const target = state.pendingApprovals.find(
          (approval) => approval.request_id === payload.request_id,
        );
        state.pendingApprovals = state.pendingApprovals.filter(
          (approval) => approval.request_id !== payload.request_id,
        );
        const sessionId = target?.session_id ?? payload.session_id;
        const sessionIndex = state.sessions.findIndex(
          (session) => session.session_id === sessionId,
        );
        if (sessionIndex >= 0) {
          const count = state.pendingApprovals.filter(
            (approval) => approval.session_id === sessionId,
          ).length;
          const announcementKey: TranslationKey =
            count === 1
              ? 'announce.approvalsPending.one'
              : 'announce.approvalsPending.other';
          const announcementParams = { count };
          state.liveAnnouncement = englishText(announcementKey, announcementParams);
          state.liveAnnouncementRef = i18nRef(announcementKey, announcementParams);
          const current = state.sessions[sessionIndex];
          state.sessions[sessionIndex] = {
            ...current,
            pending_approval_count: count,
            status: count === 0 && current.status === 'awaiting-approval' ? 'thinking' : current.status,
            active_tool: count === 0 ? null : current.active_tool,
            updated_at_ms: event.ts_ms,
          };
        }
        if (payload.decision === 'expired_cancelled') {
          state.systemNotices = state.systemNotices
            .concat(
              createNotice({
                kind: 'info',
                message: 'Approval closed because the session was cancelled',
                messageRef: i18nRef('notice.approvalClosedCancelled'),
                sessionId,
              }),
            )
            .slice(-50);
        }
        break;
      }

      case 'pool_metrics': {
        state.metrics = event.payload;
        state.metricsHistory = state.metricsHistory
          .concat(event.payload)
          .slice(-MAX_METRICS_HISTORY);
        state.metricsRing = state.metricsRing
          .concat(event.payload)
          .slice(-MAX_METRICS_HISTORY);
        break;
      }

      case 'conflict_update': {
        state.conflicts = event.payload.conflicts;
        break;
      }

      case 'sync_control': {
        const payload = event.payload;
        // A gateway restart reopens the seq space below the last seen frame.
        // Left undetected, every later frame is dropped as stale and the console
        // freezes silently, so treat the rollback as a full resync trigger.
        const replayToSeq = payload.to_seq;
        if (
          (payload.phase === 'replay_start' || payload.phase === 'replay_end') &&
          typeof replayToSeq === 'number' &&
          replayToSeq < state.lastSeq
        ) {
          state.lastSeq = replayToSeq;
          restartDetected = true;
        }
        if (payload.phase === 'replay_start') {
          state.connection = 'resyncing';
          state.resyncing = true;
        } else if (payload.phase === 'replay_end') {
          state.connection = 'connected';
          state.resyncing = false;
          replayEnded = true;
        } else if (payload.phase === 'gap_exceeded') {
          state.connection = 'resyncing';
          state.resyncing = true;
          const message = englishText('stream.divider.gapExceeded');
          const dividerRef = i18nRef('stream.divider.gapExceeded');
          state.systemNotices = state.systemNotices
            .concat(
              createNotice({
                kind: 'sync',
                message,
                title: 'Event gap exceeded',
                titleRef: i18nRef('banner.gapTitle'),
                messageRef: dividerRef,
              }),
            )
            .slice(-50);
          const selected = state.selectedSessionId;
          if (selected) {
            const divider: ConsoleEvent = {
              seq_id: event.seq_id,
              ts_ms: event.ts_ms,
              type: 'session_update',
              session_id: selected,
              batch_id: null,
              payload: {
                kind: 'system_divider',
                turn_id: 'system',
                block_id: 'system-divider-' + event.seq_id,
                delta: message,
                code: 'gap_exceeded',
                i18nRef: dividerRef,
              },
            };
            const existing = state.sessionEvents[selected] ?? [];
            state.sessionEvents[selected] = trimEventCache(existing.concat(divider));
          }
          gapExceeded = true;
        }
        break;
      }

      default:
        break;
    }

    return { gapExceeded, replayEnded, restartDetected };
  }

  private async resyncFromSnapshot(): Promise<void> {
    if (this.resyncInFlight) return;
    this.resyncInFlight = true;
    this.clearResyncFailsafe();
    this.patch(() => ({ connection: 'resyncing', resyncing: true }));
    // The old socket must stop delivering frames before the snapshot request
    // starts; a frame committed mid-fetch would reopen a hole after the snapshot.
    this.teardownSocket();
    this.incoming = [];
    try {
      const snapshot = await fetchSnapshot();
      if (!this.shouldRun) return;
      this.applySnapshot(snapshot, true);
    } catch (error) {
      const detail = describeError(error);
      this.addNotice({
        kind: 'error',
        message: 'Snapshot resync failed: ' + detail,
        title: 'Gateway error',
        titleRef: i18nRef('banner.gatewayError'),
        messageRef: i18nRef('notice.resyncFailed', { error: detail }),
      });
    } finally {
      this.resyncInFlight = false;
      if (this.shouldRun) {
        this.teardownSocket();
        this.openSocket();
      }
    }
  }

  private applySnapshot(snapshot: SnapshotResponse, fromResync: boolean): void {
    const seen = new Set<string>();
    const sessions: SessionSummary[] = [];
    const previousById = new Map(
      this.state.sessions.map((session) => [session.session_id, session]),
    );
    for (const list of [
      snapshot.sessions_active,
      snapshot.sessions_queued,
      snapshot.sessions_recent,
    ]) {
      for (const session of list) {
        if (seen.has(session.session_id)) continue;
        seen.add(session.session_id);
        sessions.push(
          preservePositiveUsage(session, previousById.get(session.session_id)),
        );
      }
    }

    const metricsHistory = (snapshot.metrics_history_60s ?? []).slice(-MAX_METRICS_HISTORY);
    const lastMetric = metricsHistory.length > 0 ? metricsHistory[metricsHistory.length - 1] : null;
    const selectedSessionId =
      this.state.selectedSessionId && seen.has(this.state.selectedSessionId)
        ? this.state.selectedSessionId
        : null;

    // A resync snapshot supersedes the sticky "synced from snapshot" banner.
    const systemNotices = fromResync
      ? this.state.systemNotices.filter((notice) => notice.kind !== 'sync')
      : this.state.systemNotices;

    const next: ConsoleState = {
      ...this.state,
      snapshotLoadedAt: Date.now(),
      config: snapshot.config,
      gatewayMeta: snapshot.gateway_meta,
      metrics: lastMetric ?? this.state.metrics,
      metricsHistory,
      metricsRing: metricsHistory,
      sessions,
      batches: snapshot.batches ?? [],
      pendingApprovals: snapshot.pending_approvals ?? [],
      conflicts: snapshot.conflicts ?? [],
      lastSeq: fromResync
        ? snapshot.snapshot_seq
        : Math.max(this.state.lastSeq, snapshot.snapshot_seq),
      selectedSessionId,
      systemNotices,
    };
    this.commit(next);
  }

  async refreshSnapshot(): Promise<SnapshotResponse | null> {
    try {
      const snapshot = await fetchSnapshot();
      if (!this.shouldRun) return snapshot;
      this.applySnapshot(snapshot, false);
      return snapshot;
    } catch (error) {
      const detail = describeError(error);
      this.pushToast({
        kind: 'error',
        title: 'Snapshot refresh failed',
        titleRef: i18nRef('toast.snapshotRefreshFailed.title'),
        message: detail,
        messageRef: i18nRef('toast.errorDetail', { error: detail }),
      });
      return null;
    }
  }

  private announcePendingApprovals(): void {
    const count = this.state.pendingApprovals.length;
    const key: TranslationKey =
      count === 0
        ? 'announce.connectionRestored'
        : count === 1
          ? 'announce.approvalsPending.one'
          : 'announce.approvalsPending.other';
    const params = count === 0 ? undefined : { count };
    this.patch(() => ({
      liveAnnouncement: englishText(key, params),
      liveAnnouncementRef: i18nRef(key, params),
    }));
    if (count === 0) return;
    const toastKey: TranslationKey =
      count === 1
        ? 'toast.permissionAwaiting.one'
        : 'toast.permissionAwaiting.other';
    this.pushToast({
      kind: 'warning',
      title: englishText(toastKey, { count }),
      titleRef: i18nRef(toastKey, { count }),
      timeoutMs: 8000,
    });
  }

  /* ------------------------- selection + events ------------------------- */

  selectSession = (sessionId: string | null): void => {
    const session = sessionId
      ? this.state.sessions.find((item) => item.session_id === sessionId)
      : undefined;
    const parentBatchId = session?.batch_id ?? null;
    const expandBatchId =
      parentBatchId !== null &&
      this.state.collapsedBatches[parentBatchId] === true
        ? parentBatchId
        : null;
    this.patch((state) => ({
      selectedSessionId: sessionId,
      ...(expandBatchId !== null
        ? {
            collapsedBatches: {
              ...state.collapsedBatches,
              [expandBatchId]: false,
            },
          }
        : {}),
    }));
    if (sessionId && this.state.sessionEvents[sessionId] === undefined) {
      void this.loadSessionEvents(sessionId);
    }
  };

  ensureSessionVisible = (sessionId: string): void => {
    const session = this.state.sessions.find((item) => item.session_id === sessionId);
    const batchId = session?.batch_id;
    if (!batchId || this.state.collapsedBatches[batchId] !== true) return;
    this.patch((state) => ({
      collapsedBatches: { ...state.collapsedBatches, [batchId]: false },
    }));
  };

  toggleBatchCollapsed = (batchId: string): void => {
    if (!batchId) return;
    this.patch((state) => ({
      collapsedBatches: {
        ...state.collapsedBatches,
        [batchId]: state.collapsedBatches[batchId] !== true,
      },
    }));
  };

  setBatchCollapsed = (batchId: string, collapsed: boolean): void => {
    if (!batchId) return;
    this.patch((state) => ({
      collapsedBatches: { ...state.collapsedBatches, [batchId]: collapsed },
    }));
  };

  expandAllBatches = (): void => {
    this.patch(() => ({ collapsedBatches: {} }));
  };

  collapseAllBatches = (batchIds: string[]): void => {
    if (batchIds.length === 0) return;
    this.patch((state) => {
      const collapsedBatches = { ...state.collapsedBatches };
      for (const batchId of batchIds) {
        if (batchId) collapsedBatches[batchId] = true;
      }
      return { collapsedBatches };
    });
  };

  loadSessionEvents = async (
    sessionId: string,
    options: LoadSessionEventsOptions = {},
  ): Promise<void> => {
    if (this.state.eventsLoading[sessionId]) return;
    if (
      !options.force &&
      options.beforeSeq === undefined &&
      options.afterSeq === undefined &&
      this.state.sessionEvents[sessionId] !== undefined
    ) {
      return;
    }

    this.patch((state) => ({
      eventsLoading: { ...state.eventsLoading, [sessionId]: true },
    }));

    const query: SessionEventsQuery = {
      before_seq: options.beforeSeq,
      after_seq: options.afterSeq,
      limit: options.limit ?? 200,
    };

    try {
      const response = await getSessionEvents(sessionId, query);
      this.patch((state) => {
        const existing = state.sessionEvents[sessionId] ?? [];
        const bySeq = new Map<number, ConsoleEvent>();
        for (const item of response.events ?? []) bySeq.set(item.seq_id, item);
        for (const item of existing) bySeq.set(item.seq_id, item);
        const merged = Array.from(bySeq.values()).sort((left, right) => left.seq_id - right.seq_id);
        return {
          sessionEvents: {
            ...state.sessionEvents,
            [sessionId]: trimEventCache(merged),
          },
          eventsHasMore: {
            ...state.eventsHasMore,
            [sessionId]: response.has_more ?? (response.events?.length ?? 0) >= (options.limit ?? 200),
          },
        };
      });
    } catch (error) {
      const detail = describeError(error);
      this.pushToast({
        kind: 'error',
        title: 'Failed to load session events',
        titleRef: i18nRef('toast.eventsLoadFailed.title'),
        message: detail,
        messageRef: i18nRef('toast.errorDetail', { error: detail }),
      });
    } finally {
      this.patch((state) => ({
        eventsLoading: { ...state.eventsLoading, [sessionId]: false },
      }));
    }
  };

  loadOlderEvents = async (sessionId: string): Promise<void> => {
    const existing = this.state.sessionEvents[sessionId] ?? [];
    const first = existing[0];
    await this.loadSessionEvents(sessionId, {
      beforeSeq: first ? first.seq_id : undefined,
      force: true,
    });
  };

  /* ------------------------------ UI state ------------------------------ */

  setFilter = (patch: Partial<SessionFilter>): void => {
    this.patch((state) => ({ filter: { ...state.filter, ...patch } }));
  };

  resetFilter = (): void => {
    this.patch(() => ({ filter: { ...DEFAULT_FILTER, statuses: [] } }));
  };

  setDensity = (density: DensityMode): void => {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(DENSITY_STORAGE_KEY, density);
      }
    } catch {
      /* ignore persistence failures */
    }
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.density = density;
    }
    this.patch(() => ({ density }));
  };

  toggleDensity = (): void => {
    this.setDensity(this.state.density === 'compact' ? 'comfortable' : 'compact');
  };

  setFocusMode = (enabled: boolean): void => {
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.focusMode = String(enabled);
    }
    this.patch(() => ({ focusMode: enabled }));
  };

  toggleFocusMode = (): void => {
    this.setFocusMode(!this.state.focusMode);
  };

  /* -------------------------- two-step cancel --------------------------- */

  private armCancel(target: CancelTarget): void {
    if (this.cancelHandle !== null) {
      clearInterval(this.cancelHandle);
      this.cancelHandle = null;
    }
    const now = Date.now();
    const state: CancelConfirmState = {
      target,
      startedAt: now,
      expiresAt: now + CANCEL_CONFIRM_WINDOW_MS,
      remainingMs: CANCEL_CONFIRM_WINDOW_MS,
    };
    this.patch(() => ({ cancelConfirm: state }));
    this.cancelHandle = setInterval(() => {
      const current = this.state.cancelConfirm;
      if (!current) {
        if (this.cancelHandle !== null) clearInterval(this.cancelHandle);
        this.cancelHandle = null;
        return;
      }
      const remaining = current.expiresAt - Date.now();
      if (remaining <= 0) {
        this.dismissCancel();
        return;
      }
      this.patch(() => ({
        cancelConfirm: { ...current, remainingMs: remaining },
      }));
    }, 100);
  }

  beginCancelSession = (sessionId: string): void => {
    this.armCancel({ kind: 'session', sessionId });
  };

  beginCancelBatch = (batchId: string, sessionIds?: string[]): void => {
    this.armCancel({ kind: 'batch', batchId, sessionIds });
  };

  dismissCancel = (): void => {
    if (this.cancelHandle !== null) {
      clearInterval(this.cancelHandle);
      this.cancelHandle = null;
    }
    this.patch(() => ({ cancelConfirm: null }));
  };

  confirmCancel = async (): Promise<void> => {
    const current = this.state.cancelConfirm;
    if (!current) return;
    this.dismissCancel();

    if (current.target.kind === 'session') {
      const sessionId = current.target.sessionId;
      this.patch((state) => ({
        cancellingSessions: { ...state.cancellingSessions, [sessionId]: true },
        sessions: state.sessions.map((session) =>
          session.session_id === sessionId ? { ...session, cancelling: true } : session,
        ),
      }));
      try {
        const response = await apiCancelSession(sessionId);
        this.patch((state) => ({
          sessions: state.sessions.map((session) =>
            session.session_id === sessionId
              ? {
                  ...session,
                  status: response.status === 'cancelled' ? 'cancelled' : session.status,
                  cancelling: response.status !== 'cancelled',
                }
              : session,
          ),
        }));
        this.pushToast({
          kind: 'success',
          title: 'Cancel requested',
          titleRef: i18nRef('toast.cancelRequested.title'),
          message: sessionId + ' · ' + response.status,
          messageRef: i18nRef('toast.cancelRequested.message', {
            id: sessionId,
            status: response.status,
          }),
        });
      } catch (error) {
        // A failed cancel must release the optimistic flag, otherwise the
        // cancelling guard would keep this session's approvals locked forever.
        this.patch((state) => ({
          sessions: state.sessions.map((session) =>
            session.session_id === sessionId ? { ...session, cancelling: false } : session,
          ),
        }));
        const detail = describeError(error);
        this.pushToast({
          kind: 'error',
          title: 'Cancel failed',
          titleRef: i18nRef('toast.cancelFailed.title'),
          message: detail,
          messageRef: i18nRef('toast.errorDetail', { error: detail }),
        });
      } finally {
        this.patch((state) => ({
          cancellingSessions: { ...state.cancellingSessions, [sessionId]: false },
        }));
      }
      return;
    }

    const batchId = current.target.batchId;
    const sessionIds = current.target.sessionIds;
    try {
      const response = await apiCancelBatch({
        batch_id: batchId,
        session_ids: sessionIds,
      });
      const affected = new Set(response.items.map((item) => item.session_id));
      this.patch((state) => ({
        sessions: state.sessions.map((session) =>
          affected.has(session.session_id) ? { ...session, cancelling: true } : session,
        ),
      }));
      this.pushToast({
        kind: 'success',
        title: 'Batch cancel requested',
        titleRef: i18nRef('toast.batchCancelRequested.title'),
        message: batchId + ' · ' + response.items.length + ' sessions',
        messageRef: i18nRef('toast.batchCancelRequested.message', {
          batch: batchId,
          count: response.items.length,
        }),
      });
    } catch (error) {
      const detail = describeError(error);
      this.pushToast({
        kind: 'error',
        title: 'Batch cancel failed',
        titleRef: i18nRef('toast.batchCancelFailed.title'),
        message: detail,
        messageRef: i18nRef('toast.errorDetail', { error: detail }),
      });
    }
  };

  /* ------------------------------- toasts ------------------------------- */

  pushToast = (input: ToastInput): string => {
    const toast = createToast(input);
    // Replay floods are silenced, but an error raised mid-resync must stay visible.
    if (this.state.resyncing && input.kind !== 'error') return toast.id;
    this.patch((state) => ({ toasts: state.toasts.concat(toast).slice(-5) }));
    this.scheduleToastDismiss(toast);
    return toast.id;
  };

  dismissToast = (id: string): void => {
    const timer = this.toastTimers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.toastTimers.delete(id);
    }
    this.patch((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) }));
  };

  private scheduleToastDismiss(toast: Toast): void {
    if (toast.timeoutMs <= 0) return;
    const handle = setTimeout(() => {
      this.toastTimers.delete(toast.id);
      this.dismissToast(toast.id);
    }, toast.timeoutMs);
    this.toastTimers.set(toast.id, handle);
  }

  private addNotice(seed: NoticeSeed): void {
    this.patch((state) => ({
      systemNotices: state.systemNotices.concat(createNotice(seed)).slice(-50),
    }));
  }

  dismissSystemNotice = (id: string): void => {
    this.patch((state) => ({
      systemNotices: state.systemNotices.filter((notice) => notice.id !== id),
    }));
  };

  clearSystemNotices = (): void => {
    this.patch(() => ({ systemNotices: [] }));
  };

  /* ----------------------------- permissions ---------------------------- */

  resolvePermission = async (
    requestId: string,
    decision: ResolvablePermissionDecision,
  ): Promise<void> => {
    const request = this.state.pendingApprovals.find((item) => item.request_id === requestId);
    const sessionId = request?.session_id;
    if (sessionId && this.isSessionCancelling(sessionId)) {
      const message =
        'Approval locked · ' + sessionId + ' is cancelling; the request will expire automatically.';
      this.addNotice({
        kind: 'info',
        message,
        messageRef: i18nRef('notice.approvalLocked', { id: sessionId }),
        sessionId,
      });
      this.pushToast({
        kind: 'info',
        title: 'Approval locked',
        titleRef: i18nRef('toast.approvalLocked.title'),
        message,
        messageRef: i18nRef('toast.approvalLocked.message', { id: sessionId }),
      });
      return;
    }
    if (this.state.resolvingApprovals[requestId]) return;
    this.patch((state) => ({
      resolvingApprovals: { ...state.resolvingApprovals, [requestId]: true },
    }));

    const actionKey = requestId + ':' + decision;
    let actionId = this.approvalActionIds.get(actionKey);
    if (!actionId) {
      actionId = uid('approval');
      this.approvalActionIds.set(actionKey, actionId);
    }

    try {
      const result = await apiResolveApproval(requestId, decision, actionId);
      this.clearApprovalActionIds(requestId);
      this.removeApproval(requestId, sessionId);
      if (result.expiredCancelled) {
        this.addNotice({
          kind: 'info',
          message: 'Approval closed because the session was cancelled',
          messageRef: i18nRef('notice.approvalClosedCancelled'),
          sessionId,
        });
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        this.clearApprovalActionIds(requestId);
      }
      if (error instanceof ApiError && error.code === 'expired_cancelled') {
        this.removeApproval(requestId, sessionId);
        this.addNotice({
          kind: 'info',
          message: 'Approval closed because the session was cancelled',
          messageRef: i18nRef('notice.approvalClosedCancelled'),
          sessionId,
        });
      } else {
        const detail = describeError(error);
        this.pushToast({
          kind: 'error',
          title: 'Approval failed',
          titleRef: i18nRef('toast.approvalFailed.title'),
          message: detail,
          messageRef: i18nRef('toast.errorDetail', { error: detail }),
        });
      }
    } finally {
      this.patch((state) => {
        const nextResolving = { ...state.resolvingApprovals };
        delete nextResolving[requestId];
        return { resolvingApprovals: nextResolving };
      });
    }
  };

  private removeApproval(requestId: string, sessionId?: string): void {
    this.patch((state) => {
      const pendingApprovals = state.pendingApprovals.filter(
        (approval) => approval.request_id !== requestId,
      );
      const sessions = state.sessions.map((session) => {
        if (session.session_id !== sessionId) return session;
        const count = pendingApprovals.filter(
          (approval) => approval.session_id === sessionId,
        ).length;
        return {
          ...session,
          pending_approval_count: count,
          status:
            count === 0 && session.status === 'awaiting-approval' ? 'thinking' : session.status,
          active_tool: count === 0 ? null : session.active_tool,
        };
      });
      return { pendingApprovals, sessions };
    });
  }

  /** True while a cancel request for this session is in flight or still settling. */
  private isSessionCancelling(sessionId: string): boolean {
    if (this.state.cancellingSessions[sessionId] === true) return true;
    const session = this.state.sessions.find((item) => item.session_id === sessionId);
    return session?.cancelling === true;
  }

  /** Drop every cached idempotency key for one request (both decisions). */
  private clearApprovalActionIds(requestId: string): void {
    const prefix = requestId + ':';
    for (const key of Array.from(this.approvalActionIds.keys())) {
      if (key.startsWith(prefix)) this.approvalActionIds.delete(key);
    }
  }

  /* ------------------------------- config ------------------------------- */

  patchConcurrency = async (maxConcurrency: number): Promise<void> => {
    try {
      const response = await patchConfig({ max_concurrency: maxConcurrency });
      this.patch((state) => ({
        config: state.config
          ? { ...state.config, max_concurrency: response.max_concurrency }
          : state.config,
        metrics: state.metrics
          ? {
              ...state.metrics,
              max_concurrency: response.max_concurrency,
              draining: response.draining,
              draining_excess: Math.max(0, response.running - response.max_concurrency),
            }
          : state.metrics,
      }));
      this.pushToast({
        kind: 'success',
        title: 'Concurrency updated',
        titleRef: i18nRef('toast.concurrencyUpdated.title'),
        message: 'Target max ' + response.max_concurrency,
        messageRef: i18nRef('toast.concurrencyUpdated.message', {
          max: response.max_concurrency,
        }),
      });
    } catch (error) {
      const detail = describeError(error);
      this.pushToast({
        kind: 'error',
        title: 'Concurrency update failed',
        titleRef: i18nRef('toast.concurrencyUpdateFailed.title'),
        message: detail,
        messageRef: i18nRef('toast.errorDetail', { error: detail }),
      });
    }
  };

  updateApprovalPolicy = async (policy: ApprovalPolicy): Promise<void> => {
    try {
      const updated = await patchConfig(policy);
      this.patch((state) => ({
        config: state.config ? { ...state.config, approval_policy: updated } : state.config,
      }));
      this.pushToast({
        kind: 'success',
        title: 'Approval policy saved',
        titleRef: i18nRef('toast.approvalPolicySaved.title'),
      });
    } catch (error) {
      const detail = describeError(error);
      this.pushToast({
        kind: 'error',
        title: 'Approval policy update failed',
        titleRef: i18nRef('toast.approvalPolicyUpdateFailed.title'),
        message: detail,
        messageRef: i18nRef('toast.errorDetail', { error: detail }),
      });
    }
  };
}

/* ----------------------------------------------------------------------------
   Default singleton + React bindings
   -------------------------------------------------------------------------- */

export const consoleStore = new ConsoleStore();

const ConsoleStoreContext = createContext<ConsoleStore | null>(null);

function useStore(): ConsoleStore {
  return useContext(ConsoleStoreContext) ?? consoleStore;
}

export function ConsoleProvider({ store = consoleStore, autoConnect = true, children }: ConsoleProviderProps) {
  useEffect(() => {
    if (!autoConnect) return undefined;
    store.start();
    return () => store.stop();
  }, [store, autoConnect]);

  return createElement(ConsoleStoreContext.Provider, { value: store }, children);
}

export function useConsoleStore(): ConsoleState {
  const store = useStore();
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}

export function useConsoleActions(): ConsoleActions {
  return useStore().actions;
}

/** Complete state + operation surface consumed by the App assembly layer. */
export type NexusStore = ConsoleState &
  ConsoleActions & {
    /** Alias matching types.ConnectionState naming. */
    connectionState: ConnectionStatus;
    /** Nested action bag for components that prefer explicit namespaces. */
    actions: ConsoleActions;
  };

/**
 * Single-hook console store: full state and stable action functions.
 * State updates are committed at most once per animation frame by ConsoleStore.
 */
export function useNexusStore(): NexusStore {
  const state = useConsoleStore();
  const actions = useConsoleActions();
  return useMemo(
    () => ({ ...state, ...actions, connectionState: state.connection, actions }),
    [state, actions],
  );
}

export function useConsoleSelector<T>(
  selector: (state: ConsoleState) => T,
  isEqual: (left: T, right: T) => boolean = (left, right) => shallowEqual(left, right),
): T {
  const store = useStore();
  const selectorRef = useRef(selector);
  const equalityRef = useRef(isEqual);
  const cacheRef = useRef<{ hasValue: boolean; value: T }>({
    hasValue: false,
    value: undefined as unknown as T,
  });

  if (selectorRef.current !== selector) {
    selectorRef.current = selector;
    cacheRef.current = { hasValue: false, value: undefined as unknown as T };
  }
  equalityRef.current = isEqual;

  const getSnapshot = useCallback(() => {
    const nextValue = selectorRef.current(store.getState());
    if (!cacheRef.current.hasValue || !equalityRef.current(cacheRef.current.value, nextValue)) {
      cacheRef.current = { hasValue: true, value: nextValue };
    }
    return cacheRef.current.value;
  }, [store]);

  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}

export function useConnectionStatus(): ConnectionStatus {
  return useConsoleSelector((state) => state.connection);
}

export function useSelectedSession(): SessionSummary | null {
  return useConsoleSelector((state) => selectSelectedSession(state));
}

export function useSelectedSessionEvents(): ConsoleEvent[] {
  return useConsoleSelector((state) => selectSelectedSessionEvents(state));
}

/* ----------------------------------------------------------------------------
   Pure selectors for useConsoleSelector
   -------------------------------------------------------------------------- */

const EMPTY_EVENTS: ConsoleEvent[] = [];

export function selectVisibleSessions(state: ConsoleState): SessionSummary[] {
  const filter = state.filter;
  const search = filter.search.trim().toLowerCase();
  const conflictIds = filter.conflictOnly
    ? new Set(state.conflicts.flatMap((conflict) => conflict.session_ids))
    : null;

  return state.sessions.filter((session) => {
    if (filter.statuses.length > 0 && !filter.statuses.includes(session.status)) return false;
    if (filter.mode !== 'all' && session.mode !== filter.mode) return false;
    if (filter.batchId && session.batch_id !== filter.batchId) return false;
    if (filter.cwdPrefix && !session.cwd.startsWith(filter.cwdPrefix)) return false;
    if (conflictIds && !conflictIds.has(session.session_id)) return false;
    if (!search) return true;
    const haystack = [
      session.session_id,
      session.label ?? '',
      session.cwd,
      session.workspace_key,
      session.active_tool ?? '',
      session.prompt_preview,
      session.last_summary,
      session.model,
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(search);
  });
}

export function selectSelectedSession(state: ConsoleState): SessionSummary | null {
  if (!state.selectedSessionId) return null;
  return state.sessions.find((session) => session.session_id === state.selectedSessionId) ?? null;
}

export function selectSelectedSessionEvents(state: ConsoleState): ConsoleEvent[] {
  if (!state.selectedSessionId) return EMPTY_EVENTS;
  return state.sessionEvents[state.selectedSessionId] ?? EMPTY_EVENTS;
}

export function selectPendingApprovalCount(state: ConsoleState): number {
  return state.pendingApprovals.length;
}

export function selectDrainState(state: ConsoleState): DrainState | null {
  if (!state.metrics) return null;
  const targetMax = state.config?.max_concurrency ?? state.metrics.max_concurrency;
  const running = state.metrics.running;
  return {
    running,
    maxConcurrency: state.metrics.max_concurrency,
    targetMax,
    draining: state.metrics.draining || running > targetMax,
    drainingExcess: Math.max(
      state.metrics.draining_excess,
      running - targetMax,
      0,
    ),
  };
}

export function selectWorkerStatusCounts(state: ConsoleState): Record<WorkerStatus, number> {
  const counts = Object.fromEntries(WORKER_STATUSES.map((status) => [status, 0])) as Record<
    WorkerStatus,
    number
  >;
  for (const session of state.sessions) {
    counts[session.status] = (counts[session.status] ?? 0) + 1;
  }
  return counts;
}

export function selectActiveSessionCount(state: ConsoleState): number {
  return state.sessions.filter((session) => isActiveStatus(session.status)).length;
}

export function selectTerminalSessionCount(state: ConsoleState): number {
  return state.sessions.filter((session) => isTerminalStatus(session.status)).length;
}

