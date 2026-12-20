import {
  memo,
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
import { formatCompactTokens, formatDuration, useI18n } from "../i18n";
import {
  AUTO_CONTINUE_MAX_ROUNDS,
  DEFAULT_HISTORY_FILTERS,
  EXPORT_CHUNK_EVENTS,
  HISTORY_ROW_HEIGHT,
  buildExportChunks,
  computeVisibleRowWindow,
  eventDiagnosticSource,
  filterAndSortSessions,
  filterReplayEvents,
  findEventSeq,
  formatStarted,
  isErrorLifecycleEvent,
  lastEventSeq,
  sortAriaValue,
  summarizeDiagnostics,
  totalTokens,
  type ReplayEventFilter,
} from "./historyModel";
import {
  TOKENS,
  WORKER_STATUS_ORDER,
  sessionContextUsed,
  sessionWorkerId,
  workerStatusColor,
  type HistoryFilters,
  type HistoryModeFilter,
  type HistoryReplayProps,
  type HistorySort,
  type HistoryStatusFilter,
  type HistoryTimeRange,
  type SessionEvent,
} from "./types";

export type { HistoryReplayProps } from "./types";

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

export const HistoryReplay = memo(function HistoryReplay({
  sessions,
  selectedSessionId,
  events,
  density = "comfortable",
  loading = false,
  eventsLoading = false,
  hasMoreEvents = false,
  loadingOlderEvents = false,
  onLoadOlderEvents,
  maxContinuationRounds = AUTO_CONTINUE_MAX_ROUNDS,
  onSelectSession,
  className,
}: HistoryReplayProps) {
  const { t, locale } = useI18n();
  const [filters, setFilters] = useState<HistoryFilters>(DEFAULT_HISTORY_FILTERS);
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
    setCursorSeq(lastEventSeq(events));
    setJumpRequest(null);
    setEventFilter("all");
    setJumpInput("");
    setListScrollTop(0);
  }, [selectedSessionId]);

  const filteredSessions = useMemo(
    () => filterAndSortSessions(sessions, filters, deferredQuery, Date.now()),
    [sessions, deferredQuery, filters],
  );

  const { startRow, endRow } = computeVisibleRowWindow(
    filteredSessions.length,
    listScrollTop,
    listViewportHeight,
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

  const filteredReplayEvents = useMemo(
    () => filterReplayEvents(events, eventFilter),
    [events, eventFilter],
  );

  const findEvent = useCallback(
    (predicate: (event: SessionEvent) => boolean, direction: 1 | -1): number | null =>
      findEventSeq(events, cursorSeq, predicate, direction),
    [events, cursorSeq],
  );

  const jumpTo = (seq: number) => {
    if (!Number.isFinite(seq)) return;
    setCursorSeq(seq);
    setJumpRequest({ seq, nonce: Date.now() });
  };

  const goToPrevTool = () => {
    const seq = findEvent(
      (event) => event.kind === "tool_call" || event.kind === "tool_call_update",
      -1,
    );
    if (seq !== null) {
      if (eventFilter !== "all" && eventFilter !== "tools") setEventFilter("all");
      jumpTo(seq);
    }
  };

  const goToNextError = () => {
    // Structured classification only: never regex-match localized copy.
    const seq = findEvent(isErrorLifecycleEvent, 1);
    if (seq !== null) {
      if (eventFilter !== "all") setEventFilter("all");
      jumpTo(seq);
    }
  };

  const handleJumpInput = () => {
    if (jumpInput.trim() === "") return;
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
    const chunks = buildExportChunks(events, EXPORT_CHUNK_EVENTS);
    const blob = new Blob(chunks, { type: "application/x-ndjson" });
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

  const updateFilter = <K extends keyof HistoryFilters>(
    key: K,
    value: HistoryFilters[K],
  ) => {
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

  const selectedDiagnostics = useMemo(
    () => (selectedSession ? summarizeDiagnostics(selectedSession, t, maxContinuationRounds) : null),
    [selectedSession, t, maxContinuationRounds],
  );
  const diagnosticEvent = useMemo(() => {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const source = eventDiagnosticSource(events[index]);
      if (
        source.error_message ||
        source.error_code ||
        source.stderr_tail ||
        source.truncated_incomplete ||
        source.stop_reason ||
        (source.continuation_rounds ?? 0) > 0 ||
        source.auto_continue_active
      ) {
        return summarizeDiagnostics(source, t, maxContinuationRounds);
      }
    }
    return null;
  }, [events, t, maxContinuationRounds]);
  const hasSelectedDiagnostics =
    selectedDiagnostics !== null &&
    (selectedDiagnostics.truncatedIncomplete ||
      selectedDiagnostics.continuationRounds > 0 ||
      selectedDiagnostics.stopReasonLabel !== null ||
      selectedDiagnostics.errorSummary !== null ||
      selectedDiagnostics.stderrLabel !== null);
  const hasEventDiagnostics =
    diagnosticEvent !== null &&
    (diagnosticEvent.truncatedIncomplete ||
      diagnosticEvent.continuationRounds > 0 ||
      diagnosticEvent.stopReasonLabel !== null ||
      diagnosticEvent.errorSummary !== null ||
      diagnosticEvent.stderrLabel !== null);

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
        .dsn-history__badges { display: flex; align-items: center; gap: 3px; margin-top: 1px; overflow: hidden; }
        .dsn-history__badge { flex: 0 1 auto; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 0 4px; border: 1px solid var(--border-subtle, #1F2A37); border-radius: var(--radius-xs, 2px); color: var(--text-muted, #8A9DB2); font-size: 10px; line-height: 14px; }
        .dsn-history__badge--warn { color: var(--signal-amber, #FBBF24); border-color: var(--signal-amber-tint, #33240B); background: var(--signal-amber-tint, #33240B); }
        .dsn-history__badge--error { color: var(--signal-red-text, #FCA5A5); border-color: var(--signal-red-tint, #3B1219); background: var(--signal-red-tint, #3B1219); }
        .dsn-history__diag { flex: 0 0 auto; display: flex; align-items: center; gap: 5px; flex-wrap: wrap; padding: 5px var(--space-3, 12px); border-bottom: 1px solid var(--border-subtle, #1F2A37); background: var(--bg-surface-inset, #080C10); color: var(--text-secondary, #9FB0C4); font-size: 11px; }
        .dsn-history__diag-item { display: inline-flex; align-items: center; gap: 4px; min-width: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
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
              <div className="dsn-history__rows" style={{ height: Math.max(filteredSessions.length * HISTORY_ROW_HEIGHT, listViewportHeight) }}>
                {visibleRows.map((session, index) => {
                  const absoluteIndex = startRow + index;
                  const isSelected = session.session_id === selectedSessionId;
                  const tokens = totalTokens(session);
                  const contextPercent = session.context_limit && session.context_limit > 0
                    ? (sessionContextUsed(session) / session.context_limit) * 100
                    : null;
                  const rowDiagnostics = summarizeDiagnostics(session, t, maxContinuationRounds);
                  const hasDiagnostics =
                    rowDiagnostics.truncatedIncomplete ||
                    rowDiagnostics.continuationRounds > 0 ||
                    rowDiagnostics.errorSummary !== null;
                  return (
                    <div
                      key={session.session_id}
                      className={`dsn-history__row${isSelected ? " is-selected" : ""}`}
                      style={{ top: absoluteIndex * HISTORY_ROW_HEIGHT, height: HISTORY_ROW_HEIGHT }}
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
                        {hasDiagnostics ? (
                          <span className="dsn-history__badges">
                            {rowDiagnostics.truncatedIncomplete ? (
                              <span
                                className="dsn-history__badge dsn-history__badge--warn"
                                title={rowDiagnostics.truncatedHint ?? undefined}
                              >
                                {t("session.truncated_incomplete")}
                              </span>
                            ) : null}
                            {rowDiagnostics.continuationRounds > 0 ? (
                              <span
                                className="dsn-history__badge"
                                title={
                                  rowDiagnostics.continuationExhausted
                                    ? rowDiagnostics.continuationLabel ?? undefined
                                    : t("session.autoContinuingAria", {
                                        round: rowDiagnostics.continuationRounds,
                                        max: maxContinuationRounds,
                                      })
                                }
                              >
                                {rowDiagnostics.continuationLabel}
                              </span>
                            ) : null}
                            {rowDiagnostics.errorSummary ? (
                              <span
                                className="dsn-history__badge dsn-history__badge--error"
                                title={rowDiagnostics.errorSummary}
                              >
                                {rowDiagnostics.errorSummary}
                              </span>
                            ) : null}
                          </span>
                        ) : null}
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
              {hasSelectedDiagnostics || hasEventDiagnostics ? (
                <div className="dsn-history__diag" role="status">
                  {selectedDiagnostics?.truncatedIncomplete ? (
                    <span
                      className="dsn-history__badge dsn-history__badge--warn"
                      title={selectedDiagnostics.truncatedHint ?? undefined}
                    >
                      {t("session.truncated_incomplete")}
                    </span>
                  ) : null}
                  {selectedDiagnostics && selectedDiagnostics.continuationRounds > 0 ? (
                    <span className="dsn-history__diag-item">
                      {selectedDiagnostics.continuationLabel}
                    </span>
                  ) : null}
                  {selectedDiagnostics?.stopReasonLabel ? (
                    <span className="dsn-history__diag-item">
                      {t("session.stopReason")}: {selectedDiagnostics.stopReasonLabel}
                    </span>
                  ) : null}
                  {selectedDiagnostics?.errorSummary ? (
                    <span
                      className="dsn-history__badge dsn-history__badge--error"
                      title={selectedDiagnostics.errorSummary}
                    >
                      {selectedDiagnostics.errorSummary}
                    </span>
                  ) : null}
                  {selectedDiagnostics?.stderrLabel ? (
                    <span className="dsn-history__diag-item">
                      {selectedDiagnostics.stderrLabel}
                    </span>
                  ) : null}
                  {diagnosticEvent && !selectedDiagnostics?.errorSummary && diagnosticEvent.errorSummary ? (
                    <span
                      className="dsn-history__badge dsn-history__badge--error"
                      title={diagnosticEvent.errorSummary}
                    >
                      {diagnosticEvent.errorSummary}
                    </span>
                  ) : null}
                </div>
              ) : null}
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
                  hasMoreEvents={hasMoreEvents}
                  loadingOlderEvents={loadingOlderEvents}
                  onLoadOlderEvents={onLoadOlderEvents}
                  maxContinuationRounds={maxContinuationRounds}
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
});
