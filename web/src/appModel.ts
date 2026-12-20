import type { TranslationKey, TranslationParams } from "./i18n";
import type {
  ConsoleEvent,
  ConnectionStatus,
  PoolMetrics,
  SessionFilter,
  SessionSummary,
  SystemNotice,
  SystemNoticeKind,
  WorkerStatus,
} from "./types";
import { WORKER_STATUSES } from "./types";
import type { ReadinessStatus, SessionEvent, TopologyNodeHealth } from "./components/types";

/**
 * Pure application-shell model for App.tsx.
 *
 * Everything here is side-effect free so Stage 3 Vitest can exercise the
 * keyboard router, the console-event adapter and the banner derivation
 * without mounting React or touching `window`/`document`.
 */

export type Translate = (key: TranslationKey, params?: TranslationParams) => string;

/* ----------------------------------------------------------------------------
   Console event adapter: ConsoleEvent (WS envelope) -> SessionEvent (stream)
   -------------------------------------------------------------------------- */

/**
 * ACP `result` may be `null`, `""`, `[]` or `{}`; all of those mean "no output",
 * so only real content reaches the stream view model.
 */
export function normalizeToolOutput(value: unknown): unknown | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value.trim().length > 0 ? value : undefined;
  if (Array.isArray(value)) return value.length > 0 ? value : undefined;
  if (typeof value === "object") {
    return Object.keys(value as Record<string, unknown>).length > 0 ? value : undefined;
  }
  return value;
}

export function toStreamEvent(event: ConsoleEvent): SessionEvent | null {
  const base = {
    id: `event-${event.type}-${event.seq_id}`,
    seq_id: event.seq_id,
    ts_ms: event.ts_ms,
    raw: event,
  };

  switch (event.type) {
    case "session_update": {
      const payload = event.payload;
      switch (payload.kind) {
        case "user_prompt":
          return {
            ...base,
            kind: "user_prompt",
            block_id: payload.block_id ?? undefined,
            text: payload.delta ?? "",
          };
        case "agent_thought_chunk":
          return {
            ...base,
            kind: "agent_thought_chunk",
            block_id: payload.block_id ?? undefined,
            text: payload.delta ?? "",
            char_count: (payload.delta ?? "").length,
          };
        case "agent_message_chunk":
          return {
            ...base,
            kind: "agent_message_chunk",
            block_id: payload.block_id ?? undefined,
            text: payload.delta ?? "",
          };
        case "tool_call":
          return {
            ...base,
            kind: "tool_call",
            tool_call_id: payload.tool_call_id,
            tool_name: payload.tool_name,
            tool_status: payload.tool_status,
            args: payload.args,
            result: normalizeToolOutput(payload.result),
          };
        case "tool_call_update":
          return {
            ...base,
            kind: "tool_call_update",
            tool_call_id: payload.tool_call_id,
            tool_name: payload.tool_name ?? undefined,
            tool_status: payload.tool_status ?? undefined,
            args: payload.args ?? undefined,
            result: normalizeToolOutput(payload.result),
          };
        case "usage_update":
          return {
            ...base,
            kind: "usage_update",
            usage: {
              context_tokens: payload.context_tokens,
              context_limit: payload.context_limit,
              output_tokens: payload.output_tokens,
            },
          };
        default:
          if (payload.kind === "system_divider") {
            const divider = payload as {
              delta?: unknown;
              code?: unknown;
              i18nRef?: SessionEvent["i18nRef"];
            };
            const dividerText = typeof divider.delta === "string" ? divider.delta : "";
            const code = typeof divider.code === "string" ? divider.code : undefined;
            return {
              ...base,
              kind: "system_divider",
              text: dividerText,
              code,
              i18nRef: divider.i18nRef,
              tone: code === "gap_exceeded" ? "warning" : "neutral",
            };
          }
          return null;
      }
    }
    case "permission_requested":
      return {
        ...base,
        kind: "permission_audit",
        request_id: event.payload.request_id,
        tool_name: event.payload.tool_name,
        text: event.payload.summary,
      };
    case "permission_resolved":
      return {
        ...base,
        kind: "permission_resolved",
        request_id: event.payload.request_id,
        tool_name: event.payload.tool_name,
        decision: event.payload.decision,
        resolved_by: event.payload.resolved_by,
        text: `${event.payload.tool_name} · ${event.payload.decision}`,
      };
    case "session_lifecycle":
      return {
        ...base,
        kind: "session_lifecycle",
        status: event.payload.status,
        reason: event.payload.exit_reason ?? undefined,
        error_code: event.payload.error_code ?? undefined,
        error_message: event.payload.error_message ?? event.payload.error ?? undefined,
        stderr_tail: event.payload.stderr_tail ?? undefined,
      };
    default:
      return null;
  }
}

/* ----------------------------------------------------------------------------
   Incremental adapter (P1-1): reuse converted events per unique seq_id
   -------------------------------------------------------------------------- */

export const STREAM_CACHE_LIMIT = 12_000;

export type StreamEventCache = Map<number, SessionEvent | null>;

export function createStreamEventCache(): StreamEventCache {
  return new Map<number, SessionEvent | null>();
}

export function toStreamEvents(
  events: readonly ConsoleEvent[],
  cache?: StreamEventCache,
): SessionEvent[] {
  const mapped: SessionEvent[] = [];
  for (const event of events) {
    // A gateway restart can reuse seq ids: only trust a cached conversion when
    // it was produced from this exact envelope object.
    const cached = cache?.get(event.seq_id);
    let converted: SessionEvent | null | undefined =
      cached === undefined || (cached !== null && cached.raw !== event) ? undefined : cached;
    if (converted === undefined) {
      converted = toStreamEvent(event);
      if (cache) {
        if (cache.size >= STREAM_CACHE_LIMIT) cache.clear();
        cache.set(event.seq_id, converted);
      }
    }
    if (converted) mapped.push(converted);
  }
  return mapped;
}

/* ----------------------------------------------------------------------------
   Small pure helpers shared with the shell
   -------------------------------------------------------------------------- */

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select";
}

export function readinessStatusOf(connection: ConnectionStatus): ReadinessStatus {
  if (connection === "connected") return "ready";
  if (connection === "reconnecting") return "degraded";
  if (connection === "offline_manual") return "offline";
  return "checking";
}

export function gatewayHealth(
  connection: ConnectionStatus,
  draining: boolean,
  t: Translate,
): TopologyNodeHealth {
  if (connection === "offline_manual") {
    return { status: "offline", detail: t("conn.manualOfflineDetail") };
  }
  if (connection === "reconnecting") {
    return { status: "degraded", detail: t("conn.reconnectingSocketDetail") };
  }
  if (connection === "hydrating" || connection === "resyncing") {
    return { status: "degraded", detail: t("conn.catchingUpDetail") };
  }
  if (draining) {
    return { status: "draining", detail: t("conn.drainingDetail") };
  }
  return { status: "healthy", detail: t("conn.connectedDetail") };
}

export function upstreamHealth(metrics: PoolMetrics | null, t: Translate): TopologyNodeHealth {
  if (!metrics) {
    return { status: "offline", detail: t("conn.noUpstreamSamples") };
  }
  if (metrics.upstream_healthy) {
    return { status: "healthy", latency_ms: metrics.upstream_p95_ms };
  }
  if (metrics.upstream_last_status === 429) {
    return {
      status: "degraded",
      latency_ms: metrics.upstream_p95_ms,
      detail: t("conn.upstreamRateLimited"),
    };
  }
  return {
    status: "degraded",
    latency_ms: metrics.upstream_p95_ms,
    detail: t("conn.lastUpstreamStatus", {
      status: metrics.upstream_last_status ?? "—",
    }),
  };
}

/** Locale-independent status copy key; never interpolate English status text. */
export function statusKey(status: WorkerStatus): TranslationKey {
  return `status.${status}`;
}

/** Narrow a raw `<select>` value to the frozen WorkerStatus vocabulary. */
export function isWorkerStatus(value: string): value is WorkerStatus {
  return (WORKER_STATUSES as readonly string[]).includes(value);
}

export function collectCancellingSessionIds(
  flags: Readonly<Record<string, boolean>>,
  sessions: readonly Pick<SessionSummary, "session_id" | "cancelling">[],
): string[] {
  const ids = new Set<string>();
  for (const [sessionId, flag] of Object.entries(flags)) {
    if (flag) ids.add(sessionId);
  }
  for (const session of sessions) {
    if (session.cancelling) ids.add(session.session_id);
  }
  return Array.from(ids).sort();
}

/* ----------------------------------------------------------------------------
   Keyboard shortcut router (pure; App only executes the returned intent)
   -------------------------------------------------------------------------- */

export type ShortcutIntent =
  | { type: "help-open" }
  | { type: "help-close" }
  | { type: "select-session"; sessionId: string }
  | { type: "batch-collapsed"; batchId: string; collapsed: boolean }
  | { type: "approvals-toggle" }
  | { type: "focus-mode"; enabled: boolean }
  | { type: "tail" }
  | { type: "search" }
  | { type: "cancel-dismiss" }
  | { type: "focus-blur" };

export interface ShortcutInput {
  /** `KeyboardEvent.key`; kept as plain `string` to avoid literal-narrowing bugs. */
  key: string;
  keyCode: number;
  isComposing: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  /** Focus currently sits in an input/textarea/select/contenteditable. */
  editableTarget: boolean;
  /** Focus currently sits inside the topology tree (it owns arrow keys). */
  activeInTree: boolean;
  /** `document.activeElement` itself is editable (Escape blurs it). */
  activeElementEditable: boolean;
  helpOpen: boolean;
  approvalOpen: boolean;
  batchCancelOpen: boolean;
  cancelConfirmOpen: boolean;
  /** The TokenAuthModal owns every key while it is open (P0-7). */
  dialogOpen: boolean;
  focusMode: boolean;
  /** A pending inline stream cancel-confirm button owns Escape. */
  streamConfirmPresent: boolean;
  selectedSessionId: string | null;
  selectedBatchId: string | null;
  visibleSessions: readonly SessionSummary[];
  collapsedBatches: Readonly<Record<string, boolean>>;
}

/**
 * Chinese IME guard: composing keys, legacy `keyCode === 229` and the
 * Safari/Chrome "Process" sentinel must never be treated as a shortcut.
 */
export function isImeComposingEvent(input: {
  isComposing: boolean;
  keyCode: number;
  key: string;
}): boolean {
  return input.isComposing || input.keyCode === 229 || input.key === "Process";
}

function routeEscape(input: ShortcutInput): ShortcutIntent | null {
  if (input.helpOpen) return { type: "help-close" };
  // The native <dialog> handles its own Escape via onCancel.
  if (input.batchCancelOpen) return null;
  // ApprovalDrawer owns Escape while it is open.
  if (input.approvalOpen) return null;
  if (input.streamConfirmPresent) return null;
  if (input.cancelConfirmOpen) return { type: "cancel-dismiss" };
  if (input.focusMode) return { type: "focus-mode", enabled: false };
  if (input.activeElementEditable) return { type: "focus-blur" };
  return null;
}

function routeSessionStep(input: ShortcutInput, step: 1 | -1): ShortcutIntent | null {
  // Walk only the leaves the tree currently renders: children of a collapsed
  // batch are hidden and must not steal selection.
  const navigable = input.visibleSessions.filter(
    (session) => !(session.batch_id && input.collapsedBatches[session.batch_id] === true),
  );
  if (navigable.length === 0) return null;
  const currentIndex = navigable.findIndex(
    (session) => session.session_id === input.selectedSessionId,
  );
  const nextIndex =
    currentIndex === -1
      ? step === 1
        ? 0
        : navigable.length - 1
      : (currentIndex + step + navigable.length) % navigable.length;
  const next = navigable[nextIndex];
  if (!next) return null;
  return { type: "select-session", sessionId: next.session_id };
}

export function routeShortcut(input: ShortcutInput): ShortcutIntent | null {
  if (isImeComposingEvent(input)) return null;

  // An open auth <dialog> owns all keys; Escape is handled by its onCancel.
  if (input.dialogOpen) return null;

  if (input.key === "Escape") return routeEscape(input);

  if (input.editableTarget) return null;
  if (input.ctrlKey || input.metaKey || input.altKey) return null;

  // Half-width "?" and Chinese full-width "？" both toggle the shortcut sheet.
  if (input.key === "?" || input.key === "\uFF1F") {
    if (input.helpOpen) return { type: "help-close" };
    if (input.batchCancelOpen || input.approvalOpen) return null;
    return { type: "help-open" };
  }

  if (input.helpOpen || input.batchCancelOpen) return null;
  if (input.shiftKey) return null;

  const key = input.key.length === 1 ? input.key.toLowerCase() : input.key;
  if (input.approvalOpen && key !== "a") return null;

  switch (key) {
    case "j":
      return routeSessionStep(input, 1);
    case "k":
      return routeSessionStep(input, -1);
    case "ArrowLeft":
    case "ArrowRight":
      if (input.activeInTree) return null;
      if (!input.selectedBatchId) return null;
      return {
        type: "batch-collapsed",
        batchId: input.selectedBatchId,
        collapsed: key === "ArrowLeft",
      };
    case "a":
      return { type: "approvals-toggle" };
    case "f":
      return { type: "focus-mode", enabled: !input.focusMode };
    case "t":
      return { type: "tail" };
    case "/":
      return { type: "search" };
    default:
      return null;
  }
}

/* ----------------------------------------------------------------------------
   Banner state derivation (pure)
   -------------------------------------------------------------------------- */

export interface BannerState {
  syncNotice: SystemNotice | null;
  errorNotice: SystemNotice | null;
  gapExceeded: boolean;
  showSync: boolean;
  syncKind: "sync" | "warning";
  showError: boolean;
  showOffline: boolean;
}

export function latestNotice(
  notices: readonly SystemNotice[],
  kind: SystemNoticeKind,
): SystemNotice | null {
  for (let index = notices.length - 1; index >= 0; index -= 1) {
    const notice = notices[index];
    if (notice && notice.kind === kind) return notice;
  }
  return null;
}

export function deriveBannerState(input: {
  connection: ConnectionStatus;
  resyncing: boolean;
  notices: readonly SystemNotice[];
}): BannerState {
  const syncNotice = latestNotice(input.notices, "sync");
  const errorNotice = latestNotice(input.notices, "error");
  const gapExceeded = syncNotice !== null;
  const isResyncing = input.resyncing || input.connection === "resyncing";
  const connectionDegraded =
    input.connection !== "connected" && input.connection !== "hydrating";
  return {
    syncNotice,
    errorNotice,
    gapExceeded,
    showSync: isResyncing || gapExceeded,
    syncKind: gapExceeded ? "warning" : "sync",
    showError: errorNotice !== null,
    showOffline: connectionDegraded && !isResyncing && !gapExceeded && errorNotice === null,
  };
}

/* ----------------------------------------------------------------------------
   Filter toolbar + selection helpers (single toolbar, P0-1/P2-4)
   -------------------------------------------------------------------------- */

export function statusSelectValue(filter: SessionFilter): WorkerStatus | "all" {
  return filter.statuses.length === 1 ? (filter.statuses[0] ?? "all") : "all";
}

export function isFilterActive(filter: SessionFilter): boolean {
  return (
    filter.search.trim().length > 0 ||
    filter.statuses.length > 0 ||
    filter.conflictOnly ||
    filter.mode !== "all" ||
    filter.batchId !== null ||
    filter.cwdPrefix.trim().length > 0
  );
}

/** Drop selected ids that no longer exist; returns the same array when stable. */
export function pruneSelection(
  ids: string[],
  sessions: readonly Pick<SessionSummary, "session_id">[],
): string[] {
  if (ids.length === 0) return ids;
  const alive = new Set(sessions.map((session) => session.session_id));
  const next = ids.filter((id) => alive.has(id));
  return next.length === ids.length ? ids : next;
}

/** Batch id shared by every selected session, or null when mixed/absent. */
export function selectionBatchId(
  sessions: readonly Pick<SessionSummary, "session_id" | "batch_id">[],
): string | null {
  if (sessions.length < 2) return null;
  const first = sessions[0];
  const batchId = first?.batch_id;
  if (!batchId) return null;
  return sessions.every((session) => session.batch_id === batchId) ? batchId : null;
}