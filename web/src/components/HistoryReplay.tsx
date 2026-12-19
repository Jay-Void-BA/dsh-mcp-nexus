import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type UIEvent,
} from "react";
import {
  ArrowRightIcon,
  ArrowUpDownIcon,
  BatchIcon,
  ChevronLeftIcon,
  CopyIcon,
  CopiedIcon,
  DownloadIcon,
  ErrorIcon,
  FilterIcon,
  HistoryIcon,
  SearchIcon,
  SpinnerIcon,
  SyncIcon,
  ToolRunningIcon,
  WorkerStatusIcon,
} from "./Icons";
import { SessionDetailStream } from "./SessionDetailStream";
import {
  formatCompactTokens,
  formatDuration,
  normalizeToolStatus,
  translate,
  useI18n,
  type Locale,
} from "../i18n";
import {
  TOKENS,
  WORKER_STATUS_META,
  WORKER_STATUS_ORDER,
  sessionContextUsed,
  sessionOutputTokens,
  sessionPromptText,
  sessionSummaryText,
  sessionToolName,
  sessionWorkerId,
  workerStatusColor,
  type Density,
  type HistoryFilters,
  type HistorySession,
  type HistorySort,
  type HistoryStatusFilter,
  type HistoryModeFilter,
  type HistoryTimeRange,
  type SessionEvent,
  type SessionEventKind,
} from "./types";

export interface HistoryReplayProps {
  sessions: readonly HistorySession[];
  selectedSessionId?: string | null;
  events: readonly SessionEvent[];
  density?: Density;
  loading?: boolean;
  eventsLoading?: boolean;
  onSelectSession: (sessionId: string) => void;
  onQueryChange?: (filters: HistoryFilters) => void;
  className?: string;
}

type ReplayEventFilter = "all" | "prompt" | "thinking" | "assistant" | "tools" | "usage";

const DEFAULT_FILTERS: HistoryFilters = {
  query: "",
  status: "all",
  mode: "all",
  timeRange: "all",
  sort: "newest",
};

const ROW_HEIGHT = 58;
const OVERSCAN_ROWS = 6;

const TIME_RANGE_MS: Record<Exclude<HistoryTimeRange, "all">, number> = {
  "1h": 60 * 60 * 1_000,
  "24h": 24 * 60 * 60 * 1_000,
  "7d": 7 * 24 * 60 * 60 * 1_000,
};

const EVENT_FILTER_KINDS: Record<Exclude<ReplayEventFilter, "all">, readonly SessionEventKind[]> = {
  prompt: ["user_prompt"],
  thinking: ["agent_thought_chunk"],
  assistant: ["agent_message_chunk"],
  tools: ["tool_call", "tool_call_update"],
  usage: ["usage_update"],
};

function formatStarted(ts: number, locale: Locale): string {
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

function totalTokens(session: HistorySession): number {
  return (session.tokens_in ?? 0) + sessionOutputTokens(session);
}

/**
 * Index the raw backend enum plus both localized status names, so typing
 * "completed", "已完成" or "error"/"异常" all match the same row.
 */
function statusSearchText(status: HistorySession["status"]): string {
  return [
    status,
    translate("en", `status.${status}`),
    translate("zh-CN", `status.${status}`),
  ].join(" ");
}

function searchableText(session: HistorySession): string {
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

function sortSessions(sessions: readonly HistorySession[], sort: HistorySort): HistorySession[] {
  const copy = [...sessions];
  switch (sort) {
    case "newest":
      return copy.sort((a, b) => (b.ended_at_ms ?? b.updated_at_ms ?? b.started_at_ms) - (a.ended_at_ms ?? a.updated_at_ms ?? a.started_at_ms));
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

function sortAriaValue(current: HistorySort, target: HistorySort): "ascending" | "descending" | "none" {
  if (current !== target) return "none";
  return target === "oldest" ? "ascending" : "descending";
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Use the legacy path below.
  }
  const activeElement =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  let textarea: HTMLTextAreaElement | null = null;
  try {
    textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.readOnly = true;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea?.remove();
    activeElement?.focus();
  }
}

export function HistoryReplay({
  sessions,
  selectedSessionId,
  events,
  density = "comfortable",
  loading = false,
  eventsLoading = false,
  onSelectSession,
  onQueryChange,
  className,
}: HistoryReplayProps) {
  const { t, locale } = useI18n();
  const [filters, setFilters] = useState<HistoryFilters>(DEFAULT_FILTERS);
  const [listScrollTop, setListScrollTop] = useState(0);
  const [listViewportHeight, setListViewportHeight] = useState(360);
  const [eventFilter, setEventFilter] = useState<ReplayEventFilter>("all");
  const [jumpInput, setJumpInput] = useState("");
  const [jumpRequest, setJumpRequest] = useState<{ seq: number; nonce: number } | null>(null);
  const [cursorSeq, setCursorSeq] = useState(0);
  const [copiedSessionId, setCopiedSessionId] = useState(false);
  const listRef = useRef<HTMLDivElement | null>(null);
  const listRaf = useRef<number | null>(null);
  const copiedTimer = useRef<number | null>(null);
  const deferredQuery = useDeferredValue(filters.query);

  const selectedSession = useMemo(
    () => sessions.find((session) => session.session_id === selectedSessionId) ?? null,
    [sessions, selectedSessionId],
  );

  useEffect(() => {
    if (!onQueryChange) return;
    const timer = window.setTimeout(() => onQueryChange(filters), 250);
    return () => window.clearTimeout(timer);
  }, [filters, onQueryChange]);

  useEffect(() => {
    const element = listRef.current;
    if (!element) return;
    const update = () => setListViewportHeight(Math.max(120, element.clientHeight));
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    return () => {
      if (listRaf.current !== null) cancelAnimationFrame(listRaf.current);
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    };
  }, []);

  useEffect(() => {
    const lastSeq = events.reduce((max, event) => Math.max(max, event.seq_id), 0);
    setCursorSeq(lastSeq);
    setJumpRequest(null);
    setEventFilter("all");
    setJumpInput("");
  }, [selectedSessionId, events.length]);

  const filteredSessions = useMemo(() => {
    const query = deferredQuery.trim().toLowerCase();
    const now = Date.now();
    const rangeMs = filters.timeRange === "all" ? null : TIME_RANGE_MS[filters.timeRange];
    const filtered = sessions.filter((session) => {
      if (filters.status !== "all" && session.status !== filters.status) return false;
      if (filters.mode !== "all" && session.mode !== filters.mode) return false;
      if (rangeMs !== null && session.started_at_ms < now - rangeMs) return false;
      if (query && !searchableText(session).includes(query)) return false;
      return true;
    });
    return sortSessions(filtered, filters.sort);
  }, [sessions, deferredQuery, filters.status, filters.mode, filters.timeRange, filters.sort]);

  const startRow = Math.max(0, Math.floor(listScrollTop / ROW_HEIGHT) - OVERSCAN_ROWS);
  const endRow = Math.min(
    filteredSessions.length,
    Math.ceil((listScrollTop + listViewportHeight) / ROW_HEIGHT) + OVERSCAN_ROWS,
  );
  const visibleRows = filteredSessions.slice(startRow, endRow);

  const handleListScroll = (event: UIEvent<HTMLDivElement>) => {
    const element = event.currentTarget;
    if (listRaf.current !== null) return;
    listRaf.current = requestAnimationFrame(() => {
      listRaf.current = null;
      setListScrollTop(element.scrollTop);
    });
  };

  const filteredReplayEvents = useMemo(() => {
    if (eventFilter === "all") return events;
    const kinds = EVENT_FILTER_KINDS[eventFilter];
    return events.filter((event) => kinds.includes(event.kind));
  }, [events, eventFilter]);

  const findEvent = useCallback(
    (predicate: (event: SessionEvent) => boolean, direction: 1 | -1): number | null => {
      const sortedEvents = [...events].sort((a, b) => a.seq_id - b.seq_id);
      if (direction > 0) {
        const next = sortedEvents.find((event) => event.seq_id > cursorSeq && predicate(event));
        return next?.seq_id ?? null;
      }
      const previous = [...sortedEvents].reverse().find((event) => event.seq_id < cursorSeq && predicate(event));
      return previous?.seq_id ?? null;
    },
    [events, cursorSeq],
  );

  const jumpTo = (seq: number) => {
    if (!Number.isFinite(seq)) return;
    setCursorSeq(seq);
    setJumpRequest({ seq, nonce: Date.now() });
  };

  const goToPrevTool = () => {
    const seq = findEvent((event) => event.kind === "tool_call" || event.kind === "tool_call_update", -1);
    if (seq !== null) {
      if (eventFilter !== "all" && eventFilter !== "tools") setEventFilter("all");
      jumpTo(seq);
    }
  };

  const goToNextError = () => {
    // Structured classification only: never regex-match the localized divider
    // text, which changes with the active language.
    const seq = findEvent(
      (event) =>
        (event.kind === "session_lifecycle" &&
          (event.status === "error" || event.status === "cancelled")) ||
        ((event.kind === "tool_call" || event.kind === "tool_call_update") &&
          normalizeToolStatus(event.tool_status) === "failed") ||
        (event.kind === "system_divider" &&
          (event.tone === "warning" || event.code === "gap_exceeded")) ||
        (event.kind === "permission_audit" && event.decision === "expired_cancelled"),
      1,
    );
    if (seq !== null) {
      if (eventFilter !== "all") setEventFilter("all");
      jumpTo(seq);
    }
  };

  const handleJumpInput = () => {
    const seq = Number(jumpInput);
    if (!Number.isFinite(seq) || seq < 0) return;
    if (!events.some((event) => event.seq_id === seq)) return;
    if (eventFilter !== "all") setEventFilter("all");
    jumpTo(seq);
  };

  const handleCopySessionId = async () => {
    if (!selectedSession) return;
    const ok = await copyText(selectedSession.session_id);
    if (!ok) return;
    setCopiedSessionId(true);
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => setCopiedSessionId(false), 1_800);
  };

  const handleExport = () => {
    if (!selectedSession) return;
    const lines = events.map((event) => JSON.stringify(event.raw ?? event)).join("\n");
    const blob = new Blob([lines], { type: "application/x-ndjson" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${selectedSession.session_id}.jsonl`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    URL.revokeObjectURL(url);
  };

  const handleJumpComplete = useCallback(() => {
    setJumpRequest(null);
  }, []);

  const updateFilter = <K extends keyof HistoryFilters>(key: K, value: HistoryFilters[K]) => {
    setFilters((current) => ({ ...current, [key]: value }) as HistoryFilters);
  };

  const sortButton = (target: HistorySort, label: string) => (
    <button
      type="button"
      className={`dsn-history__sort${filters.sort === target ? " is-active" : ""}`}
      onClick={() => {
        if (target === "oldest") {
          updateFilter("sort", filters.sort === "oldest" ? "newest" : "oldest");
        } else if (target === "newest" && filters.sort === "newest") {
          updateFilter("sort", "oldest");
        } else {
          updateFilter("sort", target);
        }
      }}
      aria-label={t("history.sortByAria", { label })}
    >
      {label}
      <ArrowUpDownIcon size={10} aria-hidden="true" />
    </button>
  );

  return (
    <section
      className={`dsn-history${className ? ` ${className}` : ""}`}
      aria-label={t("history.aria")}
      data-density={density}
    >
      <style>{`
        .dsn-history { display: flex; flex-direction: column; min-height: 0; height: 100%; background: var(--bg-canvas, #0B0F14); color: var(--text-primary, #E6EDF5); font-family: var(--font-sans); }
        .dsn-history * { box-sizing: border-box; }
        .dsn-history__filters { flex: 0 0 auto; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; padding: 8px var(--space-3, 12px); border-bottom: 1px solid var(--border-default, #2D3B4E); background: var(--bg-surface, #111720); }
        .dsn-history__search { display: flex; align-items: center; gap: 5px; min-width: 250px; flex: 1 1 280px; max-width: 460px; height: 28px; padding: 0 7px; border: 1px solid var(--border-control, #5A718F); border-radius: var(--radius-sm, 4px); background: var(--bg-surface-inset, #080C10); color: var(--text-muted, #8A9DB2); }
        .dsn-history__search:focus-within { outline: var(--focus-ring-width, 2px) solid var(--focus-ring, #38BDF8); outline-offset: var(--focus-ring-offset, 2px); }
        .dsn-history__search input { flex: 1 1 auto; min-width: 0; height: 100%; border: 0; background: transparent; color: var(--text-primary, #E6EDF5); font: inherit; font-size: var(--text-xs, 0.75rem); outline: none; }
        .dsn-history__search input::placeholder { color: var(--text-muted, #8A9DB2); }
        .dsn-history__select { height: 28px; padding: 0 6px; border: 1px solid var(--border-control, #5A718F); border-radius: var(--radius-sm, 4px); background: var(--bg-surface-inset, #080C10); color: var(--text-secondary, #9FB0C4); font: inherit; font-size: var(--text-xs, 0.75rem); cursor: pointer; }
        .dsn-history__select:focus-visible, .dsn-history__filter-button:focus-visible, .dsn-history__sort:focus-visible, .dsn-history__icon-button:focus-visible, .dsn-history__replay-button:focus-visible, .dsn-history__go:focus-visible, .dsn-history__row:focus-visible { outline: var(--focus-ring-width, 2px) solid var(--focus-ring, #38BDF8); outline-offset: var(--focus-ring-offset, 2px); }
        .dsn-history__filter-button { display: inline-flex; align-items: center; gap: 4px; height: 28px; padding: 0 8px; border: 1px solid var(--border-subtle, #1F2A37); border-radius: var(--radius-sm, 4px); background: transparent; color: var(--text-muted, #8A9DB2); font: inherit; font-size: var(--text-xs, 0.75rem); cursor: pointer; }
        .dsn-history__filter-button:hover { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
        .dsn-history__count { margin-left: auto; color: var(--text-muted, #8A9DB2); font-family: var(--font-mono); font-size: 11px; font-variant-numeric: tabular-nums; white-space: nowrap; }
        .dsn-history__body { flex: 1 1 auto; min-height: 0; display: grid; grid-template-columns: minmax(430px, 0.92fr) minmax(480px, 1.08fr); gap: 0; }
        .dsn-history__list-panel { min-width: 0; min-height: 0; display: flex; flex-direction: column; border-right: 1px solid var(--border-default, #2D3B4E); background: var(--bg-surface, #111720); }
        .dsn-history__table { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
        .dsn-history__table-head { flex: 0 0 auto; display: grid; grid-template-columns: minmax(100px, 0.9fr) minmax(130px, 1.1fr) minmax(92px, 0.78fr) minmax(120px, 1.55fr) 68px 68px 84px; gap: 6px; padding: 0 var(--space-3, 12px); height: 30px; align-items: center; border-bottom: 1px solid var(--border-default, #2D3B4E); background: var(--bg-surface, #111720); color: var(--text-muted, #8A9DB2); font-size: 11px; position: sticky; top: 0; z-index: var(--z-sticky, 10); }
        .dsn-history__column { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .dsn-history__sort { display: inline-flex; align-items: center; gap: 3px; padding: 0; border: 0; background: transparent; color: inherit; font: inherit; font-size: 11px; cursor: pointer; }
        .dsn-history__sort:hover, .dsn-history__sort.is-active { color: var(--text-primary, #E6EDF5); }
        .dsn-history__viewport { flex: 1 1 auto; min-height: 0; overflow: auto; position: relative; scrollbar-color: var(--border-control, #5A718F) transparent; scrollbar-width: thin; }
        .dsn-history__rows { position: relative; width: 100%; }
        .dsn-history__row { position: absolute; left: 0; right: 0; display: grid; grid-template-columns: minmax(100px, 0.9fr) minmax(130px, 1.1fr) minmax(92px, 0.78fr) minmax(120px, 1.55fr) 68px 68px 84px; gap: 6px; align-items: center; padding: 0 var(--space-3, 12px); border-bottom: 1px solid var(--border-subtle, #1F2A37); background: var(--bg-surface, #111720); color: var(--text-secondary, #9FB0C4); cursor: pointer; transition: background var(--dur-fast, 140ms) ease; }
        .dsn-history__row:hover { background: var(--bg-hover, #1D2836); }
        .dsn-history__row.is-selected { background: var(--bg-surface-elevated, #17202C); box-shadow: inset 2px 0 0 var(--signal-cyan, #38BDF8); }
        .dsn-history__cell { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .dsn-history__status { display: inline-flex; align-items: center; gap: 4px; color: var(--dsn-status-color, #9FB0C4); font-size: 11px; }
        .dsn-history__status-text { overflow: hidden; text-overflow: ellipsis; }
        .dsn-history__id { display: flex; flex-direction: column; gap: 1px; }
        .dsn-history__id-main { color: var(--text-primary, #E6EDF5); font-family: var(--font-mono); font-size: 11px; overflow: hidden; text-overflow: ellipsis; }
        .dsn-history__id-sub { color: var(--text-muted, #8A9DB2); font-family: var(--font-mono); font-size: 11px; overflow: hidden; text-overflow: ellipsis; }
        .dsn-history__mode { display: inline-flex; align-items: center; gap: 3px; max-width: 100%; padding: 0 4px; border: 1px solid var(--border-subtle, #1F2A37); border-radius: var(--radius-xs, 2px); color: var(--text-muted, #8A9DB2); font-size: 11px; line-height: 16px; }
        .dsn-history__mode--sync { color: var(--signal-cyan-text, #7DD3FC); border-color: var(--signal-cyan-tint, #0C2538); background: var(--signal-cyan-tint, #0C2538); }
        .dsn-history__cwd { display: flex; flex-direction: column; gap: 1px; }
        .dsn-history__cwd-main { color: var(--text-secondary, #9FB0C4); font-family: var(--font-mono); font-size: 11px; overflow: hidden; text-overflow: ellipsis; }
        .dsn-history__cwd-sub { color: var(--text-muted, #8A9DB2); font-family: var(--font-mono); font-size: 11px; overflow: hidden; text-overflow: ellipsis; }
        .dsn-history__mono { font-family: var(--font-mono); font-size: 11px; font-variant-numeric: tabular-nums; }
        .dsn-history__tokens { display: flex; flex-direction: column; gap: 1px; font-family: var(--font-mono); font-size: 11px; font-variant-numeric: tabular-nums; }
        .dsn-history__tokens small { color: var(--text-muted, #8A9DB2); font-size: 11px; }
        .dsn-history__empty { padding: 34px 16px; text-align: center; color: var(--text-muted, #8A9DB2); font-size: var(--text-sm, 0.8125rem); }
        .dsn-history__loading { display: flex; align-items: center; justify-content: center; gap: 6px; padding: 18px; color: var(--text-muted, #8A9DB2); font-size: var(--text-xs, 0.75rem); }
        .dsn-history__spin { animation: dsn-history-spin 0.9s linear infinite; }
        .dsn-history__replay { min-width: 0; min-height: 0; display: flex; flex-direction: column; background: var(--bg-surface, #111720); }
        .dsn-history__replay-head { flex: 0 0 auto; display: flex; align-items: center; gap: 7px; padding: 7px var(--space-3, 12px); border-bottom: 1px solid var(--border-default, #2D3B4E); background: var(--bg-surface, #111720); }
        .dsn-history__replay-title { display: flex; align-items: center; gap: 5px; min-width: 0; flex: 1 1 auto; color: var(--text-primary, #E6EDF5); font-family: var(--font-mono); font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .dsn-history__replay-status { color: var(--dsn-status-color, #9FB0C4); font-family: var(--font-sans); font-size: 11px; display: inline-flex; align-items: center; gap: 3px; flex: 0 0 auto; }
        .dsn-history__icon-button { display: inline-flex; align-items: center; gap: 4px; min-height: 25px; padding: 0 7px; border: 1px solid var(--border-subtle, #1F2A37); border-radius: var(--radius-sm, 4px); background: transparent; color: var(--text-muted, #8A9DB2); font: inherit; font-size: 11px; cursor: pointer; }
        .dsn-history__icon-button:hover { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
        .dsn-history__controls { flex: 0 0 auto; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; padding: 6px var(--space-3, 12px); border-bottom: 1px solid var(--border-subtle, #1F2A37); background: var(--bg-surface-inset, #080C10); }
        .dsn-history__control-label { display: inline-flex; align-items: center; gap: 3px; color: var(--text-muted, #8A9DB2); font-size: 11px; }
        .dsn-history__replay-button { display: inline-flex; align-items: center; gap: 3px; min-height: 24px; padding: 0 6px; border: 1px solid var(--border-subtle, #1F2A37); border-radius: var(--radius-xs, 2px); background: transparent; color: var(--text-secondary, #9FB0C4); font: inherit; font-size: 11px; cursor: pointer; }
        .dsn-history__replay-button:hover:not(:disabled) { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
        .dsn-history__replay-button:disabled { opacity: 0.45; cursor: not-allowed; }
        .dsn-history__jump { display: inline-flex; align-items: center; gap: 3px; }
        .dsn-history__jump input { width: 62px; height: 24px; padding: 0 4px; border: 1px solid var(--border-control, #5A718F); border-radius: var(--radius-xs, 2px); background: var(--bg-surface, #111720); color: var(--text-primary, #E6EDF5); font-family: var(--font-mono); font-size: 11px; }
        .dsn-history__go { height: 24px; padding: 0 6px; border: 1px solid var(--border-control, #5A718F); border-radius: var(--radius-xs, 2px); background: transparent; color: var(--text-secondary, #9FB0C4); font: inherit; font-size: 11px; cursor: pointer; }
        .dsn-history__go:hover { background: var(--bg-hover, #1D2836); }
        .dsn-history__stream-wrap { position: relative; flex: 1 1 auto; min-height: 0; }
        .dsn-history__stream-loading { position: absolute; inset: 0; z-index: var(--z-sticky, 10); display: flex; align-items: center; justify-content: center; gap: 6px; background: color-mix(in srgb, var(--bg-surface, #111720) 82%, transparent); color: var(--text-muted, #8A9DB2); font-size: var(--text-xs, 0.75rem); }
        .dsn-history__replay-empty { flex: 1 1 auto; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; color: var(--text-muted, #8A9DB2); font-size: var(--text-sm, 0.8125rem); padding: 24px; text-align: center; }
        @keyframes dsn-history-spin { to { transform: rotate(360deg); } }
        @media (max-width: 1279px) {
          .dsn-history__body { grid-template-columns: minmax(390px, 1fr) minmax(420px, 1fr); }
          .dsn-history__table-head, .dsn-history__row { grid-template-columns: minmax(96px, 0.9fr) minmax(110px, 1fr) minmax(78px, 0.7fr) minmax(100px, 1.3fr) 58px 64px; }
          .dsn-history__cell--tokens { display: none; }
        }
        @media (max-width: 1023px) {
          .dsn-history__body { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(240px, 0.9fr) minmax(300px, 1.1fr); }
          .dsn-history__list-panel { border-right: 0; border-bottom: 1px solid var(--border-default, #2D3B4E); }
          .dsn-history__filters { gap: 4px; }
          .dsn-history__search { flex-basis: 100%; max-width: none; }
        }
        @media (prefers-reduced-motion: reduce) {
          .dsn-history__spin { animation: none !important; }
        }
      `}</style>

      <div className="dsn-history__filters" role="search" aria-label={t("history.filtersAria")}>
        <label className="dsn-history__search">
          <SearchIcon size={13} aria-hidden="true" />
          <input
            type="search"
            value={filters.query}
            onChange={(event) => updateFilter("query", event.target.value)}
            placeholder={t("history.searchPlaceholder")}
            aria-label={t("history.searchAria")}
          />
        </label>
        <select
          className="dsn-history__select"
          value={filters.status}
          onChange={(event) => updateFilter("status", event.target.value as HistoryStatusFilter)}
          aria-label={t("history.statusFilterAria")}
        >
          <option value="all">{t("history.allStatuses")}</option>
          {WORKER_STATUS_ORDER.map((status) => (
            <option key={status} value={status}>{t(`status.${status}`)}</option>
          ))}
        </select>
        <select
          className="dsn-history__select"
          value={filters.mode}
          onChange={(event) => updateFilter("mode", event.target.value as HistoryModeFilter)}
          aria-label={t("history.modeFilterAria")}
        >
          <option value="all">{t("history.allModes")}</option>
          <option value="batch">{t("mode.batch")}</option>
          <option value="sync">{t("mode.sync")}</option>
        </select>
        <select
          className="dsn-history__select"
          value={filters.timeRange}
          onChange={(event) => updateFilter("timeRange", event.target.value as HistoryTimeRange)}
          aria-label={t("history.timeFilterAria")}
        >
          <option value="all">{t("history.allTime")}</option>
          <option value="1h">{t("history.lastHour")}</option>
          <option value="24h">{t("history.last24Hours")}</option>
          <option value="7d">{t("history.last7Days")}</option>
        </select>
        <select
          className="dsn-history__select"
          value={filters.sort}
          onChange={(event) => updateFilter("sort", event.target.value as HistorySort)}
          aria-label={t("history.sortAria")}
        >
          <option value="newest">{t("history.newestFirst")}</option>
          <option value="oldest">{t("history.oldestFirst")}</option>
          <option value="duration">{t("history.longestDuration")}</option>
          <option value="tokens">{t("history.mostTokens")}</option>
        </select>
        <FilterIcon size={13} aria-hidden="true" style={{ color: TOKENS.textMuted }} />
        <span className="dsn-history__count">{t("history.count", { shown: filteredSessions.length, total: sessions.length })}</span>
      </div>

      <div className="dsn-history__body">
        <div className="dsn-history__list-panel">
          <div className="dsn-history__table" role="table" aria-label={t("history.tableAria")} aria-rowcount={filteredSessions.length + 1}>
            <div className="dsn-history__table-head" role="row">
              <div className="dsn-history__column" role="columnheader">{t("history.col.status")}</div>
              <div className="dsn-history__column" role="columnheader">{t("history.col.sessionId")}</div>
              <div className="dsn-history__column" role="columnheader">{t("history.col.modeBatch")}</div>
              <div className="dsn-history__column" role="columnheader">{t("history.col.cwdWorktree")}</div>
              <div className="dsn-history__column" role="columnheader" aria-sort={filters.sort === "oldest" ? "ascending" : filters.sort === "newest" ? "descending" : "none"}>{sortButton("oldest", t("history.col.started"))}</div>
              <div className="dsn-history__column" role="columnheader" aria-sort={sortAriaValue(filters.sort, "duration")}>{sortButton("duration", t("history.col.duration"))}</div>
              <div className="dsn-history__column dsn-history__cell--tokens" role="columnheader" aria-sort={sortAriaValue(filters.sort, "tokens")}>{sortButton("tokens", t("history.col.tokens"))}</div>
            </div>
            <div className="dsn-history__viewport" ref={listRef} onScroll={handleListScroll} role="rowgroup">
              <div className="dsn-history__rows" style={{ height: Math.max(filteredSessions.length * ROW_HEIGHT, listViewportHeight) }}>
                {visibleRows.map((session, index) => {
                  const absoluteIndex = startRow + index;
                  const isSelected = session.session_id === selectedSessionId;
                  const tokens = totalTokens(session);
                  const contextPercent = session.context_limit && session.context_limit > 0
                    ? (sessionContextUsed(session) / session.context_limit) * 100
                    : null;
                  return (
                    <div
                      key={session.session_id}
                      className={`dsn-history__row${isSelected ? " is-selected" : ""}`}
                      style={{ top: absoluteIndex * ROW_HEIGHT, height: ROW_HEIGHT }}
                      role="row"
                      tabIndex={0}
                      aria-selected={isSelected}
                      onClick={() => onSelectSession(session.session_id)}
                      onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                        if (event.target !== event.currentTarget) return;
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          onSelectSession(session.session_id);
                        }
                      }}
                    >
                      <div className="dsn-history__cell">
                        <span className="dsn-history__status" style={{ "--dsn-status-color": workerStatusColor(session.status) } as CSSProperties}>
                          <WorkerStatusIcon status={session.status} size={13} aria-hidden="true" />
                          <span className="dsn-history__status-text">{t(`status.${session.status}`)}</span>
                        </span>
                      </div>
                      <div className="dsn-history__cell dsn-history__id">
                        <span className="dsn-history__id-main" title={session.session_id}>{session.session_id}</span>
                        <span className="dsn-history__id-sub">{sessionWorkerId(session)}</span>
                      </div>
                      <div className="dsn-history__cell">
                        {session.mode === "sync" ? (
                          <span className="dsn-history__mode dsn-history__mode--sync"><SyncIcon size={9} aria-hidden="true" />{t("mode.sync")}</span>
                        ) : (
                          <span className="dsn-history__mode"><BatchIcon size={9} aria-hidden="true" />{session.batch_id ?? t("mode.batch")}</span>
                        )}
                      </div>
                      <div className="dsn-history__cell dsn-history__cwd">
                        <span className="dsn-history__cwd-main" title={session.cwd}>{session.cwd}</span>
                        <span className="dsn-history__cwd-sub">{session.worktree_branch ? `wt:${session.worktree_branch}` : session.workspace_key ?? ""}</span>
                      </div>
                      <div className="dsn-history__cell dsn-history__mono" title={formatStarted(session.started_at_ms, locale)}>{formatStarted(session.started_at_ms, locale)}</div>
                      <div className="dsn-history__cell dsn-history__mono">{formatDuration(session.duration_ms, locale)}</div>
                      <div className="dsn-history__cell dsn-history__tokens dsn-history__cell--tokens" title={t("history.totalTokens", { count: new Intl.NumberFormat(locale).format(tokens) })}>
                        <span>{formatCompactTokens(tokens)}</span>
                        {contextPercent !== null ? (
                          <small>{t("history.ctxPercent", { percent: contextPercent.toFixed(1) })}</small>
                        ) : (
                          <small>{t("history.ctxTokens", { count: formatCompactTokens(sessionContextUsed(session)) })}</small>
                        )}
                      </div>
                    </div>
                  );
                })}
                {filteredSessions.length === 0 && !loading ? (
                  <div className="dsn-history__empty">
                    <HistoryIcon size={24} aria-hidden="true" />
                    <div>{t("history.empty")}</div>
                  </div>
                ) : null}
                {loading ? (
                  <div className="dsn-history__loading">
                    <SpinnerIcon size={13} className="dsn-history__spin" aria-hidden="true" />
                    {t("history.loading")}
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        </div>

        <div className="dsn-history__replay">
          {selectedSession ? (
            <>
              <div className="dsn-history__replay-head">
                <span className="dsn-history__replay-title" title={selectedSession.session_id}>
                  <HistoryIcon size={13} aria-hidden="true" />
                  {selectedSession.label ?? selectedSession.session_id}
                </span>
                <span className="dsn-history__replay-status" style={{ "--dsn-status-color": workerStatusColor(selectedSession.status) } as CSSProperties}>
                  <WorkerStatusIcon status={selectedSession.status} size={12} aria-hidden="true" />
                  {t(`status.${selectedSession.status}`)}
                </span>
                <button type="button" className="dsn-history__icon-button" onClick={() => { void handleCopySessionId(); }}>
                  {copiedSessionId ? <CopiedIcon size={11} aria-hidden="true" /> : <CopyIcon size={11} aria-hidden="true" />}
                  {copiedSessionId ? t("history.copiedId") : t("history.copyId")}
                </button>
                <button type="button" className="dsn-history__icon-button" onClick={handleExport} disabled={events.length === 0}>
                  <DownloadIcon size={11} aria-hidden="true" />
                  {t("history.replay.exportJsonl")}
                </button>
              </div>
              <div className="dsn-history__controls">
                <label className="dsn-history__control-label">
                  {t("history.eventFilter")}
                  <select
                    className="dsn-history__select"
                    value={eventFilter}
                    onChange={(event) => setEventFilter(event.target.value as ReplayEventFilter)}
                    aria-label={t("history.eventFilter")}
                  >
                    <option value="all">{t("history.filter.all")}</option>
                    <option value="prompt">{t("history.filter.prompts")}</option>
                    <option value="thinking">{t("history.filter.thinking")}</option>
                    <option value="assistant">{t("history.filter.assistant")}</option>
                    <option value="tools">{t("history.filter.tools")}</option>
                    <option value="usage">{t("history.filter.usage")}</option>
                  </select>
                </label>
                <button type="button" className="dsn-history__replay-button" onClick={goToPrevTool} disabled={events.length === 0}>
                  <ChevronLeftIcon size={10} aria-hidden="true" />
                  {t("history.replay.prevTool")}
                </button>
                <button type="button" className="dsn-history__replay-button" onClick={goToNextError} disabled={events.length === 0}>
                  <ErrorIcon size={10} aria-hidden="true" />
                  {t("history.replay.nextError")}
                </button>
                <span className="dsn-history__jump">
                  <label className="dsn-history__control-label" htmlFor="dsn-history-jump">{t("history.replay.jumpSeq")}</label>
                  <input
                    id="dsn-history-jump"
                    type="number"
                    min={0}
                    value={jumpInput}
                    onChange={(event) => setJumpInput(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                      if (event.key === "Enter") {
                        event.preventDefault();
                        handleJumpInput();
                      }
                    }}
                    aria-label={t("history.jumpAria")}
                  />
                  <button type="button" className="dsn-history__go" onClick={handleJumpInput}>
                    <ArrowRightIcon size={10} aria-hidden="true" />
                    {t("history.replay.go")}
                  </button>
                </span>
              </div>
              <div className="dsn-history__stream-wrap">
                <SessionDetailStream
                  session={selectedSession}
                  events={filteredReplayEvents}
                  density={density}
                  readOnly
                  jumpToSeq={jumpRequest?.seq ?? null}
                  onJumpComplete={handleJumpComplete}
                  emptyMessage={t("history.emptyFilter")}
                />
                {eventsLoading ? (
                  <div className="dsn-history__stream-loading">
                    <SpinnerIcon size={14} className="dsn-history__spin" aria-hidden="true" />
                    {t("history.eventsLoading")}
                  </div>
                ) : null}
              </div>
            </>
          ) : (
            <div className="dsn-history__replay-empty">
              <ToolRunningIcon size={28} aria-hidden="true" />
              <span>{t("history.selectSession")}</span>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
