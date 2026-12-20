import {
  normalizeToolStatus,
  translate,
  type Locale,
  type TranslationKey,
  type TranslationParams,
} from "../i18n";
import {
  WORKER_STATUS_META,
  sessionOutputTokens,
  sessionPromptText,
  sessionSummaryText,
  sessionToolName,
  sessionWorkerId,
  type HistoryFilters,
  type HistorySession,
  type HistorySort,
  type HistoryTimeRange,
  type SessionEvent,
  type SessionEventKind,
  type StopReason,
} from "./types";

export type ReplayEventFilter = "all" | "prompt" | "thinking" | "assistant" | "tools" | "usage";

export const DEFAULT_HISTORY_FILTERS: HistoryFilters = {
  query: "",
  status: "all",
  mode: "all",
  timeRange: "all",
  sort: "newest",
};

export const HISTORY_ROW_HEIGHT = 58;
export const HISTORY_OVERSCAN_ROWS = 6;
export const AUTO_CONTINUE_MAX_ROUNDS = 2;

export const HISTORY_TIME_RANGE_MS: Record<Exclude<HistoryTimeRange, "all">, number> = {
  "1h": 60 * 60 * 1_000,
  "24h": 24 * 60 * 60 * 1_000,
  "7d": 7 * 24 * 60 * 60 * 1_000,
};

export const REPLAY_EVENT_FILTER_KINDS: Record<
  Exclude<ReplayEventFilter, "all">,
  readonly SessionEventKind[]
> = {
  prompt: ["user_prompt"],
  thinking: ["agent_thought_chunk"],
  assistant: ["agent_message_chunk"],
  tools: ["tool_call", "tool_call_update"],
  usage: ["usage_update"],
};

export function formatStarted(ts: number, locale: Locale): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString(locale, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function totalTokens(session: HistorySession): number {
  return (session.tokens_in ?? 0) + sessionOutputTokens(session);
}

/**
 * Index the raw backend enum plus both localized status names, so typing
 * "completed", "已完成" or "error"/"异常" all match the same row.
 */
export function statusSearchText(status: HistorySession["status"]): string {
  return [
    status,
    translate("en", `status.${status}`),
    translate("zh-CN", `status.${status}`),
  ].join(" ");
}

export function searchableText(session: HistorySession): string {
  return [
    session.session_id,
    sessionWorkerId(session),
    session.cwd,
    session.workspace_key,
    session.worktree_branch,
    session.model,
    session.batch_id,
    session.mode,
    sessionPromptText(session),
    sessionSummaryText(session),
    sessionToolName(session),
    WORKER_STATUS_META[session.status].label,
    statusSearchText(session.status),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

export function sortSessions(
  sessions: readonly HistorySession[],
  sort: HistorySort,
): HistorySession[] {
  const copy = [...sessions];
  switch (sort) {
    case "newest":
      return copy.sort(
        (a, b) =>
          (b.ended_at_ms ?? b.updated_at_ms ?? b.started_at_ms) -
          (a.ended_at_ms ?? a.updated_at_ms ?? a.started_at_ms),
      );
    case "oldest":
      return copy.sort((a, b) => a.started_at_ms - b.started_at_ms);
    case "duration":
      return copy.sort((a, b) => (b.duration_ms ?? 0) - (a.duration_ms ?? 0));
    case "tokens":
      return copy.sort((a, b) => totalTokens(b) - totalTokens(a));
    default:
      return copy;
  }
}

export function sortAriaValue(
  current: HistorySort,
  target: HistorySort,
): "ascending" | "descending" | "none" {
  if (current !== target) return "none";
  return target === "oldest" ? "ascending" : "descending";
}

export function filterAndSortSessions(
  sessions: readonly HistorySession[],
  filters: HistoryFilters,
  query: string,
  nowMs: number,
): HistorySession[] {
  const normalizedQuery = query.trim().toLowerCase();
  const rangeMs =
    filters.timeRange === "all" ? null : HISTORY_TIME_RANGE_MS[filters.timeRange];
  const filtered = sessions.filter((session) => {
    if (filters.status !== "all" && session.status !== filters.status) return false;
    if (filters.mode !== "all" && session.mode !== filters.mode) return false;
    if (rangeMs !== null && session.started_at_ms < nowMs - rangeMs) return false;
    if (normalizedQuery && !searchableText(session).includes(normalizedQuery)) {
      return false;
    }
    return true;
  });
  return sortSessions(filtered, filters.sort);
}

export interface VisibleRowWindow {
  startRow: number;
  endRow: number;
}

export function computeVisibleRowWindow(
  totalRows: number,
  scrollTop: number,
  viewportHeight: number,
): VisibleRowWindow {
  const safeTotal = Math.max(0, totalRows);
  const safeScrollTop = Number.isFinite(scrollTop) ? Math.max(0, scrollTop) : 0;
  const safeViewport = Number.isFinite(viewportHeight) ? Math.max(0, viewportHeight) : 0;
  const startRow = Math.min(
    safeTotal,
    Math.max(
      0,
      Math.floor(safeScrollTop / HISTORY_ROW_HEIGHT) - HISTORY_OVERSCAN_ROWS,
    ),
  );
  const endRow = Math.min(
    safeTotal,
    Math.max(
      startRow,
      Math.ceil((safeScrollTop + safeViewport) / HISTORY_ROW_HEIGHT) +
        HISTORY_OVERSCAN_ROWS,
    ),
  );
  return { startRow, endRow };
}

export function filterReplayEvents(
  events: readonly SessionEvent[],
  filter: ReplayEventFilter,
): readonly SessionEvent[] {
  if (filter === "all") return events;
  const kinds = REPLAY_EVENT_FILTER_KINDS[filter];
  return events.filter((event) => kinds.includes(event.kind));
}

export function findEventSeq(
  events: readonly SessionEvent[],
  cursorSeq: number,
  predicate: (event: SessionEvent) => boolean,
  direction: 1 | -1,
): number | null {
  const sortedEvents = [...events].sort((a, b) => a.seq_id - b.seq_id);
  if (direction > 0) {
    const next = sortedEvents.find(
      (event) => event.seq_id > cursorSeq && predicate(event),
    );
    return next?.seq_id ?? null;
  }
  const previous = [...sortedEvents]
    .reverse()
    .find((event) => event.seq_id < cursorSeq && predicate(event));
  return previous?.seq_id ?? null;
}

export function lastEventSeq(events: readonly SessionEvent[]): number {
  return events.reduce((max, event) => Math.max(max, event.seq_id), 0);
}

export function exportEventLine(event: SessionEvent): string {
  return JSON.stringify(event.raw ?? event) ?? "null";
}

export const EXPORT_CHUNK_EVENTS = 250;

export function buildExportChunks(
  events: readonly SessionEvent[],
  chunkSize: number = EXPORT_CHUNK_EVENTS,
): string[] {
  const size = Number.isFinite(chunkSize)
    ? Math.max(1, Math.floor(chunkSize))
    : EXPORT_CHUNK_EVENTS;
  const chunks: string[] = [];
  for (let index = 0; index < events.length; index += size) {
    chunks.push(
      events
        .slice(index, index + size)
        .map((event) => exportEventLine(event) + "\n")
        .join(""),
    );
  }
  return chunks;
}

export type TranslateFn = (
  key: TranslationKey,
  params?: TranslationParams,
) => string;

export interface DiagnosticSource {
  error_code?: string | null;
  error_message?: string | null;
  stderr_tail?: string | null;
  stop_reason?: StopReason | null;
  truncated_incomplete?: boolean;
  continuation_rounds?: number;
  auto_continue_rounds?: number;
  auto_continue_active?: boolean;
}

export interface DiagnosticSummary {
  truncatedIncomplete: boolean;
  truncatedHint: string | null;
  continuationRounds: number;
  continuationLabel: string | null;
  continuationExhausted: boolean;
  stopReason: StopReason | null;
  stopReasonLabel: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  errorSummary: string | null;
  stderrLineCount: number;
  stderrLabel: string | null;
}

export function continuationRoundsOf(source: DiagnosticSource): number {
  const rounds = source.continuation_rounds ?? source.auto_continue_rounds ?? 0;
  if (!Number.isFinite(rounds) || rounds < 0) return 0;
  return Math.floor(rounds);
}

export function stopReasonLabel(
  reason: StopReason | null | undefined,
  t: TranslateFn,
): string | null {
  if (!reason) return null;
  return t(`session.stopReason.${reason}`);
}

export function summarizeDiagnostics(
  source: DiagnosticSource,
  t: TranslateFn,
  maxContinuationRounds: number = AUTO_CONTINUE_MAX_ROUNDS,
): DiagnosticSummary {
  const effectiveMax =
    Number.isFinite(maxContinuationRounds) && maxContinuationRounds > 0
      ? Math.floor(maxContinuationRounds)
      : AUTO_CONTINUE_MAX_ROUNDS;
  const stopReason = source.stop_reason ?? null;
  const stopLabel = stopReasonLabel(stopReason, t);
  const truncatedIncomplete = source.truncated_incomplete === true;
  const continuationRounds = continuationRoundsOf(source);
  const continuationExhausted =
    truncatedIncomplete && continuationRounds >= effectiveMax;
  const errorMessage = source.error_message?.trim() || null;
  const errorCode = source.error_code?.trim() || null;
  const stderrTail = source.stderr_tail ?? "";
  const stderrLineCount = stderrTail
    ? stderrTail.split("\n").filter((line) => line.trim().length > 0).length
    : 0;
  return {
    truncatedIncomplete,
    truncatedHint: truncatedIncomplete
      ? t("session.truncated_incompleteHint", {
          reason: stopLabel ?? t("errorBanner.codeUnknown"),
        })
      : null,
    continuationRounds,
    continuationLabel:
      continuationRounds > 0
        ? continuationExhausted
          ? t("session.autoContinueExhausted", { max: effectiveMax })
          : t("session.autoContinuing", {
              round: continuationRounds,
              max: effectiveMax,
            })
        : null,
    continuationExhausted,
    stopReason,
    stopReasonLabel: stopLabel,
    errorCode,
    errorMessage,
    errorSummary: errorMessage ?? errorCode,
    stderrLineCount,
    stderrLabel:
      stderrLineCount > 0
        ? t("errorBanner.stderrToggle", { lines: stderrLineCount })
        : null,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;
}

function stringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" ? value : null;
}

function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function eventDiagnosticSource(event: SessionEvent): DiagnosticSource {
  const raw = asRecord(event.raw);
  const payload = raw ? (asRecord(raw.payload) ?? raw) : null;
  const stopReasonRaw = payload ? stringField(payload, "stop_reason") : null;
  const stopReason =
    stopReasonRaw === "end_turn" ||
    stopReasonRaw === "max_tokens" ||
    stopReasonRaw === "max_turn_requests" ||
    stopReasonRaw === "refusal" ||
    stopReasonRaw === "cancelled"
      ? stopReasonRaw
      : null;
  const continuationRounds = payload
    ? (numberField(payload, "continuation_rounds") ??
      numberField(payload, "auto_continue_rounds"))
    : undefined;
  return {
    error_code:
      event.error_code ?? (payload ? stringField(payload, "error_code") : null),
    error_message:
      event.error_message ??
      (payload ? stringField(payload, "error_message") : null),
    stderr_tail:
      event.stderr_tail ??
      (payload ? stringField(payload, "stderr_tail") : null),
    stop_reason: stopReason,
    truncated_incomplete:
      payload?.truncated_incomplete === true ||
      raw?.truncated_incomplete === true,
    continuation_rounds: continuationRounds,
    auto_continue_active:
      payload?.auto_continue_active === true ||
      raw?.auto_continue_active === true,
  };
}

export function isErrorLifecycleEvent(event: SessionEvent): boolean {
  if (event.kind === "session_lifecycle") {
    return event.status === "error" || event.status === "cancelled";
  }
  if (event.kind === "tool_call" || event.kind === "tool_call_update") {
    return normalizeToolStatus(event.tool_status) === "failed";
  }
  if (event.kind === "system_divider") {
    return event.tone === "warning" || event.code === "gap_exceeded";
  }
  if (event.kind === "permission_audit") {
    return event.decision === "expired_cancelled";
  }
  return false;
}
