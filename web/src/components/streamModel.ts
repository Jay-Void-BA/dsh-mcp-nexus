import {
  formatNumber,
  normalizeToolStatus,
  type Locale,
  type TranslationKey,
  type TranslationParams,
} from "../i18n";
import type {
  SessionEvent,
  StopReason,
  WorkerSession,
} from "./types";

export type Translate = (
  key: TranslationKey,
  params?: TranslationParams,
) => string;

export interface ToolPreview {
  truncated: boolean;
  head: string;
  tail: string;
  omission: string;
  totalLines: number;
  totalBytes: number;
  omittedLines: number;
  omittedBytes: number;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1_024) return `${Math.round(bytes)} B`;
  if (bytes < 1_048_576) return `${(bytes / 1_024).toFixed(1)} KB`;
  return `${(bytes / 1_048_576).toFixed(1)} MB`;
}

export function byteLength(text: string): number {
  if (typeof TextEncoder === "undefined") return text.length;
  return new TextEncoder().encode(text).length;
}

export function takeChars(text: string, limit: number): string {
  return Array.from(text)
    .slice(0, Math.max(0, limit))
    .join("");
}

export function takeTailChars(text: string, limit: number): string {
  const characters = Array.from(text);
  return characters
    .slice(Math.max(0, characters.length - Math.max(0, limit)))
    .join("");
}

export function stringifyValue(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

export function formatJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? "null";
  } catch {
    return String(value);
  }
}

export function eventText(event: SessionEvent): string {
  return event.text ?? event.content ?? "";
}

/** ACP payloads may carry `null`, `""`, `[]` or `{}` — none of them is output. */
export function hasMeaningfulValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") {
    return Object.keys(value as Record<string, unknown>).length > 0;
  }
  return true;
}

export function buildToolPreview(
  text: string,
  locale: Locale,
  t: Translate,
): ToolPreview {
  const totalBytes = byteLength(text);
  const totalChars = Array.from(text).length;
  const totalLines = text.length === 0 ? 0 : text.split("\n").length;
  const headLines = 12;
  const tailLines = 6;
  const charPreviewLimit = 3_600;
  if (totalLines <= headLines + tailLines) {
    if (totalChars <= charPreviewLimit) {
      return {
        truncated: false,
        head: text,
        tail: "",
        omission: "",
        totalLines,
        totalBytes,
        omittedLines: 0,
        omittedBytes: 0,
      };
    }
    const head = takeChars(text, 2_600);
    const tail = takeTailChars(text, 1_000);
    const omittedBytes = Math.max(
      0,
      totalBytes - byteLength(head) - byteLength(tail),
    );
    return {
      truncated: true,
      head,
      tail,
      omission: t("stream.omissionBytes", { bytes: formatBytes(omittedBytes) }),
      totalLines,
      totalBytes,
      omittedLines: 0,
      omittedBytes,
    };
  }
  if (totalLines <= 20 && totalBytes <= 4_096) {
    return {
      truncated: false,
      head: text,
      tail: "",
      omission: "",
      totalLines,
      totalBytes,
      omittedLines: 0,
      omittedBytes: 0,
    };
  }
  const lines = text.split("\n");
  let head = lines.slice(0, headLines).join("\n");
  let tail = lines.slice(-tailLines).join("\n");
  if (byteLength(head) > 2_600) head = takeChars(head, 2_600);
  if (byteLength(tail) > 1_000) tail = takeTailChars(tail, 1_000);
  const omittedLines = Math.max(0, totalLines - headLines - tailLines);
  const omittedBytes = Math.max(
    0,
    totalBytes - byteLength(head) - byteLength(tail),
  );
  const omission =
    omittedLines > 0
      ? t("stream.omissionLines", {
          lines: formatNumber(omittedLines, locale),
          bytes: formatBytes(omittedBytes),
        })
      : t("stream.omissionBytes", { bytes: formatBytes(omittedBytes) });
  return {
    truncated: true,
    head,
    tail,
    omission,
    totalLines,
    totalBytes,
    omittedLines,
    omittedBytes,
  };
}

/** Only emit `args:` / `result:` when there is real content. */
export function toolText(event: SessionEvent): string {
  const parts: string[] = [];
  if (hasMeaningfulValue(event.args)) {
    parts.push(`args:\n${stringifyValue(event.args)}`);
  }
  if (hasMeaningfulValue(event.result)) {
    parts.push(`result:\n${stringifyValue(event.result)}`);
  }
  return parts.join("\n\n");
}

export function eventBaseKey(event: SessionEvent): string {
  if (event.id) return event.id;
  switch (event.kind) {
    case "agent_thought_chunk":
    case "agent_message_chunk":
      return `${event.kind}:${event.block_id ?? `seq:${event.seq_id}`}`;
    case "tool_call":
    case "tool_call_update":
      return `tool:${event.tool_call_id ?? `seq:${event.seq_id}`}`;
    default:
      return `${event.kind}:${event.seq_id}`;
  }
}

export function isAllZeroUsage(event: SessionEvent): boolean {
  return (
    event.kind === "usage_update" &&
    (event.usage?.context_tokens ?? 0) === 0 &&
    (event.usage?.context_limit ?? 0) === 0 &&
    (event.usage?.output_tokens ?? 0) === 0
  );
}

export function mergeStreamEvents(
  events: readonly SessionEvent[],
): SessionEvent[] {
  const merged: SessionEvent[] = [];
  const chunkIndex = new Map<string, number>();
  const toolIndex = new Map<string, number>();

  for (const event of events) {
    if (
      event.kind === "agent_thought_chunk" ||
      event.kind === "agent_message_chunk"
    ) {
      const blockKey = `${event.kind}:${event.block_id ?? `seq:${event.seq_id}`}`;
      const index = chunkIndex.get(blockKey);
      const previous = index !== undefined ? merged[index] : undefined;
      if (
        previous &&
        index !== undefined &&
        previous.kind === event.kind
      ) {
        if (
          event.kind === "agent_thought_chunk" &&
          previous.kind === "agent_thought_chunk"
        ) {
          const content = eventText(previous) + eventText(event);
          merged[index] = {
            ...previous,
            text: content,
            content,
            seq_id: event.seq_id,
            ts_ms: event.ts_ms,
            char_count: content.length,
            duration_ms: event.duration_ms ?? previous.duration_ms,
          } as SessionEvent;
        } else if (
          event.kind === "agent_message_chunk" &&
          previous.kind === "agent_message_chunk"
        ) {
          const content = eventText(previous) + eventText(event);
          merged[index] = {
            ...previous,
            text: content,
            content,
            seq_id: event.seq_id,
            ts_ms: event.ts_ms,
          } as SessionEvent;
        }
        continue;
      }
      chunkIndex.set(blockKey, merged.length);
      merged.push(event);
      continue;
    }

    if (event.kind === "tool_call" || event.kind === "tool_call_update") {
      if (!event.tool_call_id) {
        merged.push(event);
        continue;
      }
      const index = toolIndex.get(event.tool_call_id);
      const previous = index !== undefined ? merged[index] : undefined;
      if (
        previous &&
        index !== undefined &&
        (previous.kind === "tool_call" ||
          previous.kind === "tool_call_update")
      ) {
        merged[index] = {
          ...previous,
          seq_id: event.seq_id,
          ts_ms: event.ts_ms,
          tool_name: event.tool_name ?? previous.tool_name,
          tool_status: event.tool_status ?? previous.tool_status,
          // Empty `tool_call_update` payloads must not erase real output.
          args: hasMeaningfulValue(event.args) ? event.args : previous.args,
          result: hasMeaningfulValue(event.result)
            ? event.result
            : previous.result,
          duration_ms: event.duration_ms ?? previous.duration_ms,
        } as SessionEvent;
        continue;
      }
      toolIndex.set(event.tool_call_id, merged.length);
      merged.push(event);
      continue;
    }

    merged.push(event);
  }

  return merged;
}

/** Merge chunks/tool updates and drop all-zero usage noise. */
export function buildStreamEvents(
  events: readonly SessionEvent[],
): SessionEvent[] {
  return mergeStreamEvents(events).filter((event) => !isAllZeroUsage(event));
}

export function estimateHeight(
  event: SessionEvent,
  thoughtOpen: boolean,
  toolOpen: boolean,
  rawOpen: boolean,
): number {
  if (rawOpen) return 236;
  switch (event.kind) {
    case "user_prompt": {
      const lines = eventText(event).split("\n").length;
      return clamp(54 + lines * 18, 62, 280);
    }
    case "agent_thought_chunk":
      return thoughtOpen
        ? clamp(72 + (eventText(event).length / 82) * 18, 140, 420)
        : 56;
    case "agent_message_chunk": {
      const lines = eventText(event).split("\n").length;
      return clamp(56 + lines * 20, 68, 460);
    }
    case "tool_call":
    case "tool_call_update": {
      const text = toolText(event);
      if (normalizeToolStatus(event.tool_status) === "failed") {
        return clamp(118 + text.split("\n").length * 17, 168, 560);
      }
      if (toolOpen || text.length < 1_200) {
        return clamp(92 + text.split("\n").length * 17, 118, 420);
      }
      return 166;
    }
    case "usage_update":
      return 58;
    case "permission_resolved":
      return 42;
    case "session_lifecycle":
      return 44;
    case "system_divider":
      return 34;
    default:
      return 64;
  }
}

export interface LayoutSpan {
  offset: number;
  height: number;
}

export function findFirstLayoutItem(
  items: readonly LayoutSpan[],
  y: number,
): number {
  let low = 0;
  let high = items.length - 1;
  let result = items.length;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const item = items[mid];
    if (!item) break;
    if (item.offset + item.height >= y) {
      result = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  return result;
}

export function findLastLayoutItem(
  items: readonly LayoutSpan[],
  y: number,
): number {
  let low = 0;
  let high = items.length - 1;
  let result = -1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const item = items[mid];
    if (!item) break;
    if (item.offset <= y) {
      result = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return result;
}

export const ERROR_MESSAGE_PREVIEW_CHARS = 4_096;
export const MAX_AUTO_CONTINUE_ROUNDS = 2;

function trimmedNonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  return value.trim().length > 0 ? value : null;
}

export interface ErrorDiagnosis {
  showBanner: boolean;
  code: string | null;
  /** Only real error_message / unknown fallback — never last_summary. */
  message: string | null;
  stderrTail: string | null;
  stderrLineCount: number;
  messageTruncated: boolean;
  messagePreview: string;
}

export interface ErrorDiagnosisInput {
  session?: WorkerSession | null;
  latestErrorLifecycleEvent?: SessionEvent | null;
  unknownMessage: string;
}

/**
 * P0-2: the error banner must only read `error_message`, `error_code` and
 * `stderr_tail`. `last_summary` is normal assistant output and must never be
 * treated as an error fallback.
 */
export function buildErrorDiagnosis(
  input: ErrorDiagnosisInput,
): ErrorDiagnosis {
  const { session, latestErrorLifecycleEvent, unknownMessage } = input;
  const unknown = trimmedNonEmpty(unknownMessage) ?? "unknown";
  const sessionStatus = session?.status;
  const showBanner =
    Boolean(session) &&
    (sessionStatus === "error" ||
      (latestErrorLifecycleEvent != null &&
        sessionStatus !== "completed" &&
        sessionStatus !== "cancelled"));
  const code =
    trimmedNonEmpty(session?.error_code) ??
    trimmedNonEmpty(latestErrorLifecycleEvent?.error_code) ??
    null;
  const message =
    trimmedNonEmpty(session?.error_message) ??
    trimmedNonEmpty(latestErrorLifecycleEvent?.error_message) ??
    unknown;
  const stderrTail =
    trimmedNonEmpty(session?.stderr_tail) ??
    trimmedNonEmpty(latestErrorLifecycleEvent?.stderr_tail) ??
    null;
  const stderrLineCount = stderrTail ? stderrTail.split("\n").length : 0;
  const truncated = truncateErrorMessage(message);
  return {
    showBanner,
    code,
    message,
    stderrTail,
    stderrLineCount,
    messageTruncated: truncated.truncated,
    messagePreview: truncated.text,
  };
}

export function truncateErrorMessage(
  message: string,
  maxChars: number = ERROR_MESSAGE_PREVIEW_CHARS,
): { text: string; truncated: boolean } {
  const characters = Array.from(message);
  if (characters.length <= maxChars) {
    return { text: message, truncated: false };
  }
  return {
    text: characters.slice(0, Math.max(0, maxChars)).join(""),
    truncated: true,
  };
}

export function buildErrorDiagnosticText(
  diagnosis: ErrorDiagnosis,
  labels: { codeUnknown: string; stderrHeader: string },
): string {
  const lines = [
    `[${diagnosis.code ?? labels.codeUnknown}]`,
    diagnosis.message ?? "",
  ];
  if (diagnosis.stderrTail) {
    lines.push("", `--- ${labels.stderrHeader} ---`, diagnosis.stderrTail);
  }
  return lines.join("\n");
}

export const STOP_REASON_KEYS: Record<StopReason, TranslationKey> = {
  end_turn: "session.stopReason.end_turn",
  max_tokens: "session.stopReason.max_tokens",
  max_turn_requests: "session.stopReason.max_turn_requests",
  refusal: "session.stopReason.refusal",
  cancelled: "session.stopReason.cancelled",
};

export function stopReasonKey(
  reason: StopReason | null | undefined,
): TranslationKey | null {
  if (!reason) return null;
  return STOP_REASON_KEYS[reason] ?? null;
}

export function sessionContinuationRounds(session: WorkerSession): number {
  const rounds = session.continuation_rounds ?? session.auto_continue_rounds ?? 0;
  if (!Number.isFinite(rounds) || rounds < 0) return 0;
  return Math.round(rounds);
}

export interface SessionBadges {
  truncatedIncomplete: boolean;
  autoContinueActive: boolean;
  continuationRounds: number;
  maxContinuationRounds: number;
  continuationExhausted: boolean;
  stopReason: StopReason | null;
  stopReasonKey: TranslationKey | null;
}

/** P0-2: independent truncation / auto-continuation badge model. */
export function buildSessionBadges(
  session?: WorkerSession | null,
  maxContinuationRounds: number = MAX_AUTO_CONTINUE_ROUNDS,
): SessionBadges {
  const effectiveMax = Number.isFinite(maxContinuationRounds) && maxContinuationRounds > 0
    ? Math.floor(maxContinuationRounds)
    : MAX_AUTO_CONTINUE_ROUNDS;
  const truncatedIncomplete = Boolean(session?.truncated_incomplete);
  const autoContinueActive = Boolean(session?.auto_continue_active);
  const continuationRounds = session ? sessionContinuationRounds(session) : 0;
  const continuationExhausted =
    !autoContinueActive &&
    truncatedIncomplete &&
    continuationRounds >= effectiveMax;
  const stopReason = session?.stop_reason ?? null;
  return {
    truncatedIncomplete,
    autoContinueActive,
    continuationRounds,
    maxContinuationRounds: effectiveMax,
    continuationExhausted,
    stopReason,
    stopReasonKey: stopReasonKey(stopReason),
  };
}

export interface SessionPreviews {
  thoughtPreview: string | null;
  lastOutput: string | null;
}

/**
 * P0-2: keep thought preview and last output strictly separate. `last_summary`
 * is only ever shown as last output, never mixed with thought text.
 */
export function selectSessionPreviews(
  session?: WorkerSession | null,
): SessionPreviews {
  const thoughtRaw =
    session?.last_thought_preview ?? session?.thought_preview ?? null;
  const thoughtPreview =
    typeof thoughtRaw === "string" && thoughtRaw.trim().length > 0
      ? thoughtRaw
      : null;
  const outputRaw = session?.last_summary ?? "";
  const lastOutput =
    typeof outputRaw === "string" && outputRaw.trim().length > 0
      ? outputRaw
      : null;
  return { thoughtPreview, lastOutput };
}

export function normalizeSearchQuery(query: string | null | undefined): string {
  return typeof query === "string" ? query.trim().toLowerCase() : "";
}

/** Pure search matcher used by the detail stream filter. */
export function eventMatchesQuery(
  event: SessionEvent,
  rawQuery: string | null | undefined,
): boolean {
  const query = normalizeSearchQuery(rawQuery);
  if (!query) return true;
  const haystack = [
    event.kind,
    event.tool_name ?? "",
    eventText(event),
    event.summary ?? "",
    event.reason ?? "",
    stringifyValue(event.args),
    stringifyValue(event.result),
  ]
    .join("\n")
    .toLowerCase();
  return haystack.includes(query);
}

export function filterEventsByQuery(
  events: readonly SessionEvent[],
  query: string | null | undefined,
): SessionEvent[] {
  const normalized = normalizeSearchQuery(query);
  if (!normalized) return [...events];
  return events.filter((event) => eventMatchesQuery(event, normalized));
}
