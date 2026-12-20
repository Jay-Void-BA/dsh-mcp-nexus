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
  DEFAULT_REQUEST_TIMEOUT_MS,
  buildWsUrl,
  cancelBatch as apiCancelBatch,
  cancelSession as apiCancelSession,
  clearStoredAuthToken,
  fetchSnapshot,
  getSessionEvents,
  getStoredAuthToken,
  patchConfig,
  resolveApproval as apiResolveApproval,
  setStoredAuthToken,
} from './api';
import type { I18nRef, TranslationKey } from './i18n';
import {
  MAX_GLOBAL_CACHED_EVENTS,
  MAX_GLOBAL_CACHED_TEXT_BYTES,
  MAX_METRICS_HISTORY,
  applyUpdateToSession,
  createToast as createToastFromLogic,
  detectRestart,
  englishText,
  i18nRef,
  mergeIncoming,
  mergeLifecycleSession,
  parseEnvelope,
  preservePositiveUsage,
  pruneRemovedSessionCaches,
  selectActiveSessionCount as selectActiveSessionCountFromLogic,
  selectDrainState as selectDrainStateFromLogic,
  selectPendingApprovalCount as selectPendingApprovalCountFromLogic,
  selectSelectedSession as selectSelectedSessionFromLogic,
  selectSelectedSessionEvents as selectSelectedSessionEventsFromLogic,
  selectTerminalSessionCount as selectTerminalSessionCountFromLogic,
  selectVisibleSessions as selectVisibleSessionsFromLogic,
  selectWorkerStatusCounts as selectWorkerStatusCountsFromLogic,
  shallowEqual,
  trimEventCache,
  trimGlobalEventCache,
} from './storeLogic';
import type {
  ApprovalPolicy,
  AuthState,
  BatchSummary,
  CancelConfirmState,
  CancelTarget,
  ConflictGroup,
  ConsoleEvent,
  ConnectionStatus,
  DensityMode,
  DrainState,
  GatewayConfig,
  GatewayMeta,
  PermissionRequest,
  PoolMetrics,
  ResolvablePermissionDecision,
  SessionEventsQuery,
  SessionFilter,
  SessionSummary,
  SnapshotResponse,
  SystemNotice,
  Toast,
  ToastInput,
  WorkerStatus,
} from './types';

export {
  MAX_CACHED_EVENTS_PER_SESSION,
  MAX_CACHED_TEXT_BYTES,
  MAX_GLOBAL_CACHED_EVENTS,
  MAX_GLOBAL_CACHED_TEXT_BYTES,
  MAX_METRICS_HISTORY,
  applyUpdateToSession,
  detectRestart,
  estimateEventBytes,
  mergeIncoming,
  mergeLifecycleSession,
  parseEnvelope,
  preservePositiveUsage,
  pruneRemovedSessionCaches,
  shallowEqual,
  trimEventCache,
  trimGlobalEventCache,
} from './storeLogic';

/* ----------------------------------------------------------------------------
   Constants
   -------------------------------------------------------------------------- */

const DENSITY_STORAGE_KEY = 'dsh-mcp-nexus:density';

export const CANCEL_CONFIRM_WINDOW_MS = 3000;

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
  /** Unique gateway boot id observed from snapshot/sync_control (P0-6). */
  bootId: string | null;
  snapshotLoadedAt: number | null;
  /** Token auth status frozen for TokenAuthModal (P0-7). */
  authRequired: boolean;
  authState: AuthState;
  snapshotLoading: boolean;
  snapshotError: string | null;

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
  loadingOlder: Record<string, boolean>;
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
  /** Expand multiple batches in a single state commit (P1-2). */
  expandBatches(batchIds: string[]): void;
  loadSessionEvents(sessionId: string, options?: LoadSessionEventsOptions): Promise<void>;
  /** Transparent backwards pagination via before_seq. */
  loadOlderEvents(sessionId: string): Promise<void>;
  /** Submit a gateway access token (stored in sessionStorage) and reconnect. */
  submitAuthToken(token: string): Promise<void>;
  /** Clear any stored gateway token and mark auth required. */
  clearAuthToken(): void;
  /** Dismiss the auth modal without clearing the stored token. */
  closeAuthModal(): void;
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

function createToast(input: ToastInput): Toast {
  return createToastFromLogic({
    ...input,
    id: input.id ?? uid('toast'),
  });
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

/* ----------------------------------------------------------------------------
   Store
   -------------------------------------------------------------------------- */

function createInitialState(): ConsoleState {
  const tokenPresent = getStoredAuthToken() !== null;
  return {
    connection: 'hydrating',
    resyncing: false,
    reconnectAttempt: 0,
    lastSeq: 0,
    bootId: null,
    snapshotLoadedAt: null,
    authRequired: false,
    authState: { unauthorized: false, tokenPresent },
    snapshotLoading: false,
    snapshotError: null,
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
    loadingOlder: {},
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
  /** Shared in-flight snapshot request for bootstrap/refresh/resync (P0-3). */
  private snapshotInFlight: Promise<SnapshotResponse> | null = null;
  /** LRU access order for session event caches (oldest first, P0-4). */
  private eventAccessOrder: string[] = [];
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

  /* --------------------------- auth + snapshot --------------------------- */

  private markUnauthorized(): void {
    this.clearReconnectTimer();
    this.teardownSocket();
    this.patch(() => ({
      authRequired: true,
      authState: { unauthorized: true, tokenPresent: getStoredAuthToken() !== null },
      connection: 'offline_manual',
      resyncing: false,
    }));
  }

  private isUnauthorizedError(error: unknown): boolean {
    return error instanceof ApiError && error.isUnauthorized;
  }

  private describeSnapshotFailure(
    error: unknown,
    kind: 'bootstrap' | 'resync' | 'refresh',
  ): string {
    const detail = describeError(error);
    const isTimeout = error instanceof ApiError && error.isTimeout;
    const timeoutKey: TranslationKey =
      kind === 'resync' ? 'notice.resyncTimeout' : 'notice.snapshotTimeout';
    const noticeKey: TranslationKey =
      kind === 'resync' ? 'notice.resyncFailed' : 'notice.snapshotFailed';
    if (isTimeout) {
      const message = englishText(timeoutKey, { timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS });
      this.addNotice({
        kind: 'error',
        message,
        title: 'Gateway error',
        titleRef: i18nRef('banner.gatewayError'),
        messageRef: i18nRef(timeoutKey, { timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS }),
      });
      return message;
    }
    this.addNotice({
      kind: 'error',
      message: (kind === 'resync' ? 'Snapshot resync failed: ' : 'Snapshot failed: ') + detail,
      title: 'Gateway error',
      titleRef: i18nRef('banner.gatewayError'),
      messageRef: i18nRef(noticeKey, { error: detail }),
    });
    return detail;
  }

  /**
   * Single-flight snapshot fetch shared by bootstrap, refreshSnapshot and
   * resyncFromSnapshot (P0-3). Uses the default 8000 ms timeout in api.ts.
   */
  private fetchSnapshotOnce(): Promise<SnapshotResponse> {
    if (!this.snapshotInFlight) {
      this.snapshotInFlight = fetchSnapshot().finally(() => {
        this.snapshotInFlight = null;
      });
    }
    return this.snapshotInFlight;
  }

  private async bootstrap(): Promise<void> {
    this.patch(() => ({ connection: 'hydrating', resyncing: false, snapshotLoading: true }));
    try {
      const snapshot = await this.fetchSnapshotOnce();
      if (!this.shouldRun) return;
      this.applySnapshot(snapshot, false);
      this.patch(() => ({ snapshotLoading: false, snapshotError: null }));
    } catch (error) {
      if (!this.shouldRun) return;
      if (this.isUnauthorizedError(error)) {
        this.patch(() => ({ snapshotLoading: false, snapshotError: 'unauthorized' }));
        this.markUnauthorized();
        return;
      }
      const detail = this.describeSnapshotFailure(error, 'bootstrap');
      this.patch(() => ({ snapshotLoading: false, snapshotError: detail }));
    }
    if (!this.shouldRun) return;
    if (this.state.authRequired) return;
    this.openSocket();
  }

  /* ------------------------------ WebSocket ------------------------------ */

  private openSocket(): void {
    if (!this.shouldRun) return;
    if (this.state.authRequired) return;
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
    if (this.state.authRequired) return;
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
    this.patch(() => ({
      connection: 'reconnecting',
      resyncing: false,
      reconnectAttempt: 0,
      authRequired: false,
    }));
    this.teardownSocket();
    this.openSocket();
  };

  submitAuthToken = async (token: string): Promise<void> => {
    setStoredAuthToken(token);
    this.reconnectAttempt = 0;
    this.clearReconnectTimer();
    this.patch(() => ({
      authRequired: false,
      authState: { unauthorized: false, tokenPresent: getStoredAuthToken() !== null },
      snapshotError: null,
    }));
    this.shouldRun = true;
    await this.bootstrap();
  };

  clearAuthToken = (): void => {
    clearStoredAuthToken();
    this.clearReconnectTimer();
    this.teardownSocket();
    this.patch(() => ({
      authRequired: true,
      authState: { unauthorized: true, tokenPresent: false },
      connection: 'offline_manual',
      resyncing: false,
    }));
  };

  closeAuthModal = (): void => {
    this.patch(() => ({
      authRequired: false,
      connection: this.state.connection === 'connected' ? 'connected' : 'offline_manual',
    }));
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
    if (reduced.replayEnded && !reduced.restartDetected) {
      this.clearResyncFailsafe();
      this.announcePendingApprovals();
    }
  }

  private touchEventSession(sessionId: string): void {
    const index = this.eventAccessOrder.indexOf(sessionId);
    if (index >= 0) this.eventAccessOrder.splice(index, 1);
    this.eventAccessOrder.push(sessionId);
  }

  private reduceEvents(events: ConsoleEvent[]): {
    state: ConsoleState;
    addedToasts: Toast[];
    gapExceeded: boolean;
    replayEnded: boolean;
    restartDetected: boolean;
  } {
    // Structural sharing (P0-5): start from the current state and only clone
    // array/object fields when the corresponding event actually mutates them.
    const next: ConsoleState = { ...this.state };
    let sessionsTouched = false;
    let pendingApprovalsTouched = false;
    let conflictsTouched = false;
    let metricsTouched = false;
    let sessionEventsTouched = false;
    let systemNoticesTouched = false;

    const cacheAdds = new Map<string, ConsoleEvent[]>();
    const addedToasts: Toast[] = [];
    let gapExceeded = false;
    let replayEnded = false;
    let restartDetected = false;

    for (const event of events) {
      if (event.seq_id > next.lastSeq) next.lastSeq = event.seq_id;
      const flags = this.reduceEvent(
        next,
        event,
        cacheAdds,
        addedToasts,
        {
          markSessions: () => {
            if (!sessionsTouched) {
              next.sessions = [...next.sessions];
              sessionsTouched = true;
            }
          },
          markPendingApprovals: () => {
            if (!pendingApprovalsTouched) {
              next.pendingApprovals = [...next.pendingApprovals];
              pendingApprovalsTouched = true;
            }
          },
          markConflicts: () => {
            if (!conflictsTouched) {
              next.conflicts = [...next.conflicts];
              conflictsTouched = true;
            }
          },
          markMetrics: () => {
            if (!metricsTouched) {
              next.metricsHistory = [...next.metricsHistory];
              next.metricsRing = [...next.metricsRing];
              metricsTouched = true;
            }
          },
          markSessionEvents: () => {
            if (!sessionEventsTouched) {
              next.sessionEvents = { ...next.sessionEvents };
              sessionEventsTouched = true;
            }
          },
          markSystemNotices: () => {
            if (!systemNoticesTouched) {
              next.systemNotices = [...next.systemNotices];
              systemNoticesTouched = true;
            }
          },
        },
      );
      if (flags.gapExceeded) gapExceeded = true;
      if (flags.replayEnded) replayEnded = true;
      if (flags.restartDetected) restartDetected = true;
    }

    if (cacheAdds.size > 0) {
      if (!sessionEventsTouched) {
        next.sessionEvents = { ...next.sessionEvents };
        sessionEventsTouched = true;
      }
      for (const [sessionId, additions] of cacheAdds) {
        const existing = next.sessionEvents[sessionId] ?? [];
        next.sessionEvents[sessionId] = trimEventCache(existing.concat(additions));
        this.touchEventSession(sessionId);
      }
    }

    if (addedToasts.length > 0) {
      next.toasts = next.toasts.concat(addedToasts).slice(-5);
    }

    if (sessionEventsTouched && this.eventAccessOrder.length > 0) {
      const trimmed = trimGlobalEventCache(
        next.sessionEvents,
        this.eventAccessOrder,
        next.selectedSessionId,
        MAX_GLOBAL_CACHED_EVENTS,
        MAX_GLOBAL_CACHED_TEXT_BYTES,
      );
      if (trimmed.evictedSessionIds.length > 0) {
        next.sessionEvents = trimmed.sessionEvents;
        this.eventAccessOrder = this.eventAccessOrder.filter(
          (id) => !trimmed.evictedSessionIds.includes(id),
        );
      }
    }

    return { state: next, addedToasts, gapExceeded, replayEnded, restartDetected };
  }

  private reduceEvent(
    state: ConsoleState,
    event: ConsoleEvent,
    cacheAdds: Map<string, ConsoleEvent[]>,
    addedToasts: Toast[],
    marks: {
      markSessions: () => void;
      markPendingApprovals: () => void;
      markConflicts: () => void;
      markMetrics: () => void;
      markSessionEvents: () => void;
      markSystemNotices: () => void;
    },
  ): { gapExceeded: boolean; replayEnded: boolean; restartDetected: boolean } {
    let gapExceeded = false;
    let replayEnded = false;
    let restartDetected = false;

    switch (event.type) {
      case 'session_lifecycle': {
        const payload = event.payload;
        marks.markSessions();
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
            marks.markSessions();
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
        marks.markPendingApprovals();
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
          marks.markSessions();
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
        marks.markPendingApprovals();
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
          marks.markSessions();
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
          marks.markSystemNotices();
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
        marks.markMetrics();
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
        marks.markConflicts();
        state.conflicts = event.payload.conflicts;
        break;
      }

      case 'sync_control': {
        const payload = event.payload;
        // P0-6: detect gateway restart via boot_id change or seq rollback.
        const restart = detectRestart({
          previousBootId: state.bootId,
          incomingBootId: payload.boot_id,
          previousLastSeq: state.lastSeq,
          fromSeq:
            payload.phase === 'replay_start' || payload.phase === 'replay_end'
              ? payload.from_seq
              : undefined,
          toSeq:
            payload.phase === 'replay_start' || payload.phase === 'replay_end'
              ? payload.to_seq
              : undefined,
        });
        if (restart.nextBootId && restart.nextBootId !== state.bootId) {
          state.bootId = restart.nextBootId;
        }
        if (restart.restartDetected) {
          restartDetected = true;
          // Reset cursor so a restarted gateway is never masked by old seq.
          state.lastSeq = restart.nextLastSeq !== null ? restart.nextLastSeq : 0;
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
          marks.markSystemNotices();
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
            marks.markSessionEvents();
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
      const snapshot = await this.fetchSnapshotOnce();
      if (!this.shouldRun) return;
      this.applySnapshot(snapshot, true);
    } catch (error) {
      if (!this.shouldRun) return;
      if (this.isUnauthorizedError(error)) {
        this.markUnauthorized();
        return;
      }
      this.describeSnapshotFailure(error, 'resync');
    } finally {
      this.resyncInFlight = false;
      if (this.shouldRun && !this.state.authRequired) {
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

    const systemNotices = fromResync
      ? this.state.systemNotices.filter((notice) => notice.kind !== 'sync')
      : this.state.systemNotices;

    // P0-4: prune caches for sessions removed by the snapshot (keep selected).
    const pruned = pruneRemovedSessionCaches(
      this.state.sessionEvents,
      this.state.eventsHasMore,
      this.state.eventsLoading,
      seen,
      selectedSessionId,
    );
    if (pruned.removedSessionIds.length > 0) {
      this.eventAccessOrder = this.eventAccessOrder.filter(
        (id) => !pruned.removedSessionIds.includes(id),
      );
    }
    const prunedLoadingOlder = { ...this.state.loadingOlder };
    for (const id of pruned.removedSessionIds) delete prunedLoadingOlder[id];

    const snapshotBootId = snapshot.boot_id ?? snapshot.gateway_meta?.boot_id ?? null;
    const previousBootId = this.state.bootId;
    const bootChanged =
      snapshotBootId !== null &&
      previousBootId !== null &&
      snapshotBootId !== previousBootId;

    const next: ConsoleState = {
      ...this.state,
      snapshotLoadedAt: Date.now(),
      bootId: snapshotBootId ?? previousBootId,
      config: snapshot.config,
      gatewayMeta: snapshot.gateway_meta,
      metrics: lastMetric ?? this.state.metrics,
      metricsHistory,
      metricsRing: metricsHistory,
      sessions,
      batches: snapshot.batches ?? [],
      pendingApprovals: snapshot.pending_approvals ?? [],
      conflicts: snapshot.conflicts ?? [],
      lastSeq:
        fromResync || bootChanged
          ? snapshot.snapshot_seq
          : Math.max(this.state.lastSeq, snapshot.snapshot_seq),
      selectedSessionId,
      sessionEvents: pruned.sessionEvents,
      eventsHasMore: pruned.eventsHasMore,
      eventsLoading: pruned.eventsLoading,
      loadingOlder: prunedLoadingOlder,
      systemNotices,
    };
    this.commit(next);
  }

  async refreshSnapshot(): Promise<SnapshotResponse | null> {
    this.patch(() => ({ snapshotLoading: true }));
    try {
      const snapshot = await this.fetchSnapshotOnce();
      if (!this.shouldRun) {
        this.patch(() => ({ snapshotLoading: false }));
        return snapshot;
      }
      this.applySnapshot(snapshot, false);
      this.patch(() => ({ snapshotLoading: false, snapshotError: null }));
      return snapshot;
    } catch (error) {
      this.patch(() => ({ snapshotLoading: false }));
      if (this.isUnauthorizedError(error)) {
        this.markUnauthorized();
        return null;
      }
      const isTimeout = error instanceof ApiError && error.isTimeout;
      const detail = describeError(error);
      this.pushToast({
        kind: 'error',
        title: isTimeout ? 'Snapshot request timed out' : 'Snapshot refresh failed',
        titleRef: i18nRef(
          isTimeout ? 'toast.snapshotTimeout.title' : 'toast.snapshotRefreshFailed.title',
        ),
        message: detail,
        messageRef: isTimeout
          ? i18nRef('notice.snapshotTimeout', { timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS })
          : i18nRef('toast.errorDetail', { error: detail }),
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
    if (sessionId) {
      this.touchEventSession(sessionId);
      if (this.state.sessionEvents[sessionId] === undefined) {
        void this.loadSessionEvents(sessionId);
      }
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

  /** Expand multiple batches in one commit (P1-2). */
  expandBatches = (batchIds: string[]): void => {
    if (batchIds.length === 0) return;
    this.patch((state) => {
      let changed = false;
      const collapsedBatches = { ...state.collapsedBatches };
      for (const batchId of batchIds) {
        if (batchId && collapsedBatches[batchId] !== false) {
          collapsedBatches[batchId] = false;
          changed = true;
        }
      }
      return changed ? { collapsedBatches } : {};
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
      if (!this.shouldRun) return;
      this.touchEventSession(sessionId);
      this.patch((state) => {
        const existing = state.sessionEvents[sessionId] ?? [];
        const bySeq = new Map<number, ConsoleEvent>();
        for (const item of response.events ?? []) bySeq.set(item.seq_id, item);
        for (const item of existing) bySeq.set(item.seq_id, item);
        const merged = Array.from(bySeq.values()).sort((left, right) => left.seq_id - right.seq_id);
        const trimmedSessionEvents = {
          ...state.sessionEvents,
          [sessionId]: trimEventCache(merged),
        };
        const lru = trimGlobalEventCache(
          trimmedSessionEvents,
          this.eventAccessOrder,
          state.selectedSessionId,
          MAX_GLOBAL_CACHED_EVENTS,
          MAX_GLOBAL_CACHED_TEXT_BYTES,
        );
        if (lru.evictedSessionIds.length > 0) {
          this.eventAccessOrder = this.eventAccessOrder.filter(
            (id) => !lru.evictedSessionIds.includes(id),
          );
        }
        return {
          sessionEvents: lru.sessionEvents,
          eventsHasMore: {
            ...state.eventsHasMore,
            [sessionId]: response.has_more ?? (response.events?.length ?? 0) >= (options.limit ?? 200),
          },
        };
      });
    } catch (error) {
      if (!this.shouldRun) return;
      if (this.isUnauthorizedError(error)) {
        this.markUnauthorized();
        return;
      }
      const detail = describeError(error);
      this.pushToast({
        kind: 'error',
        title: 'Failed to load session events',
        titleRef: i18nRef('toast.eventsLoadFailed.title'),
        message: detail,
        messageRef: i18nRef('toast.errorDetail', { error: detail }),
      });
    } finally {
      if (this.shouldRun) {
        this.patch((state) => ({
          eventsLoading: { ...state.eventsLoading, [sessionId]: false },
        }));
      }
    }
  };

  loadOlderEvents = async (sessionId: string): Promise<void> => {
    // P2-8: independent loadingOlder guard prevents concurrent older-page drops.
    if (this.state.loadingOlder[sessionId]) return;
    this.patch((state) => ({
      loadingOlder: { ...state.loadingOlder, [sessionId]: true },
    }));
    try {
      const existing = this.state.sessionEvents[sessionId] ?? [];
      const first = existing[0];
      await this.loadSessionEvents(sessionId, {
        beforeSeq: first ? first.seq_id : undefined,
        force: true,
      });
    } finally {
      if (this.shouldRun) {
        this.patch((state) => ({
          loadingOlder: { ...state.loadingOlder, [sessionId]: false },
        }));
      }
    }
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

export function useAuthState(): AuthState {
  return useConsoleSelector((state) => state.authState);
}

/* ----------------------------------------------------------------------------
   Pure selectors for useConsoleSelector (delegating to storeLogic.ts)
   -------------------------------------------------------------------------- */

export function selectVisibleSessions(state: ConsoleState): SessionSummary[] {
  return selectVisibleSessionsFromLogic(state.sessions, state.filter, state.conflicts);
}

export function selectSelectedSession(state: ConsoleState): SessionSummary | null {
  return selectSelectedSessionFromLogic(state.sessions, state.selectedSessionId);
}

export function selectSelectedSessionEvents(state: ConsoleState): ConsoleEvent[] {
  return selectSelectedSessionEventsFromLogic(state.sessionEvents, state.selectedSessionId);
}

export function selectPendingApprovalCount(state: ConsoleState): number {
  return selectPendingApprovalCountFromLogic(state.pendingApprovals);
}

export function selectDrainState(state: ConsoleState): DrainState | null {
  return selectDrainStateFromLogic(state.metrics, state.config?.max_concurrency);
}

export function selectWorkerStatusCounts(state: ConsoleState): Record<WorkerStatus, number> {
  return selectWorkerStatusCountsFromLogic(state.sessions);
}

export function selectActiveSessionCount(state: ConsoleState): number {
  return selectActiveSessionCountFromLogic(state.sessions);
}

export function selectTerminalSessionCount(state: ConsoleState): number {
  return selectTerminalSessionCountFromLogic(state.sessions);
}

export function selectAuthState(state: ConsoleState): AuthState {
  return state.authState;
}

export function selectSessions(state: ConsoleState): SessionSummary[] {
  return state.sessions;
}

export function selectBatches(state: ConsoleState): BatchSummary[] {
  return state.batches;
}

export function selectConflicts(state: ConsoleState): ConflictGroup[] {
  return state.conflicts;
}

export function selectMetrics(state: ConsoleState): PoolMetrics | null {
  return state.metrics;
}

export function selectMetricsRing(state: ConsoleState): PoolMetrics[] {
  return state.metricsRing;
}

export function selectGatewayMeta(state: ConsoleState): GatewayMeta | null {
  return state.gatewayMeta;
}

export function selectConfig(state: ConsoleState): GatewayConfig | null {
  return state.config;
}

export function selectFilter(state: ConsoleState): SessionFilter {
  return state.filter;
}

export function selectConnection(state: ConsoleState): ConnectionStatus {
  return state.connection;
}

