/* ============================================================================
   DSH MCP Nexus — locale-aware pure formatters.

   These helpers deliberately contain no React and no external dependencies.
   They are safe to call from render paths and from the external store.
   ========================================================================== */

export type Locale = "zh-CN" | "en";

const SHORT_ID_MAX_LENGTH = 16;
const SHORT_ID_SUFFIX_LENGTH = 8;

function compactIdentifier(
  id: string,
  prefixes: readonly string[],
): string {
  const value = id.trim();
  if (value.length <= SHORT_ID_MAX_LENGTH) return value;
  for (const prefix of prefixes) {
    if (value.startsWith(prefix)) {
      return prefix + value.slice(prefix.length, prefix.length + SHORT_ID_SUFFIX_LENGTH);
    }
  }
  return value.slice(0, SHORT_ID_SUFFIX_LENGTH) + "…";
}

/** `dsh_8a0ce2a7984c...` → `dsh_8a0ce2a7`; already-short ids stay verbatim. */
export function formatShortSessionId(id: string): string {
  return compactIdentifier(id, ["dsh_"]);
}

/** `batch_...` / `dsh_batch_...` ids keep their semantic prefix plus 8 chars. */
export function formatShortBatchId(id: string): string {
  return compactIdentifier(id, ["dsh_batch_", "batch_"]);
}

const decimalFormatters = new Map<string, Intl.NumberFormat>();
const integerFormatters = new Map<string, Intl.NumberFormat>();
const clockFormatters = new Map<Locale, Intl.DateTimeFormat>();
const relativeFormatters = new Map<Locale, Intl.RelativeTimeFormat>();

function decimalFormat(locale: Locale, fractionDigits: number): Intl.NumberFormat {
  const key = locale + ":" + String(fractionDigits);
  let formatter = decimalFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, {
      minimumFractionDigits: fractionDigits,
      maximumFractionDigits: fractionDigits,
      useGrouping: false,
    });
    decimalFormatters.set(key, formatter);
  }
  return formatter;
}

function integerFormat(locale: Locale): Intl.NumberFormat {
  let formatter = integerFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
    integerFormatters.set(locale, formatter);
  }
  return formatter;
}

/**
 * Compact, tabular-friendly duration. Missing/negative values intentionally
 * render an em dash rather than a misleading zero.
 */
export function formatDuration(
  ms: number | null | undefined,
  locale: Locale = "en",
): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1_000) return integerFormat(locale).format(Math.round(ms)) + " ms";
  if (ms < 60_000) return decimalFormat(locale, 1).format(ms / 1_000) + "s";
  const totalSeconds = Math.floor(ms / 1_000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${integerFormat(locale).format(minutes)}m ${String(seconds).padStart(2, "0")}s`;
}

/**
 * Enum-normalise raw ACP tool statuses so colour/ARIA decisions never depend on
 * an English display label. Unknown values fail closed to `pending`.
 */
export function normalizeToolStatus(
  raw: string | null | undefined,
): "completed" | "failed" | "running" | "pending" {
  if (typeof raw !== "string") return "pending";
  const value = raw.trim().toLowerCase();
  if (value === "completed" || value === "complete" || value === "success" || value === "succeeded" || value === "done") {
    return "completed";
  }
  if (value === "failed" || value === "failure" || value === "error" || value === "cancelled" || value === "canceled" || value === "timed_out" || value === "timeout") {
    return "failed";
  }
  if (value === "running" || value === "in_progress" || value === "in-progress" || value === "started" || value === "active") {
    return "running";
  }
  return "pending";
}

/** Locale-grouped integer for stable telemetry readouts. */
export function formatNumber(value: number, locale: Locale): string {
  if (!Number.isFinite(value)) return "0";
  return integerFormat(locale).format(Math.round(value));
}

/** Compact token counts for dense tree/detail rows: `999`, `1.2k`, `1.25m`. */
export function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "—";
  if (value < 1_000) return String(Math.round(value));
  if (value < 1_000_000) return (value / 1_000).toFixed(1) + "k";
  return (value / 1_000_000).toFixed(2) + "m";
}

type RelativeUnit = "second" | "minute" | "hour" | "day";

function relativeUnit(milliseconds: number): {
  value: number;
  unit: RelativeUnit;
} {
  if (milliseconds < 60_000) {
    return { value: -Math.floor(milliseconds / 1_000), unit: "second" };
  }
  if (milliseconds < 3_600_000) {
    return { value: -Math.floor(milliseconds / 60_000), unit: "minute" };
  }
  if (milliseconds < 86_400_000) {
    return { value: -Math.floor(milliseconds / 3_600_000), unit: "hour" };
  }
  return { value: -Math.floor(milliseconds / 86_400_000), unit: "day" };
}

/** "just now", "3 seconds ago", "刚刚", "3 秒前" without external libraries. */
export function formatRelativeTime(ms: number, locale: Locale): string {
  if (!Number.isFinite(ms) || ms < 10_000) {
    return locale === "zh-CN" ? "刚刚" : "just now";
  }
  const { value, unit } = relativeUnit(Math.max(0, ms));
  let formatter = relativeFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
    relativeFormatters.set(locale, formatter);
  }
  const formatted = formatter.format(value, unit);
  if (locale !== "zh-CN") return formatted;
  return formatted.replace(/^(\d+)([^\d\s])/, "$1 $2");
}

/** Locale-aware 24-hour wall clock used by stream block headers. */
export function formatClock(timestampMs: number, locale: Locale = "en"): string {
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) return "—";
  let formatter = clockFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    clockFormatters.set(locale, formatter);
  }
  return formatter.format(date);
}