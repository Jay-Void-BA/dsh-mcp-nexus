/* ============================================================================
   DSH MCP Nexus — pure store logic (unit-testable, zero React / DOM deps)
   Extracted from store.ts for Stage 3 Vitest coverage (P0-2..P0-6, P1-1).
   ========================================================================== */

import { translate } from './i18n';
import type { I18nRef, TranslationKey, TranslationParams } from './i18n';
import type {
  ConflictGroup,
  ConsoleEvent,
  DrainState,
  EventEnvelope,
  PermissionRequest,
  PoolMetrics,
  SessionFilter,
  SessionLifecyclePayload,
  SessionSummary,
  SessionUpdatePayload,
  StopReason,
  Toast,
  ToastInput,
  WorkerStatus,
} from './types';
import { CONSOLE_EVENT_TYPES, WORKER_STATUSES } from './types';

/* ----------------------------------------------------------------------------
   Cache limits
   -------------------------------------------------------------------------- */

export const MAX_CACHED_EVENTS_PER_SESSION = 5000;
export const MAX_CACHED_TEXT_BYTES = 4 * 1024 * 1024;
/** Global LRU bounds across all cached sessions (P0-4). */
export const MAX_GLOBAL_CACHED_EVENTS = 15000;
export const MAX_GLOBAL_CACHED_TEXT_BYTES = 12 * 1024 * 1024;
export const MAX_METRICS_HISTORY = 300;

/* ----------------------------------------------------------------------------
   Small pure helpers
   -------------------------------------------------------------------------- */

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

export function i18nRef(
  key: TranslationKey,
  params?: TranslationParams,
): I18nRef {
  return params ? { key, params } : { key };
}

export function englishText(
  key: TranslationKey,
  params?: TranslationParams,
): string {
  return translate('en', key, params);
}

export function isTerminalStatus(status: WorkerStatus): boolean {
  return status === 'completed' || status === 'error' || status === 'cancelled';
}

export function isActiveStatus(status: WorkerStatus): boolean {
  return (
    status === 'thinking' ||
    status === 'tool-running' ||
    status === 'awaiting-approval'
  );
}

export function createToast(input: ToastInput, nowMs = Date.now()): Toast {
  const tone: Toast['tone'] =
    input.kind === 'success'
      ? 'success'
      : input.kind === 'warning'
        ? 'warning'
        : input.kind === 'error'
          ? 'danger'
          : 'neutral';
  const title = input.titleRef
    ? englishText(input.titleRef.key, input.titleRef.params)
    : input.title;
  const message = input.messageRef
    ? englishText(input.messageRef.key, input.messageRef.params)
    : input.message;
  return {
    id: input.id ?? 'toast-' + nowMs.toString(36),
    tone,
    text: message ? title + ' · ' + message : title,
    kind: input.kind,
    title,
    message,
    titleRef: input.titleRef,
    messageRef: input.messageRef,
    createdAt: input.createdAt ?? nowMs,
    timeoutMs: input.timeoutMs ?? 5000,
  };
}

/* ----------------------------------------------------------------------------
   Session summary merging (thought vs message separation — P0-2)
   -------------------------------------------------------------------------- */

function tailSlice(value: string, max = 200): string {
  return value.length > max ? value.slice(-max) : value;
}

function normalizeStopReason(value: unknown): StopReason | null {
  if (
    value === 'end_turn' ||
    value === 'max_tokens' ||
    value === 'max_turn_requests' ||
    value === 'refusal' ||
    value === 'cancelled'
  ) {
    return value;
  }
  return null;
}

export function mergeLifecycleSession(
  payload: SessionLifecyclePayload,
  tsMs: number,
  existing: SessionSummary | undefined,
): SessionSummary {
  const isError = payload.status === 'error';
  const clearsDiagnostics =
    payload.status === 'queued' ||
    payload.status === 'thinking' ||
    payload.status === 'tool-running' ||
    payload.status === 'completed' ||
    payload.status === 'cancelled';
  const stopReason =
    normalizeStopReason(payload.stop_reason) ?? existing?.stop_reason ?? null;
  const isResetToQueued = payload.status === 'queued';
  const isActive = isActiveStatus(payload.status);
  const truncatedIncomplete =
    payload.truncated_incomplete !== undefined
      ? payload.truncated_incomplete
      : isResetToQueued || isActive
        ? false
        : existing?.truncated_incomplete ?? false;
  const autoContinueActive =
    payload.auto_continue_active !== undefined
      ? payload.auto_continue_active
      : isTerminalStatus(payload.status) || isResetToQueued
        ? false
        : existing?.auto_continue_active ?? false;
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
    started_at_ms:
      payload.started_at_ms ??
      existing?.started_at_ms ??
      Math.max(0, tsMs - payload.duration_ms),
    updated_at_ms: tsMs,
    ended_at_ms: isTerminalStatus(payload.status)
      ? payload.ended_at_ms ?? existing?.ended_at_ms ?? tsMs
      : null,
    duration_ms: payload.duration_ms,
    prompt_preview:
      payload.prompt_preview !== undefined
        ? payload.prompt_preview
        : existing?.prompt_preview ?? '',
    last_summary:
      payload.last_summary !== undefined
        ? payload.last_summary
        : existing?.last_summary ?? '',
    last_thought_preview:
      payload.last_thought_preview !== undefined
        ? payload.last_thought_preview
        : existing?.last_thought_preview ?? null,
    stop_reason: stopReason,
    truncated_incomplete: truncatedIncomplete,
    continuation_rounds: isResetToQueued
      ? 0
      : payload.continuation_rounds ??
        payload.auto_continue_rounds ??
        existing?.continuation_rounds ??
        existing?.auto_continue_rounds ??
        0,
    auto_continue_active: autoContinueActive,
    thought_chars: payload.thought_chars ?? existing?.thought_chars ?? 0,
    message_chars: payload.message_chars ?? existing?.message_chars ?? 0,
    active_tool: payload.active_tool,
    active_turn_id: payload.active_turn_id,
    tool_call_count: isResetToQueued
      ? 0
      : payload.tool_call_count ?? existing?.tool_call_count ?? 0,
    context_tokens: isResetToQueued
      ? 0
      : payload.context_tokens && payload.context_tokens > 0
        ? payload.context_tokens
        : existing?.context_tokens ?? 0,
    context_limit: isResetToQueued
      ? 0
      : payload.context_limit && payload.context_limit > 0
        ? payload.context_limit
        : existing?.context_limit ?? 0,
    output_tokens: isResetToQueued
      ? 0
      : payload.output_tokens && payload.output_tokens > 0
        ? payload.output_tokens
        : existing?.output_tokens ?? 0,
    exit_reason: payload.exit_reason,
    error_code: clearsDiagnostics
      ? null
      : payload.error_code ??
        (isError
          ? existing?.error_code ?? payload.exit_reason ?? null
          : existing?.error_code ?? null),
    error_message: clearsDiagnostics
      ? null
      : payload.error_message ??
        payload.error ??
        existing?.error_message ??
        null,
    stderr_tail: clearsDiagnostics
      ? null
      : payload.stderr_tail ?? existing?.stderr_tail ?? null,
    cancelling: payload.cancelling,
    pending_approval_count: payload.pending_approval_count,
    pid: payload.pid,
  };
}

/**
 * Apply a session_update payload to a SessionSummary.
 * agent_thought_chunk writes ONLY last_thought_preview; agent_message_chunk
 * writes ONLY last_summary (never mixed — P0-2).
 */
export function applyUpdateToSession(
  current: SessionSummary,
  payload: SessionUpdatePayload,
  tsMs: number,
): SessionSummary {
  const updated: SessionSummary = { ...current, updated_at_ms: tsMs };

  switch (payload.kind) {
    case 'user_prompt':
      updated.prompt_preview = (payload.delta || '').slice(0, 240);
      break;
    case 'agent_message_chunk': {
      const delta = payload.delta ?? '';
      updated.last_summary = tailSlice((updated.last_summary ?? '') + delta);
      updated.message_chars = (updated.message_chars ?? 0) + delta.length;
      if (updated.status === 'tool-running' || updated.status === 'queued') {
        updated.status = 'thinking';
        updated.active_tool = null;
      }
      break;
    }
    case 'agent_thought_chunk': {
      const delta = payload.delta ?? '';
      updated.last_thought_preview = tailSlice(
        (updated.last_thought_preview ?? '') + delta,
      );
      updated.thought_chars = (updated.thought_chars ?? 0) + delta.length;
      if (updated.status === 'tool-running' || updated.status === 'queued') {
        updated.status = 'thinking';
        updated.active_tool = null;
      }
      break;
    }
    case 'tool_call':
      updated.active_tool = payload.tool_name ?? null;
      updated.tool_call_count = updated.tool_call_count + 1;
      break;
    case 'tool_call_update': {
      const toolStatus = (payload.tool_status ?? '').trim().toLowerCase();
      if (
        toolStatus === 'completed' ||
        toolStatus === 'complete' ||
        toolStatus === 'done' ||
        toolStatus === 'failed' ||
        toolStatus === 'error' ||
        toolStatus === 'cancelled' ||
        toolStatus === 'canceled' ||
        toolStatus === 'success'
      ) {
        updated.active_tool = null;
      }
      break;
    }
    case 'usage_update': {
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
export function preservePositiveUsage(
  incoming: SessionSummary,
  existing: SessionSummary | undefined,
): SessionSummary {
  if (!existing) return incoming;
  return {
    ...incoming,
    context_tokens:
      incoming.context_tokens > 0
        ? incoming.context_tokens
        : existing.context_tokens,
    context_limit:
      incoming.context_limit > 0
        ? incoming.context_limit
        : existing.context_limit,
    output_tokens:
      incoming.output_tokens > 0
        ? incoming.output_tokens
        : existing.output_tokens,
    last_thought_preview:
      incoming.last_thought_preview ?? existing.last_thought_preview ?? null,
    error_code:
      incoming.error_code ??
      (incoming.status === 'error' ? existing.error_code ?? null : null),
    error_message:
      incoming.error_message ??
      (incoming.status === 'error' ? existing.error_message ?? null : null),
    stderr_tail:
      incoming.stderr_tail ??
      (incoming.status === 'error' ? existing.stderr_tail ?? null : null),
  };
}

/* ----------------------------------------------------------------------------
   WebSocket envelope parsing and chunk merging (P1-1)
   -------------------------------------------------------------------------- */

export function parseEnvelope(raw: string): ConsoleEvent | null {
  try {
    const value = JSON.parse(raw) as Partial<EventEnvelope> | null;
    if (
      !value ||
      typeof value.seq_id !== 'number' ||
      typeof value.type !== 'string'
    ) {
      return null;
    }
    if (!(CONSOLE_EVENT_TYPES as readonly string[]).includes(value.type)) {
      return null;
    }
    if (!('payload' in value)) return null;
    return value as ConsoleEvent;
  } catch {
    return null;
  }
}

export function mergeIncoming(events: ConsoleEvent[]): ConsoleEvent[] {
  const merged: ConsoleEvent[] = [];
  const chunkIndex = new Map<string, number>();

  for (const event of events) {
    if (event.type !== 'session_update' || !event.session_id) {
      merged.push(event);
      continue;
    }
    const payload = event.payload;
    if (
      payload.kind !== 'agent_message_chunk' &&
      payload.kind !== 'agent_thought_chunk'
    ) {
      merged.push(event);
      continue;
    }
    const key =
      event.session_id +
      '\u0000' +
      (payload.block_id ?? '') +
      '\u0000' +
      payload.kind;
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

/* ----------------------------------------------------------------------------
   Event cache trimming + global LRU (P0-4 / P1-1)
   -------------------------------------------------------------------------- */

export function estimateEventBytes(event: ConsoleEvent): number {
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
export function trimEventCache(
  events: ConsoleEvent[],
  maxEvents = MAX_CACHED_EVENTS_PER_SESSION,
  maxBytes = MAX_CACHED_TEXT_BYTES,
): ConsoleEvent[] {
  if (events.length <= 1) return events;
  const kept: ConsoleEvent[] = [];
  let bytes = 0;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (kept.length >= maxEvents) break;
    const event = events[index];
    if (!event) continue;
    const size = estimateEventBytes(event);
    if (kept.length > 0 && bytes + size > maxBytes) break;
    bytes += size;
    kept.push(event);
  }
  return kept.reverse();
}

export interface GlobalCacheTrimResult {
  sessionEvents: Record<string, ConsoleEvent[]>;
  evictedSessionIds: string[];
}

/**
 * Bound the global event cache across sessions using LRU access order.
 * The selected session is protected from eviction.
 */
export function trimGlobalEventCache(
  sessionEvents: Record<string, ConsoleEvent[]>,
  accessOrder: readonly string[],
  selectedSessionId: string | null,
  maxTotalEvents = MAX_GLOBAL_CACHED_EVENTS,
  maxTotalBytes = MAX_GLOBAL_CACHED_TEXT_BYTES,
): GlobalCacheTrimResult {
  const ids = Object.keys(sessionEvents);
  if (ids.length === 0) return { sessionEvents, evictedSessionIds: [] };

  let totalEvents = 0;
  let totalBytes = 0;
  for (const id of ids) {
    const list = sessionEvents[id] ?? [];
    totalEvents += list.length;
    for (const event of list) totalBytes += estimateEventBytes(event);
  }
  if (totalEvents <= maxTotalEvents && totalBytes <= maxTotalBytes) {
    return { sessionEvents, evictedSessionIds: [] };
  }

  const rank = new Map<string, number>();
  accessOrder.forEach((id, index) => rank.set(id, index));
  const candidates = ids
    .filter((id) => id !== selectedSessionId)
    .sort((a, b) => (rank.get(a) ?? -1) - (rank.get(b) ?? -1));

  const next: Record<string, ConsoleEvent[]> = { ...sessionEvents };
  const evictedSessionIds: string[] = [];
  for (const id of candidates) {
    if (totalEvents <= maxTotalEvents && totalBytes <= maxTotalBytes) break;
    const list = sessionEvents[id] ?? [];
    totalEvents -= list.length;
    for (const event of list) totalBytes -= estimateEventBytes(event);
    delete next[id];
    evictedSessionIds.push(id);
  }
  return { sessionEvents: next, evictedSessionIds };
}

/** Drop cached events/metadata for sessions no longer present in a snapshot. */
export function pruneRemovedSessionCaches(
  sessionEvents: Record<string, ConsoleEvent[]>,
  eventsHasMore: Record<string, boolean>,
  eventsLoading: Record<string, boolean>,
  activeSessionIds: ReadonlySet<string>,
  selectedSessionId: string | null,
): {
  sessionEvents: Record<string, ConsoleEvent[]>;
  eventsHasMore: Record<string, boolean>;
  eventsLoading: Record<string, boolean>;
  removedSessionIds: string[];
} {
  const removedSessionIds = Object.keys(sessionEvents).filter(
    (id) => id !== selectedSessionId && !activeSessionIds.has(id),
  );
  if (removedSessionIds.length === 0) {
    return { sessionEvents, eventsHasMore, eventsLoading, removedSessionIds };
  }
  const nextEvents = { ...sessionEvents };
  const nextHasMore = { ...eventsHasMore };
  const nextLoading = { ...eventsLoading };
  for (const id of removedSessionIds) {
    delete nextEvents[id];
    delete nextHasMore[id];
    delete nextLoading[id];
  }
  return {
    sessionEvents: nextEvents,
    eventsHasMore: nextHasMore,
    eventsLoading: nextLoading,
    removedSessionIds,
  };
}

/* ----------------------------------------------------------------------------
   Restart detection (P0-6)
   -------------------------------------------------------------------------- */

export interface RestartCheckInput {
  previousBootId: string | null;
  incomingBootId: string | undefined;
  previousLastSeq: number;
  fromSeq?: number;
  toSeq?: number;
}

export function detectRestart(input: RestartCheckInput): {
  restartDetected: boolean;
  nextBootId: string | null;
  nextLastSeq: number | null;
} {
  const incomingBoot = input.incomingBootId?.trim() || null;
  let restartDetected = false;
  let nextBootId = input.previousBootId;
  let nextLastSeq: number | null = null;

  if (incomingBoot && input.previousBootId && incomingBoot !== input.previousBootId) {
    restartDetected = true;
    nextBootId = incomingBoot;
  } else if (incomingBoot && !input.previousBootId) {
    nextBootId = incomingBoot;
  }

  if (
    typeof input.toSeq === 'number' &&
    input.toSeq < input.previousLastSeq
  ) {
    restartDetected = true;
    nextLastSeq = input.toSeq;
  }

  if (
    typeof input.fromSeq === 'number' &&
    input.previousLastSeq > 0 &&
    input.fromSeq > input.previousLastSeq + 1
  ) {
    restartDetected = true;
  }

  return { restartDetected, nextBootId, nextLastSeq };
}

/* ----------------------------------------------------------------------------
   Pure selectors (P0-5)
   -------------------------------------------------------------------------- */

const EMPTY_EVENTS: ConsoleEvent[] = [];

export function selectVisibleSessions(
  sessions: readonly SessionSummary[],
  filter: SessionFilter,
  conflicts: readonly ConflictGroup[],
): SessionSummary[] {
  const search = filter.search.trim().toLowerCase();
  const conflictIds = filter.conflictOnly
    ? new Set(conflicts.flatMap((conflict) => conflict.session_ids))
    : null;

  return sessions.filter((session) => {
    if (filter.statuses.length > 0 && !filter.statuses.includes(session.status)) {
      return false;
    }
    if (filter.mode !== 'all' && session.mode !== filter.mode) return false;
    if (filter.batchId && session.batch_id !== filter.batchId) return false;
    if (filter.cwdPrefix && !session.cwd.startsWith(filter.cwdPrefix)) {
      return false;
    }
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
      session.last_thought_preview ?? '',
      session.model,
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(search);
  });
}

export function selectSelectedSession(
  sessions: readonly SessionSummary[],
  selectedSessionId: string | null,
): SessionSummary | null {
  if (!selectedSessionId) return null;
  return sessions.find((session) => session.session_id === selectedSessionId) ?? null;
}

export function selectSelectedSessionEvents(
  sessionEvents: Record<string, ConsoleEvent[]>,
  selectedSessionId: string | null,
): ConsoleEvent[] {
  if (!selectedSessionId) return EMPTY_EVENTS;
  return sessionEvents[selectedSessionId] ?? EMPTY_EVENTS;
}

export function selectPendingApprovalCount(
  pendingApprovals: readonly PermissionRequest[],
): number {
  return pendingApprovals.length;
}

export function selectDrainState(
  metrics: PoolMetrics | null,
  configMaxConcurrency: number | undefined,
): DrainState | null {
  if (!metrics) return null;
  const targetMax = configMaxConcurrency ?? metrics.max_concurrency;
  const running = metrics.running;
  return {
    running,
    maxConcurrency: metrics.max_concurrency,
    targetMax,
    draining: metrics.draining || running > targetMax,
    drainingExcess: Math.max(
      metrics.draining_excess,
      running - targetMax,
      0,
    ),
  };
}

export function selectWorkerStatusCounts(
  sessions: readonly SessionSummary[],
): Record<WorkerStatus, number> {
  const counts = Object.fromEntries(
    WORKER_STATUSES.map((status) => [status, 0]),
  ) as Record<WorkerStatus, number>;
  for (const session of sessions) {
    counts[session.status] = (counts[session.status] ?? 0) + 1;
  }
  return counts;
}

export function selectActiveSessionCount(
  sessions: readonly SessionSummary[],
): number {
  return sessions.filter((session) => isActiveStatus(session.status)).length;
}

export function selectTerminalSessionCount(
  sessions: readonly SessionSummary[],
): number {
  return sessions.filter((session) => isTerminalStatus(session.status)).length;
}
