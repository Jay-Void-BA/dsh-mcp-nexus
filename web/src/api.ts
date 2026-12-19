/* ============================================================================
   DSH MCP Nexus — typed REST client
   Paths and bodies follow docs/UI_UX_SPEC.md §5.2 verbatim. Relative URLs keep
   the client compatible with Vite base: './' and the development proxy.
   ========================================================================== */

import type {
  ApprovalPolicy,
  BatchCancelRequest,
  BatchCancelResponse,
  CancelSessionResponse,
  ConcurrencyPatchRequest,
  ConcurrencyPatchResponse,
  ApiErrorBody,
  HealthResponse,
  HistoryQuery,
  HistoryResponse,
  ResolvePermissionRequest,
  ResolvePermissionResponse,
  SessionEventsQuery,
  SessionEventsResponse,
  SessionSummary,
  SnapshotResponse,
  SystemSnapshot,
  WsEnvelope,
} from './types';

/** Mount point shared by all REST handlers. */
export const API_ROOT = 'api';

/** WebSocket endpoint defined by UI_UX_SPEC §5.1. */
export const WS_PATH = 'api/ws';

export class ApiError extends Error {
  readonly status: number;
  readonly statusText: string;
  readonly body: ApiErrorBody | null;
  readonly code: string | null;

  constructor(
    message: string,
    status: number,
    statusText: string,
    body: ApiErrorBody | null = null,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.statusText = statusText;
    this.body = body;
    this.code = extractErrorCode(body);
    Object.setPrototypeOf(this, ApiError.prototype);
  }
}

type QueryValue = string | number | boolean | null | undefined | readonly (string | number)[];

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH';
  query?: object;
  body?: unknown;
  signal?: AbortSignal;
}

function resolveBaseUrl(): URL {
  if (typeof document !== 'undefined' && document.baseURI) {
    return new URL(API_ROOT + '/', document.baseURI);
  }
  return new URL('http://127.0.0.1:3081/' + API_ROOT + '/');
}

function buildApiUrl(path: string, query?: object): string {
  const url = new URL(path.replace(/^\/+/, ''), resolveBaseUrl());
  if (query) {
    for (const [key, value] of Object.entries(query) as Array<[string, QueryValue]>) {
      if (value === undefined || value === null) continue;
      url.searchParams.set(key, Array.isArray(value) ? value.join(',') : String(value));
    }
  }
  return url.toString();
}

function extractErrorCode(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const record = body as Record<string, unknown>;
  if (typeof record.code === 'string') return record.code;
  const nested = record.error;
  if (nested && typeof nested === 'object') {
    const code = (nested as Record<string, unknown>).code;
    if (typeof code === 'string') return code;
  }
  return null;
}

function extractErrorMessage(body: unknown): string | null {
  if (typeof body === 'string' && body.trim()) return body.trim();
  if (!body || typeof body !== 'object') return null;
  const record = body as Record<string, unknown>;
  if (typeof record.message === 'string' && record.message.trim()) return record.message;
  if (typeof record.error === 'string' && record.error.trim()) return record.error;
  const nested = record.error;
  if (nested && typeof nested === 'object') {
    const message = (nested as Record<string, unknown>).message;
    if (typeof message === 'string' && message.trim()) return message;
  }
  return null;
}

async function parseBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  const init: RequestInit = {
    method: options.method ?? 'GET',
    headers,
    signal: options.signal,
    credentials: 'same-origin',
  };

  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }

  let response: Response;
  try {
    response = await fetch(buildApiUrl(path, options.query), init);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError(
      error instanceof Error ? error.message : 'Network request failed',
      0,
      'Network Error',
      null,
    );
  }

  if (!response.ok) {
    const body = (await parseBody(response)) as ApiErrorBody | null;
    const message =
      extractErrorMessage(body) ??
      'HTTP ' + response.status + ' ' + (response.statusText || 'Request failed');
    throw new ApiError(message, response.status, response.statusText, body);
  }

  if (response.status === 204) return undefined as unknown as T;

  const body = await parseBody(response);
  if (body === null || body === '') return undefined as unknown as T;
  if (typeof body === 'string') {
    throw new ApiError('Expected JSON response but received text', response.status, response.statusText, null);
  }
  return body as T;
}

/* ----------------------------------------------------------------------------
   The eight console endpoint functions
   -------------------------------------------------------------------------- */

/** GET /api/snapshot — initial hydration and gap_exceeded full resync. */
export function getSnapshot(signal?: AbortSignal): Promise<SnapshotResponse> {
  return request<SnapshotResponse>('snapshot', { signal });
}

/** GET /api/sessions — SQLite WAL history search. */
export function getHistory(query: HistoryQuery = {}, signal?: AbortSignal): Promise<HistoryResponse> {
  return request<HistoryResponse>('sessions', { query, signal });
}

/** GET /api/sessions/:id/events — replay / transparent backfill, ascending seq_id. */
export function getSessionEvents(
  sessionId: string,
  query: SessionEventsQuery = {},
  signal?: AbortSignal,
): Promise<SessionEventsResponse> {
  return request<SessionEventsResponse>(
    'sessions/' + encodeURIComponent(sessionId) + '/events',
    { query, signal },
  );
}

/** POST /api/sessions/:id/cancel — idempotent single-session cancel. */
export function cancelSession(
  sessionId: string,
  reason?: string,
  signal?: AbortSignal,
): Promise<CancelSessionResponse> {
  return request<CancelSessionResponse>(
    'sessions/' + encodeURIComponent(sessionId) + '/cancel',
    { method: 'POST', body: reason === undefined ? {} : { reason }, signal },
  );
}

/** POST /api/sessions/batch-cancel — selected sessions or a whole batch_id. */
export function cancelBatch(
  body: BatchCancelRequest,
  signal?: AbortSignal,
): Promise<BatchCancelResponse> {
  return request<BatchCancelResponse>('sessions/batch-cancel', {
    method: 'POST',
    body,
    signal,
  });
}

/** POST /api/approvals/:request_id/resolve — idempotent via client_action_id. */
export function resolvePermission(
  requestId: string,
  body: ResolvePermissionRequest,
  signal?: AbortSignal,
): Promise<ResolvePermissionResponse> {
  return request<ResolvePermissionResponse>(
    'approvals/' + encodeURIComponent(requestId) + '/resolve',
    { method: 'POST', body, signal },
  );
}

/**
 * PATCH /api/config/concurrency or PATCH /api/config/approval-policy.
 * A body containing max_concurrency targets the concurrency dial; an
 * ApprovalPolicy body targets the global approval policy editor.
 */
export function patchConfig(
  patch: ConcurrencyPatchRequest,
  signal?: AbortSignal,
): Promise<ConcurrencyPatchResponse>;
export function patchConfig(policy: ApprovalPolicy, signal?: AbortSignal): Promise<ApprovalPolicy>;
export async function patchConfig(
  patch: ConcurrencyPatchRequest | ApprovalPolicy,
  signal?: AbortSignal,
): Promise<ConcurrencyPatchResponse | ApprovalPolicy> {
  if ('max_concurrency' in patch) {
    return request<ConcurrencyPatchResponse>('config/concurrency', {
      method: 'PATCH',
      body: patch,
      signal,
    });
  }
  return request<ApprovalPolicy>('config/approval-policy', {
    method: 'PATCH',
    body: patch,
    signal,
  });
}

/** GET /api/health — gateway health for the self-check empty state. */
export function getHealth(signal?: AbortSignal): Promise<HealthResponse> {
  return request<HealthResponse>('health', { signal });
}
/* ----------------------------------------------------------------------------
   DSH-C locked API surface (exact names used by the App assembly layer)
   -------------------------------------------------------------------------- */

/** GET /api/snapshot — initial hydration and gap_exceeded full resync. */
export function fetchSnapshot(): Promise<SystemSnapshot> {
  return request<SystemSnapshot>('snapshot');
}

/** GET /api/sessions — SQLite WAL history search. */
export async function fetchSessions(
  params: Record<string, string | number | undefined>,
): Promise<{ items: SessionSummary[]; next_cursor: string | null; total_returned: number }> {
  const raw = await request<{
    items?: SessionSummary[];
    sessions?: SessionSummary[];
    next_cursor?: string | null;
    total_returned?: number;
  }>('sessions', { query: params });
  const items = raw.items ?? raw.sessions ?? [];
  return {
    items,
    next_cursor: raw.next_cursor ?? null,
    total_returned: raw.total_returned ?? items.length,
  };
}

/** GET /api/sessions/:id/events — ascending replay / transparent backfill. */
export async function fetchSessionEvents(
  sessionId: string,
  params: { after_seq?: number; before_seq?: number; limit?: number } = {},
): Promise<{ session_id: string; events: WsEnvelope[]; has_more: boolean }> {
  const raw = await request<{
    session_id?: string;
    events?: WsEnvelope[];
    has_more?: boolean;
  }>('sessions/' + encodeURIComponent(sessionId) + '/events', { query: params });
  return {
    session_id: raw.session_id ?? sessionId,
    events: raw.events ?? [],
    has_more: raw.has_more ?? false,
  };
}

/** POST /api/sessions/batch-cancel — selected sessions or a whole batch_id. */
export function batchCancelSessions(payload: {
  session_ids?: string[];
  batch_id?: string;
}): Promise<{ items: Array<{ session_id: string; status: string; error?: string }> }> {
  return request<{ items: Array<{ session_id: string; status: string; error?: string }> }>(
    'sessions/batch-cancel',
    { method: 'POST', body: payload },
  );
}

/**
 * POST /api/approvals/:request_id/resolve — idempotent via client_action_id.
 * A 409 expired_cancelled race is a neutral state update, never a red error.
 */
export async function resolveApproval(
  requestId: string,
  decision: 'allow_once' | 'reject_once',
  clientActionId: string,
): Promise<{ ok: boolean; expiredCancelled?: boolean; decision?: string; message?: string }> {
  try {
    const raw = await request<{
      ok?: boolean;
      decision?: string;
      message?: string;
    }>('approvals/' + encodeURIComponent(requestId) + '/resolve', {
      method: 'POST',
      body: { decision, client_action_id: clientActionId },
    });
    return { ok: raw.ok ?? true, decision: raw.decision, message: raw.message };
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) {
      const bodyText = JSON.stringify(error.body ?? '');
      if (error.code === 'expired_cancelled' || bodyText.includes('expired_cancelled')) {
        return { ok: true, expiredCancelled: true };
      }
    }
    throw error;
  }
}

/** PATCH /api/config/concurrency — runtime concurrency dial with graceful drain. */
export function patchConcurrency(maxConcurrency: number): Promise<{
  max_concurrency: number;
  running: number;
  draining: boolean;
  draining_excess?: number;
}> {
  return request<{
    max_concurrency: number;
    running: number;
    draining: boolean;
    draining_excess?: number;
  }>('config/concurrency', {
    method: 'PATCH',
    body: { max_concurrency: maxConcurrency },
  });
}

/** PATCH /api/config/approval-policy — replace the global approval policy. */
export function patchApprovalPolicy(policy: ApprovalPolicy): Promise<ApprovalPolicy> {
  return request<ApprovalPolicy>('config/approval-policy', {
    method: 'PATCH',
    body: policy,
  });
}

/** GET /api/health — gateway health for readiness and diagnostics. */
export function fetchHealth(): Promise<Record<string, unknown>> {
  return request<Record<string, unknown>>('health');
}

