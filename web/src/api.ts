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

/** sessionStorage key holding the optional gateway token (never localStorage). */
export const AUTH_TOKEN_STORAGE_KEY = 'dsh_nexus_auth_token';

/** Default timeout applied to snapshot and other REST requests (P0-3). */
export const DEFAULT_REQUEST_TIMEOUT_MS = 8000;

export class ApiError extends Error {
  readonly status: number;
  readonly statusText: string;
  readonly body: ApiErrorBody | null;
  readonly code: string | null;
  /** True for HTTP 401 responses so the store can pause and prompt for a token. */
  readonly isUnauthorized: boolean;
  /** True when the request was aborted by the client-side timeout. */
  readonly isTimeout: boolean;

  constructor(
    message: string,
    status: number,
    statusText: string,
    body: ApiErrorBody | null = null,
    options?: { isTimeout?: boolean },
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.statusText = statusText;
    this.body = body;
    this.code = extractErrorCode(body);
    this.isUnauthorized = status === 401;
    this.isTimeout = options?.isTimeout === true;
    Object.setPrototypeOf(this, ApiError.prototype);
  }
}

/* ----------------------------------------------------------------------------
   Token storage helpers (sessionStorage only; never log token values)
   -------------------------------------------------------------------------- */

export function getStoredAuthToken(): string | null {
  try {
    if (typeof sessionStorage === 'undefined') return null;
    const raw = sessionStorage.getItem(AUTH_TOKEN_STORAGE_KEY);
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

export function setStoredAuthToken(token: string): void {
  const trimmed = token.trim();
  if (!trimmed) {
    clearStoredAuthToken();
    return;
  }
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(AUTH_TOKEN_STORAGE_KEY, trimmed);
    }
  } catch {
    /* Locked-down storage must not break the auth flow. */
  }
}

export function clearStoredAuthToken(): void {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(AUTH_TOKEN_STORAGE_KEY);
    }
  } catch {
    /* ignore */
  }
}

export function hasStoredAuthToken(): boolean {
  return getStoredAuthToken() !== null;
}

/**
 * Build the /api/ws URL including last_event_id and optional ?token=...
 * Token values are never logged.
 */
export function buildWsUrl(lastSeq: number, token?: string | null): string {
  const base =
    typeof document !== 'undefined'
      ? new URL(WS_PATH, document.baseURI)
      : new URL('http://127.0.0.1:3081/' + WS_PATH);
  base.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  if (Number.isFinite(lastSeq)) {
    base.searchParams.set('last_event_id', String(Math.max(0, lastSeq)));
  }
  const effectiveToken = token === undefined ? getStoredAuthToken() : token;
  if (effectiveToken && effectiveToken.trim().length > 0) {
    base.searchParams.set('token', effectiveToken.trim());
  }
  return base.toString();
}

type QueryValue = string | number | boolean | null | undefined | readonly (string | number)[];

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH';
  query?: object;
  body?: unknown;
  signal?: AbortSignal;
  /** Per-request timeout in ms; defaults to DEFAULT_REQUEST_TIMEOUT_MS. */
  timeoutMs?: number;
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
  const token = getStoredAuthToken();
  if (token) {
    headers.Authorization = 'Bearer ' + token;
  }

  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_REQUEST_TIMEOUT_MS;

  const controller = new AbortController();
  let timedOut = false;
  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const externalSignal = options.signal;
  const onExternalAbort = (): void => {
    controller.abort();
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const init: RequestInit = {
    method: options.method ?? 'GET',
    headers,
    signal: controller.signal,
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
    if (timedOut) {
      throw new ApiError(
        'Request timed out after ' + timeoutMs + ' ms',
        0,
        'Timeout',
        null,
        { isTimeout: true },
      );
    }
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    if (error instanceof Error && error.name === 'AbortError') throw error;
    throw new ApiError(
      error instanceof Error ? error.message : 'Network request failed',
      0,
      'Network Error',
      null,
    );
  } finally {
    clearTimeout(timeoutHandle);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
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
    throw new ApiError(
      'Expected JSON response but received text',
      response.status,
      response.statusText,
      null,
    );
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

export interface FetchSnapshotOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** GET /api/snapshot — initial hydration and gap_exceeded full resync. */
export function fetchSnapshot(
  options: FetchSnapshotOptions = {},
): Promise<SystemSnapshot> {
  return request<SystemSnapshot>('snapshot', {
    signal: options.signal,
    timeoutMs: options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
  });
}

/** GET /api/sessions — SQLite WAL history search. */
export async function fetchSessions(
  params: Record<string, string | number | undefined>,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<HistoryResponse> {
  const raw = await request<{
    items?: SessionSummary[];
    sessions?: SessionSummary[];
    next_cursor?: string | null;
    total_returned?: number;
  }>('sessions', {
    query: params,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
  });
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
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<{ session_id: string; events: WsEnvelope[]; has_more: boolean }> {
  const raw = await request<{
    session_id?: string;
    events?: WsEnvelope[];
    has_more?: boolean;
  }>('sessions/' + encodeURIComponent(sessionId) + '/events', {
    query: params,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
  });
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

