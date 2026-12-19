import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type UIEvent,
} from "react";
import {
  AgentIcon,
  BatchIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  CloseIcon,
  LockIcon,
  SearchIcon,
  SyncIcon,
  WorkerStatusIcon,
  WorkersIcon,
  WriteConflictShieldIcon,
} from "./Icons";
import {
  DENSITY_LANE_HEIGHT,
  TOKENS,
  WORKER_STATUS_ORDER,
  sessionContextUsed,
  sessionPromptText,
  sessionSummaryText,
  sessionToolName,
  sessionWorkerId,
  workerStatusColor,
  type BatchSummary,
  type ConflictGroup,
  type Density,
  type TopologyMetrics,
  type WorkerSession,
  type WorkerStatus,
} from "./types";
import {
  formatCompactTokens,
  formatDuration,
  formatShortBatchId,
  formatShortSessionId,
  translate,
  useI18n,
  type TranslationKey,
} from "../i18n";
import { useNexusStore } from "../store";

export interface TopologySwimlanesProps {
  sessions: readonly WorkerSession[];
  metrics: TopologyMetrics;
  density: Density;
  batches?: readonly BatchSummary[];
  conflicts?: readonly ConflictGroup[];
  selectedSessionId?: string | null;
  selectedSessionIds?: readonly string[];
  onSelectSession: (sessionId: string) => void;
  onSelectionChange?: (sessionIds: string[]) => void;
  onCancelBatch?: (batchId: string, sessionIds: string[]) => void | Promise<void>;
  onFilterStatus?: (status: WorkerStatus | "all") => void;
  conflictFilterActive?: boolean;
  onToggleConflictFilter?: () => void;
  className?: string;
  emptyMessage?: string;
}

interface BatchGroupView {
  batchId: string;
  sessions: WorkerSession[];
  total: number;
  finished: number;
  approvals: number;
  activeCount: number;
  hasWriteRisk: boolean;
}

type TreeRow =
  | {
      kind: "batch";
      key: string;
      offset: number;
      height: number;
      group: BatchGroupView;
      collapsed: boolean;
    }
  | {
      kind: "session";
      key: string;
      offset: number;
      height: number;
      session: WorkerSession;
      batchId: string | null;
      depth: 1 | 2;
      last: boolean;
    };

interface PendingCancel {
  batchId: string;
  sessions: WorkerSession[];
  source: "batch" | "selection";
}

const BATCH_HEIGHT = 36;
const ROOT_HEIGHT = 54;
const OVERSCAN_ROWS = 4;
const SUBAGENT_TOOL_NAMES = new Set([
  "subagent",
  "subagent_fork",
  "invoke_subagent",
]);

function terminalStatus(status: WorkerStatus): boolean {
  return status === "completed" || status === "error" || status === "cancelled";
}

function lastPathSegment(value: string): string {
  const trimmed = value.replace(/[\\/]+$/, "");
  if (!trimmed) return value;
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  if (parts.length === 0) return value;
  const tail = parts[parts.length - 1] ?? value;
  return parts.length > 1 ? `…/${tail}` : tail;
}

/** Full diagnostic text for an errored branch, most specific field first. */
function sessionErrorDetail(session: WorkerSession): string {
  if (session.status !== "error") return "";
  if (session.error_message && session.error_message.trim().length > 0) {
    return session.error_message;
  }
  if (session.error_code && session.error_code.trim().length > 0) {
    return session.error_code;
  }
  if (session.exit_reason && session.exit_reason.trim().length > 0) {
    return session.exit_reason;
  }
  return session.last_summary ?? "";
}

/** Concise single-line summary rendered inside the errored node card. */
function sessionErrorSummary(session: WorkerSession): string {
  const detail = sessionErrorDetail(session);
  if (!detail) return "";
  const line = detail.split(/\r?\n/).find((part) => part.trim().length > 0);
  return line ? line.trim() : "";
}



function contextTone(percentUsed: number): string {
  if (percentUsed >= 95) return TOKENS.signalRed;
  if (percentUsed >= 85) return TOKENS.signalAmber;
  return TOKENS.signalCyan;
}

function compareSessions(left: WorkerSession, right: WorkerSession): number {
  if (left.status === "queued" && right.status === "queued") {
    const leftRank = typeof left.queue_rank === "number"
      ? left.queue_rank
      : Number.POSITIVE_INFINITY;
    const rightRank = typeof right.queue_rank === "number"
      ? right.queue_rank
      : Number.POSITIVE_INFINITY;
    if (leftRank !== rightRank) return leftRank - rightRank;
  }
  if (left.started_at_ms !== right.started_at_ms) {
    return left.started_at_ms - right.started_at_ms;
  }
  return left.session_id.localeCompare(right.session_id);
}

function findFirstVisible(rows: readonly TreeRow[], y: number): number {
  let low = 0;
  let high = rows.length - 1;
  let result = rows.length;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const row = rows[mid];
    if (!row) break;
    if (row.offset + row.height >= y) {
      result = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  return Math.min(result, rows.length);
}

function findLastVisible(rows: readonly TreeRow[], y: number): number {
  let low = 0;
  let high = rows.length - 1;
  let result = -1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const row = rows[mid];
    if (!row) break;
    if (row.offset <= y) {
      result = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return result;
}

function isSubagentTool(tool: string | null): boolean {
  if (!tool) return false;
  if (SUBAGENT_TOOL_NAMES.has(tool)) return true;
  return tool.startsWith("subagent");
}

export function TopologySwimlanes({
  sessions,
  metrics,
  density,
  batches,
  conflicts,
  selectedSessionId,
  selectedSessionIds,
  onSelectSession,
  onSelectionChange,
  onCancelBatch,
  onFilterStatus,
  conflictFilterActive = false,
  onToggleConflictFilter,
  className,
  emptyMessage,
}: TopologySwimlanesProps) {
  const { t, locale } = useI18n();
  const {
    collapsedBatches,
    selectedSessionId: storeSelectedSessionId,
    filter: storeFilter,
    toggleBatchCollapsed,
    setBatchCollapsed,
    expandAllBatches,
    collapseAllBatches,
    ensureSessionVisible,
    resetFilter,
  } = useNexusStore();

  const listRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const scrollRaf = useRef<number | null>(null);
  const dialogTitleId = useId();

  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(420);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [internalSelected, setInternalSelected] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<WorkerStatus | "all">("all");
  const [internalConflictOnly, setInternalConflictOnly] = useState(false);
  const [pendingCancel, setPendingCancel] = useState<PendingCancel | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [dialogError, setDialogError] = useState(false);

  const laneHeight = DENSITY_LANE_HEIGHT[density];
  const activeSelectedId =
    selectedSessionId !== undefined ? selectedSessionId : storeSelectedSessionId;
  const selectedSet = useMemo(
    () => (selectedSessionIds !== undefined
      ? new Set(selectedSessionIds)
      : internalSelected),
    [selectedSessionIds, internalSelected],
  );
  const conflictOnly = conflictFilterActive || internalConflictOnly;

  const batchSummaryById = useMemo(
    () => new Map((batches ?? []).map((batch) => [batch.batch_id, batch])),
    [batches],
  );

  const conflictBySession = useMemo(() => {
    const map = new Map<string, "shared" | "write_risk">();
    for (const group of conflicts ?? []) {
      for (const sessionId of group.session_ids) {
        const current = map.get(sessionId);
        if (!current || group.severity === "write_risk") {
          map.set(sessionId, group.severity);
        }
      }
    }
    return map;
  }, [conflicts]);

  const searchIndexBySession = useMemo(() => {
    const map = new Map<string, string>();
    for (const session of sessions) {
      const conflict = session.conflict ?? conflictBySession.get(session.session_id) ?? "";
      const statusKey = `status.${session.status}` as TranslationKey;
      const shortStatusKey = `status.short.${session.status}` as TranslationKey;
      const modeKey: TranslationKey = session.mode === "sync" ? "mode.sync" : "mode.batch";
      map.set(
        session.session_id,
        [
          session.session_id,
          session.label ?? "",
          session.batch_id ?? "",
          session.cwd,
          session.workspace_key,
          session.worktree_path ?? "",
          session.worktree_branch ?? "",
          session.provider,
          session.model,
          session.prompt_preview,
          session.last_summary,
          session.active_tool ?? "",
          session.exit_reason ?? "",
          session.status,
          translate("en", statusKey),
          translate("zh-CN", statusKey),
          translate("en", shortStatusKey),
          translate("zh-CN", shortStatusKey),
          session.mode,
          translate("en", modeKey),
          translate("zh-CN", modeKey),
          conflict,
        ].join("\u0000").toLowerCase(),
      );
    }
    return map;
  }, [sessions, conflictBySession]);

  const normalizedQuery = query.trim().toLowerCase();
  const filterActive = normalizedQuery.length > 0 || statusFilter !== "all" || conflictOnly;
  const externalFilterActive =
    storeFilter.search.trim().length > 0 ||
    storeFilter.statuses.length > 0 ||
    storeFilter.conflictOnly ||
    storeFilter.mode !== "all" ||
    storeFilter.batchId !== null ||
    storeFilter.cwdPrefix.length > 0;

  const filteredSessions = useMemo(() => {
    return sessions.filter((session) => {
      if (statusFilter !== "all" && session.status !== statusFilter) return false;
      const conflict = session.conflict ?? conflictBySession.get(session.session_id);
      if (conflictOnly && conflict !== "write_risk") return false;
      if (!normalizedQuery) return true;
      return (searchIndexBySession.get(session.session_id) ?? "").includes(normalizedQuery);
    });
  }, [sessions, statusFilter, conflictOnly, normalizedQuery, searchIndexBySession]);

  const selectedSession = useMemo(
    () => activeSelectedId
      ? sessions.find((session) => session.session_id === activeSelectedId)
      : undefined,
    [sessions, activeSelectedId],
  );
  const selectedBatchId = selectedSession?.batch_id ?? null;
  const pathTone = selectedSession?.status === "awaiting-approval" ? "amber" : "cyan";
  const pathColor = pathTone === "amber"
    ? TOKENS.signalAmber
    : TOKENS.signalCyan;

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    const element = listRef.current;
    if (!element) return;
    const update = () => setViewportHeight(Math.max(120, element.clientHeight));
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    return () => {
      if (scrollRaf.current !== null) cancelAnimationFrame(scrollRaf.current);
    };
  }, []);

  useEffect(() => {
    if (!activeSelectedId) return;
    ensureSessionVisible(activeSelectedId);
  }, [activeSelectedId, ensureSessionVisible]);

  useEffect(() => {
    if (!filterActive && !externalFilterActive) return;
    for (const session of filteredSessions) {
      const batchId = session.batch_id;
      if (batchId && collapsedBatches[batchId] === true) {
        setBatchCollapsed(batchId, false);
      }
    }
  }, [
    filterActive,
    externalFilterActive,
    filteredSessions,
    collapsedBatches,
    setBatchCollapsed,
  ]);

  const { rows, groups, totalHeight } = useMemo(() => {
    const groupMap = new Map<string, WorkerSession[]>();
    const syncSessions: WorkerSession[] = [];
    for (const session of filteredSessions) {
      if (session.batch_id) {
        const group = groupMap.get(session.batch_id);
        if (group) group.push(session);
        else groupMap.set(session.batch_id, [session]);
      } else {
        syncSessions.push(session);
      }
    }

    const sortedBatchIds = [...groupMap.keys()].sort((leftId, rightId) => {
      const leftSummary = batchSummaryById.get(leftId);
      const rightSummary = batchSummaryById.get(rightId);
      const leftSessions = groupMap.get(leftId) ?? [];
      const rightSessions = groupMap.get(rightId) ?? [];
      const leftCreated = leftSummary?.created_at_ms ??
        Math.min(...leftSessions.map((session) => session.started_at_ms));
      const rightCreated = rightSummary?.created_at_ms ??
        Math.min(...rightSessions.map((session) => session.started_at_ms));
      if (leftCreated !== rightCreated) return rightCreated - leftCreated;
      return leftId.localeCompare(rightId);
    });

    const nextRows: TreeRow[] = [];
    const nextGroups: BatchGroupView[] = [];
    let offset = 0;

    for (const batchId of sortedBatchIds) {
      const groupSessions = [...(groupMap.get(batchId) ?? [])].sort(compareSessions);
      if (groupSessions.length === 0) continue;
      const summary = batchSummaryById.get(batchId);
      const terminalCount = groupSessions.filter((session) =>
        terminalStatus(session.status)
      ).length;
      const batchDone = groupSessions.reduce(
        (max, session) => Math.max(max, session.batch_done ?? 0),
        0,
      );
      const batchApprovals = groupSessions.reduce(
        (max, session) => Math.max(max, session.batch_approvals ?? 0),
        0,
      );
      const batchTotal = groupSessions.reduce(
        (max, session) => Math.max(max, session.batch_total ?? 0),
        0,
      );
      const group: BatchGroupView = {
        batchId,
        sessions: groupSessions,
        total: Math.max(groupSessions.length, batchTotal, summary?.total ?? 0),
        finished: Math.max(terminalCount, batchDone, summary?.completed ?? 0),
        approvals: Math.max(
          groupSessions.filter((session) => session.status === "awaiting-approval").length,
          batchApprovals,
          summary?.awaiting_approval ?? 0,
        ),
        activeCount: groupSessions.filter((session) => !terminalStatus(session.status)).length,
        hasWriteRisk: groupSessions.some((session) =>
          (session.conflict ?? conflictBySession.get(session.session_id)) === "write_risk"
        ),
      };
      const collapsed = collapsedBatches[batchId] === true;
      nextGroups.push(group);
      nextRows.push({
        kind: "batch",
        key: `batch:${batchId}`,
        offset,
        height: BATCH_HEIGHT,
        group,
        collapsed,
      });
      offset += BATCH_HEIGHT;

      if (!collapsed) {
        groupSessions.forEach((session, index) => {
          nextRows.push({
            kind: "session",
            key: `session:${session.session_id}:batch`,
            offset,
            height: laneHeight,
            session,
            batchId,
            depth: 2,
            last: index === groupSessions.length - 1,
          });
          offset += laneHeight;
        });
      }
    }

    const sortedSyncSessions = [...syncSessions].sort(compareSessions);
    sortedSyncSessions.forEach((session, index) => {
      nextRows.push({
        kind: "session",
        key: `session:${session.session_id}:sync`,
        offset,
        height: laneHeight,
        session,
        batchId: null,
        depth: 1,
        last: index === sortedSyncSessions.length - 1,
      });
      offset += laneHeight;
    });

    return { rows: nextRows, groups: nextGroups, totalHeight: offset };
  }, [
    filteredSessions,
    batchSummaryById,
    collapsedBatches,
    laneHeight,
    conflictBySession,
  ]);

  const batchIds = useMemo(() => groups.map((group) => group.batchId), [groups]);
  const allCollapsed = batchIds.length > 0 &&
    batchIds.every((batchId) => collapsedBatches[batchId] === true);

  const overscanPx = laneHeight * OVERSCAN_ROWS;
  const firstVisible = useMemo(
    () => findFirstVisible(rows, Math.max(0, scrollTop - overscanPx)),
    [rows, scrollTop, overscanPx],
  );
  const lastVisible = useMemo(
    () => findLastVisible(rows, scrollTop + viewportHeight + overscanPx),
    [rows, scrollTop, viewportHeight, overscanPx],
  );
  const visibleRows = rows.slice(
    Math.max(0, firstVisible - 2),
    Math.min(rows.length, lastVisible + 3),
  );

  const selectedRow = useMemo(() => {
    if (!activeSelectedId) return undefined;
    return rows.find(
      (entry) =>
        entry.kind === "session" &&
        entry.session.session_id === activeSelectedId,
    );
  }, [rows, activeSelectedId]);
  const selectedOffset = selectedRow?.offset ?? null;
  const selectedRowHeight = selectedRow?.height ?? laneHeight;

  const isOnSelectedPath = (row: TreeRow): boolean => {
    if (selectedOffset === null || row.offset >= selectedOffset) return false;
    if (row.kind === "batch") {
      return selectedBatchId !== null && row.group.batchId === selectedBatchId;
    }
    // Only the selected leaf and its parent batch form the active path. Every
    // unrelated batch/sync leaf above the selection must keep the neutral line.
    return row.session.session_id === activeSelectedId;
  };

  useEffect(() => {
    if (selectedOffset === null) return;
    const element = listRef.current;
    if (!element) return;
    const viewBottom = element.scrollTop + element.clientHeight;
    if (selectedOffset < element.scrollTop || selectedOffset + selectedRowHeight > viewBottom) {
      element.scrollTop = Math.max(0, selectedOffset - 8);
    }
  }, [selectedOffset, selectedRowHeight]);

  const handleScroll = (event: UIEvent<HTMLDivElement>) => {
    const element = event.currentTarget;
    if (scrollRaf.current !== null) return;
    scrollRaf.current = requestAnimationFrame(() => {
      scrollRaf.current = null;
      setScrollTop(element.scrollTop);
    });
  };

  const toggleSelected = (sessionId: string) => {
    const next = new Set(selectedSet);
    if (next.has(sessionId)) next.delete(sessionId);
    else next.add(sessionId);
    if (selectedSessionIds === undefined) setInternalSelected(next);
    onSelectionChange?.([...next]);
  };

  const clearSelection = () => {
    if (selectedSessionIds === undefined) setInternalSelected(new Set());
    onSelectionChange?.([]);
  };

  const toggleConflictFilter = () => {
    if (onToggleConflictFilter) {
      onToggleConflictFilter();
      setInternalConflictOnly(false);
    } else {
      setInternalConflictOnly((value) => !value);
    }
  };

  const applyStatusFilter = (status: WorkerStatus | "all") => {
    setStatusFilter(status);
    onFilterStatus?.(status);
  };

  const resetFilters = () => {
    setQuery("");
    setStatusFilter("all");
    setInternalConflictOnly(false);
    if (conflictFilterActive) onToggleConflictFilter?.();
    resetFilter();
    onFilterStatus?.("all");
  };

  const toggleAllBatches = () => {
    if (batchIds.length === 0) return;
    if (allCollapsed) expandAllBatches();
    else collapseAllBatches(batchIds);
  };

  const selectedWorkerSessions = useMemo(
    () => sessions.filter((session) => selectedSet.has(session.session_id)),
    [sessions, selectedSet],
  );
  const selectedBatchForCancel = useMemo(() => {
    if (selectedWorkerSessions.length < 2) return null;
    const batchId = selectedWorkerSessions[0]?.batch_id;
    if (!batchId) return null;
    return selectedWorkerSessions.every((session) => session.batch_id === batchId)
      ? batchId
      : null;
  }, [selectedWorkerSessions]);
  const canCancelSelected = selectedBatchForCancel !== null && Boolean(onCancelBatch);

  const openBatchCancel = (group: BatchGroupView) => {
    setDialogError(false);
    setPendingCancel({
      batchId: group.batchId,
      sessions: group.sessions.filter((session) => !terminalStatus(session.status)),
      source: "batch",
    });
  };

  const openSelectionCancel = () => {
    if (!selectedBatchForCancel) return;
    setDialogError(false);
    setPendingCancel({
      batchId: selectedBatchForCancel,
      sessions: selectedWorkerSessions,
      source: "selection",
    });
  };

  const closeDialog = () => {
    setPendingCancel(null);
    setDialogError(false);
  };

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (pendingCancel && !dialog.open) {
      try {
        dialog.showModal();
      } catch {
        /* Older WebKit builds may reject showModal on detached nodes. */
      }
    } else if (!pendingCancel && dialog.open) {
      dialog.close();
    }
  }, [pendingCancel]);

  const confirmCancel = async () => {
    if (!pendingCancel || !onCancelBatch) return;
    const target = pendingCancel;
    setCancelling(true);
    setDialogError(false);
    try {
      await onCancelBatch(
        target.batchId,
        target.sessions.map((session) => session.session_id),
      );
      setPendingCancel(null);
      clearSelection();
    } catch {
      setDialogError(true);
    } finally {
      setCancelling(false);
    }
  };

  const focusBatchRow = (batchId: string) => {
    const row = rows.find(
      (entry) => entry.kind === "batch" && entry.group.batchId === batchId,
    );
    if (row && listRef.current) {
      listRef.current.scrollTop = Math.max(0, row.offset - 8);
    }
    window.setTimeout(() => {
      const root = listRef.current;
      if (!root) return;
      const target = [...root.querySelectorAll<HTMLElement>("[data-batch-id]")]
        .find((element) => element.dataset.batchId === batchId);
      target?.focus();
    }, 0);
  };

  const isImeEvent = (event: ReactKeyboardEvent<HTMLElement>): boolean =>
    event.nativeEvent.isComposing ||
    event.keyCode === 229 ||
    event.key === "Process";

  const onRootKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || isImeEvent(event)) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      toggleAllBatches();
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      collapseAllBatches(batchIds);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      expandAllBatches();
    }
  };

  const onBatchKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
    group: BatchGroupView,
    collapsed: boolean,
  ) => {
    if (event.target !== event.currentTarget || isImeEvent(event)) return;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      event.stopPropagation();
      setBatchCollapsed(group.batchId, true);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      event.stopPropagation();
      if (collapsed) setBatchCollapsed(group.batchId, false);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      event.stopPropagation();
      toggleBatchCollapsed(group.batchId);
    }
  };

  const onLeafKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
    session: WorkerSession,
  ) => {
    if (event.target !== event.currentTarget || isImeEvent(event)) return;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      event.stopPropagation();
      if (!session.batch_id) return;
      setBatchCollapsed(session.batch_id, true);
      focusBatchRow(session.batch_id);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      event.stopPropagation();
      onSelectSession(session.session_id);
    }
  };

  const rootMetrics = t("tree.root.metrics", {
    running: metrics.running,
    max: Math.max(1, metrics.max_concurrency),
    queued: metrics.queued,
    rate: metrics.throughput_per_min.toFixed(1),
  });
  const rootToggleLabel = t(allCollapsed ? "tree.expandAll" : "tree.collapseAll");
  const selectedCount = selectedWorkerSessions.length;
  const cancelSelectionTitle = selectedBatchForCancel
    ? t("lanes.cancelSelectedTitle.valid", {
        batch: formatShortBatchId(selectedBatchForCancel),
      })
    : t("lanes.cancelSelectedTitle.invalid");

  return (
    <section
      className={`dsn-tree${className ? ` ${className}` : ""}`}
      data-density={density}
      aria-label={t("tree.aria")}
    >
      <style>{`
        .dsn-tree {
          display: flex;
          flex-direction: column;
          height: 100%;
          min-height: 0;
          background: var(--bg-surface, #111720);
          color: var(--text-primary, #E6EDF5);
          font-family: var(--font-sans);
        }
        .dsn-tree * { box-sizing: border-box; }
        .dsn-tree button, .dsn-tree input, .dsn-tree select { font: inherit; }
        .dsn-tree button:focus-visible, .dsn-tree input:focus-visible, .dsn-tree select:focus-visible, .dsn-tree [role="treeitem"]:focus-visible {
          outline: var(--focus-ring-width, 2px) solid var(--focus-ring, #38BDF8);
          outline-offset: -2px;
        }
        .dsn-tree__root {
          position: sticky;
          top: 0;
          z-index: 2;
          display: flex;
          align-items: center;
          gap: var(--space-2, 8px);
          flex: 0 0 54px;
          height: 54px;
          min-height: 54px;
          padding: 0 10px 0 22px;
          border-bottom: 1px solid var(--border-default, #2D3B4E);
          background: linear-gradient(180deg, var(--bg-surface, #111720), var(--bg-surface-inset, #080C10));
        }
        .dsn-tree__root::after {
          content: "";
          position: absolute;
          left: 10px;
          bottom: 0;
          width: 1px;
          height: 7px;
          background: var(--border-control, #5A718F);
          pointer-events: none;
        }
        .dsn-tree__root.is-active-path::after {
          width: 2px;
          background: var(--dsn-path-tone, var(--signal-cyan, #38BDF8));
        }
        .dsn-tree__root-icon {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: 30px;
          height: 30px;
          flex: 0 0 auto;
          border: 1px solid var(--border-subtle, #1F2A37);
          border-radius: var(--radius-xs, 2px);
          background: var(--bg-surface-elevated, #17202C);
          color: var(--signal-cyan, #38BDF8);
        }
        .dsn-tree__root-body { min-width: 0; flex: 1 1 auto; display: flex; flex-direction: column; gap: 1px; }
        .dsn-tree__root-line { display: flex; align-items: center; gap: 7px; min-width: 0; }
        .dsn-tree__root-title { color: var(--text-primary, #E6EDF5); font-size: 13px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .dsn-tree__root-dot { width: 6px; height: 6px; flex: 0 0 auto; border-radius: 50%; background: var(--dsn-root-tone, #34D399); }
        .dsn-tree__root-bridge { color: var(--text-muted, #8A9DB2); font-family: var(--font-mono); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .dsn-tree__root-metrics { color: var(--text-secondary, #9FB0C4); font-family: var(--font-mono); font-size: 11px; line-height: 1.3; font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .dsn-tree__root-toggle {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          flex: 0 0 auto;
          min-height: 26px;
          padding: 0 8px;
          border: 1px solid var(--border-subtle, #1F2A37);
          border-radius: var(--radius-xs, 2px);
          background: transparent;
          color: var(--text-muted, #8A9DB2);
          font-size: 11px;
          white-space: nowrap;
          cursor: pointer;
        }
        .dsn-tree__root-toggle:hover { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
        .dsn-tree__toolbar {
          display: flex;
          align-items: center;
          gap: 6px;
          flex: 0 0 auto;
          flex-wrap: wrap;
          padding: 6px 10px;
          border-bottom: 1px solid var(--border-subtle, #1F2A37);
          background: var(--bg-surface, #111720);
        }
        .dsn-tree__search {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          flex: 1 1 190px;
          min-width: 150px;
          height: 26px;
          padding: 0 7px;
          border: 1px solid var(--border-control, #5A718F);
          border-radius: var(--radius-xs, 2px);
          background: var(--bg-surface-inset, #080C10);
          color: var(--text-muted, #8A9DB2);
        }
        .dsn-tree__search input { flex: 1 1 auto; min-width: 0; height: 100%; padding: 0; border: 0; outline: 0; background: transparent; color: var(--text-primary, #E6EDF5); font-size: 12px; }
        .dsn-tree__search input::placeholder { color: var(--text-muted, #8A9DB2); }
        .dsn-tree__select {
          height: 26px;
          flex: 0 0 auto;
          padding: 0 6px;
          border: 1px solid var(--border-subtle, #1F2A37);
          border-radius: var(--radius-xs, 2px);
          background: var(--bg-surface-inset, #080C10);
          color: var(--text-secondary, #9FB0C4);
          font-size: 11px;
          cursor: pointer;
        }
        .dsn-tree__toolbar-button {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          flex: 0 0 auto;
          height: 26px;
          padding: 0 8px;
          border: 1px solid var(--border-subtle, #1F2A37);
          border-radius: var(--radius-xs, 2px);
          background: transparent;
          color: var(--text-muted, #8A9DB2);
          font-size: 11px;
          white-space: nowrap;
          cursor: pointer;
        }
        .dsn-tree__toolbar-button:hover { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
        .dsn-tree__toolbar-button[aria-pressed="true"] { border-color: var(--signal-orange, #FB923C); background: var(--signal-orange-tint, #361E0D); color: var(--signal-orange, #FB923C); }
        .dsn-tree__toolbar-button--danger { border-color: var(--border-default, #2D3B4E); color: var(--text-secondary, #9FB0C4); }
        .dsn-tree__toolbar-button--danger:hover:not(:disabled) { border-color: var(--signal-red, #F87171); color: var(--signal-red, #F87171); background: var(--signal-red-tint, #3B1219); }
        .dsn-tree__toolbar-button:disabled { opacity: 0.45; cursor: not-allowed; }
        .dsn-tree__count { flex: 0 0 auto; margin-left: auto; color: var(--text-muted, #8A9DB2); font-family: var(--font-mono); font-size: 11px; font-variant-numeric: tabular-nums; white-space: nowrap; }
        .dsn-tree__viewport {
          position: relative;
          flex: 1 1 auto;
          min-height: 0;
          overflow: auto;
          overscroll-behavior: contain;
          scrollbar-color: var(--border-control, #5A718F) transparent;
          scrollbar-width: thin;
        }
        .dsn-tree__viewport:focus-visible { outline: var(--focus-ring-width, 2px) solid var(--focus-ring, #38BDF8); outline-offset: -2px; }
        .dsn-tree__spacer { position: relative; width: 100%; min-width: 0; }
        .dsn-tree__batch, .dsn-tree__leaf { position: absolute; left: 0; right: 0; }
        .dsn-tree__batch::before,
        .dsn-tree__leaf::before {
          content: "";
          position: absolute;
          top: 0;
          bottom: 0;
          width: 1px;
          background: var(--border-control, #5A718F);
          pointer-events: none;
        }
        .dsn-tree__batch::after,
        .dsn-tree__leaf::after {
          content: "";
          position: absolute;
          height: 1px;
          background: var(--border-control, #5A718F);
          pointer-events: none;
        }
        .dsn-tree__batch::before { left: 10px; }
        .dsn-tree__batch::after { left: 10px; top: 18px; width: 8px; }
        .dsn-tree__leaf--batch::before { left: 18px; }
        .dsn-tree__leaf--batch::after { left: 18px; top: 50%; width: 20px; }
        .dsn-tree__leaf--sync::before { left: 10px; }
        .dsn-tree__leaf--sync::after { left: 10px; top: 50%; width: 8px; }
        .dsn-tree__leaf[data-last="true"]::before { height: 50%; bottom: auto; }
        .dsn-tree__batch.is-active-path::before,
        .dsn-tree__leaf.is-active-path::before { width: 2px; background: var(--signal-cyan, #38BDF8); }
        .dsn-tree__batch.is-active-path::after,
        .dsn-tree__leaf.is-active-path::after { height: 2px; background: var(--signal-cyan, #38BDF8); }
        .dsn-tree__batch.is-active-path::after { top: 17px; }
        .dsn-tree__leaf.is-active-path::after { top: calc(50% - 1px); }
        .dsn-tree__batch.is-active-path[data-path-tone="amber"]::before,
        .dsn-tree__batch.is-active-path[data-path-tone="amber"]::after,
        .dsn-tree__leaf.is-active-path[data-path-tone="amber"]::before,
        .dsn-tree__leaf.is-active-path[data-path-tone="amber"]::after { background: var(--signal-amber, #FBBF24); }
        .dsn-tree__batch[data-path-trunk="true"]::before,
        .dsn-tree__leaf[data-path-trunk="true"]::before { width: 2px; background: var(--signal-cyan, #38BDF8); }
        .dsn-tree__batch[data-path-trunk="true"][data-path-tone="amber"]::before,
        .dsn-tree__leaf[data-path-trunk="true"][data-path-tone="amber"]::before { background: var(--signal-amber, #FBBF24); }
        .dsn-tree__batch {
          display: flex;
          align-items: center;
          gap: 6px;
          padding: 0 10px 0 18px;
          border-bottom: 1px solid var(--border-subtle, #1F2A37);
          background: var(--bg-surface, #111720);
          color: var(--text-secondary, #9FB0C4);
          cursor: pointer;
          overflow: hidden;
        }
        .dsn-tree__batch:hover { background: var(--bg-hover, #1D2836); }
        .dsn-tree__batch.is-active-path { background: var(--bg-surface-elevated, #17202C); }
        .dsn-tree__chevron {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: 16px;
          height: 20px;
          flex: 0 0 auto;
          padding: 0;
          border: 0;
          border-radius: var(--radius-xs, 2px);
          background: transparent;
          color: var(--text-muted, #8A9DB2);
          cursor: pointer;
        }
        .dsn-tree__chevron:hover { background: var(--bg-surface-inset, #080C10); color: var(--text-primary, #E6EDF5); }
        .dsn-tree__batch-icon { display: inline-flex; flex: 0 0 auto; color: var(--signal-cyan-text, #7DD3FC); }
        .dsn-tree__batch-title { color: var(--text-primary, #E6EDF5); font-family: var(--font-mono); font-size: 11px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .dsn-tree__batch-progress { color: var(--text-muted, #8A9DB2); font-family: var(--font-mono); font-size: 11px; font-variant-numeric: tabular-nums; white-space: nowrap; }
        .dsn-tree__batch-approval {
          display: inline-flex;
          align-items: center;
          gap: 3px;
          padding: 0 5px;
          border: 1px solid var(--signal-amber, #FBBF24);
          border-radius: var(--radius-xs, 2px);
          background: var(--signal-amber-tint, #33240B);
          color: var(--signal-amber, #FBBF24);
          font-family: var(--font-mono);
          font-size: 11px;
          font-weight: 600;
          font-variant-numeric: tabular-nums;
          white-space: nowrap;
        }
        .dsn-tree__batch-write { display: inline-flex; flex: 0 0 auto; color: var(--signal-orange, #FB923C); }
        .dsn-tree__batch-cancel {
          display: inline-flex;
          align-items: center;
          gap: 3px;
          margin-left: auto;
          min-height: 22px;
          padding: 0 6px;
          border: 1px solid var(--border-subtle, #1F2A37);
          border-radius: var(--radius-xs, 2px);
          background: transparent;
          color: var(--text-muted, #8A9DB2);
          font-size: 11px;
          white-space: nowrap;
          cursor: pointer;
        }
        .dsn-tree__batch-cancel:hover { border-color: var(--signal-red, #F87171); background: var(--signal-red-tint, #3B1219); color: var(--signal-red, #F87171); }
        .dsn-tree__leaf {
          display: flex;
          align-items: center;
          gap: 6px;
          padding: 0 10px 0 38px;
          border-bottom: 1px solid var(--border-subtle, #1F2A37);
          background: var(--bg-surface, #111720);
          cursor: pointer;
          overflow: hidden;
        }
        .dsn-tree__leaf--sync { padding-left: 18px; }
        .dsn-tree__leaf:hover { background: var(--bg-hover, #1D2836); }
        .dsn-tree__leaf.is-selected { background: var(--bg-surface-elevated, #17202C); box-shadow: inset 0 0 0 1px var(--border-control, #5A718F); }
        .dsn-tree__leaf-select { display: inline-flex; align-items: center; justify-content: center; flex: 0 0 16px; }
        .dsn-tree__leaf-select input { width: 16px; height: 16px; margin: 0; accent-color: var(--signal-cyan, #38BDF8); cursor: pointer; }
        .dsn-tree__card { display: flex; flex-direction: column; justify-content: center; gap: 2px; flex: 1 1 auto; min-width: 0; height: 100%; padding: 2px 6px 2px 2px; }
        .dsn-tree__row1, .dsn-tree__row2 { display: flex; align-items: center; gap: 6px; min-width: 0; }
        .dsn-tree__row1 { height: 18px; }
        .dsn-tree__row2 { height: 16px; }
        .dsn-tree__leaf--compact .dsn-tree__card { gap: 1px; }
        .dsn-tree__leaf--compact .dsn-tree__row1 { height: 17px; }
        .dsn-tree__leaf--compact .dsn-tree__row2 { height: 14px; }
        .dsn-tree__status-icon { display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto; }
        .dsn-tree__id {
          flex: 1 1 auto;
          min-width: 0;
          color: var(--text-primary, #E6EDF5);
          font-family: var(--font-mono);
          font-size: 12px;
          font-weight: 600;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .dsn-tree__leaf--compact .dsn-tree__id { font-size: 11px; }
        .dsn-tree__badge {
          display: inline-flex;
          align-items: center;
          gap: 3px;
          flex: 0 0 auto;
          padding: 0 4px;
          border: 1px solid var(--border-subtle, #1F2A37);
          border-radius: var(--radius-xs, 2px);
          color: var(--text-muted, #8A9DB2);
          font-family: var(--font-mono);
          font-size: 11px;
          line-height: 15px;
          white-space: nowrap;
        }
        .dsn-tree__badge--sync { border-color: var(--signal-cyan-tint, #0C2538); background: var(--signal-cyan-tint, #0C2538); color: var(--signal-cyan-text, #7DD3FC); }
        .dsn-tree__badge--queue { color: var(--signal-queued, #9FB0C4); }
        .dsn-tree__status-badge {
          flex: 0 0 auto;
          padding: 0 5px;
          border: 1px solid transparent;
          border-radius: var(--radius-xs, 2px);
          color: var(--dsn-status-color, #9FB0C4);
          font-family: var(--font-mono);
          font-size: 11px;
          font-weight: 600;
          line-height: 16px;
          white-space: nowrap;
        }
        button.dsn-tree__status-badge { background: transparent; cursor: pointer; }
        button.dsn-tree__status-badge:hover { border-color: var(--border-default, #2D3B4E); background: var(--bg-surface-inset, #080C10); }
        .dsn-tree__duration { flex: 0 0 auto; color: var(--text-secondary, #9FB0C4); font-family: var(--font-mono); font-size: 11px; font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
        .dsn-tree__row-spacer { flex: 1 1 auto; min-width: 0; }
        .dsn-tree__work { display: flex; align-items: center; gap: 5px; flex: 1 1 auto; min-width: 0; padding-left: 21px; }
        .dsn-tree__leaf--sync .dsn-tree__work { padding-left: 21px; }
        .dsn-tree__cwd { min-width: 0; color: var(--text-secondary, #9FB0C4); font-family: var(--font-mono); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .dsn-tree__activity { min-width: 0; color: var(--text-muted, #8A9DB2); font-family: var(--font-mono); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .dsn-tree__activity--tool { color: var(--signal-teal, #2DD4BF); }
        .dsn-tree__activity--waiting { color: var(--signal-queued, #9FB0C4); }
        .dsn-tree__activity--error { color: var(--signal-red-text, #FCA5A5); }
        .dsn-tree__chip {
          display: inline-flex;
          align-items: center;
          gap: 3px;
          flex: 0 0 auto;
          padding: 0 4px;
          border: 1px solid var(--border-subtle, #1F2A37);
          border-radius: var(--radius-xs, 2px);
          color: var(--text-muted, #8A9DB2);
          font-family: var(--font-mono);
          font-size: 11px;
          line-height: 15px;
          white-space: nowrap;
        }
        .dsn-tree__chip--approval { border-color: var(--signal-amber, #FBBF24); background: var(--signal-amber-tint, #33240B); color: var(--signal-amber, #FBBF24); font-weight: 600; }
        .dsn-tree__chip--write { border-color: var(--signal-orange, #FB923C); background: var(--signal-orange-tint, #361E0D); color: var(--signal-orange, #FB923C); }
        button.dsn-tree__chip--write { cursor: pointer; }
        button.dsn-tree__chip--write:hover { border-color: var(--signal-red, #F87171); color: var(--signal-red, #F87171); }
        .dsn-tree__chip--shared { color: var(--text-secondary, #9FB0C4); }
        .dsn-tree__chip--readonly { color: var(--text-muted, #8A9DB2); }
        .dsn-tree__chip--subagent { border-color: var(--signal-teal-tint, #0B2A2B); background: var(--signal-teal-tint, #0B2A2B); color: var(--signal-teal, #2DD4BF); }
        .dsn-tree__context { display: inline-flex; align-items: center; gap: 4px; flex: 0 0 auto; color: var(--text-muted, #8A9DB2); font-family: var(--font-mono); font-size: 11px; font-variant-numeric: tabular-nums; white-space: nowrap; }
        .dsn-tree__context-bar { display: inline-block; width: 22px; height: 4px; overflow: hidden; border-radius: 1px; background: var(--bg-surface-inset, #080C10); }
        .dsn-tree__context-fill { display: block; height: 100%; border-radius: 1px; background: var(--dsn-context-tone, #38BDF8); }
        .dsn-tree__empty {
          position: absolute;
          inset: 0;
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          gap: 8px;
          padding: 24px;
          color: var(--text-muted, #8A9DB2);
          font-size: 12px;
          text-align: center;
        }
        .dsn-tree__empty-icon { color: var(--border-control, #5A718F); }
        .dsn-tree__dialog {
          width: min(440px, calc(100vw - 32px));
          padding: 0;
          border: 1px solid var(--border-control, #5A718F);
          border-radius: var(--radius-md, 6px);
          background: var(--bg-surface-elevated, #17202C);
          color: var(--text-primary, #E6EDF5);
          box-shadow: 0 20px 60px rgba(0, 0, 0, 0.45);
        }
        .dsn-tree__dialog::backdrop { background: var(--bg-backdrop, rgba(8, 12, 16, 0.72)); }
        .dsn-tree__dialog-inner { display: flex; flex-direction: column; gap: 10px; padding: 16px; font-family: var(--font-sans); }
        .dsn-tree__dialog-head { display: flex; align-items: flex-start; gap: 8px; }
        .dsn-tree__dialog-title { margin: 0; flex: 1 1 auto; font-size: 14px; font-weight: 600; line-height: 1.4; }
        .dsn-tree__dialog-close { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; flex: 0 0 auto; border: 1px solid transparent; border-radius: var(--radius-xs, 2px); background: transparent; color: var(--text-muted, #8A9DB2); cursor: pointer; }
        .dsn-tree__dialog-close:hover { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
        .dsn-tree__dialog-subtitle { margin: 0; color: var(--text-secondary, #9FB0C4); font-size: 12px; line-height: 1.6; }
        .dsn-tree__dialog-list { display: flex; flex-direction: column; gap: 4px; max-height: 180px; margin: 0; padding: 8px; overflow: auto; border: 1px solid var(--border-subtle, #1F2A37); border-radius: var(--radius-xs, 2px); background: var(--bg-surface-inset, #080C10); list-style: none; }
        .dsn-tree__dialog-list li { color: var(--text-secondary, #9FB0C4); font-family: var(--font-mono); font-size: 11px; line-height: 1.5; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .dsn-tree__dialog-error { margin: 0; color: var(--signal-red-text, #FCA5A5); font-size: 12px; line-height: 1.5; }
        .dsn-tree__dialog-actions { display: flex; justify-content: flex-end; gap: 8px; }
        .dsn-tree__dialog-button { min-height: 28px; padding: 0 10px; border: 1px solid var(--border-control, #5A718F); border-radius: var(--radius-sm, 4px); background: transparent; color: var(--text-secondary, #9FB0C4); font-size: 12px; white-space: nowrap; cursor: pointer; }
        .dsn-tree__dialog-button:hover:not(:disabled) { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
        .dsn-tree__dialog-button--danger { border-color: var(--action-danger-bg, #B91C1C); background: var(--action-danger-bg, #B91C1C); color: #FFFFFF; }
        .dsn-tree__dialog-button--danger:hover:not(:disabled) { background: var(--action-danger-hover, #DC2626); border-color: var(--action-danger-hover, #DC2626); }
        .dsn-tree__dialog-button:disabled { opacity: 0.55; cursor: not-allowed; }
        @media (max-width: 1279px) {
          .dsn-tree__root-bridge { max-width: 210px; }
          .dsn-tree__count { display: none; }
        }
        @media (max-width: 1023px) {
          .dsn-tree__toolbar { gap: 4px; }
          .dsn-tree__batch-progress { display: none; }
          .dsn-tree__batch-cancel { padding: 0 4px; }
        }
        @media (prefers-reduced-motion: reduce) {
          .dsn-tree * { scroll-behavior: auto; }
        }
      `}</style>

      <div className="dsn-tree__toolbar">
        <label className="dsn-tree__search">
          <SearchIcon size={12} aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t("lanes.searchPlaceholder")}
            aria-label={t("lanes.searchAria")}
          />
        </label>
        <select
          className="dsn-tree__select"
          value={statusFilter}
          aria-label={t("lanes.filterLabel")}
          onChange={(event) =>
            applyStatusFilter(event.target.value as WorkerStatus | "all")}
        >
          <option value="all">{t("lanes.allStatuses")}</option>
          {WORKER_STATUS_ORDER.map((status) => (
            <option value={status} key={status}>
              {t(`status.${status}` as TranslationKey)}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="dsn-tree__toolbar-button"
          aria-pressed={conflictOnly}
          onClick={toggleConflictFilter}
          title={t("lanes.conflictFilterTitle")}
        >
          <WriteConflictShieldIcon size={11} aria-hidden="true" />
          {t("lanes.conflictsOnly")}
        </button>
        <button
          type="button"
          className="dsn-tree__toolbar-button"
          onClick={resetFilters}
          title={t("action.reset")}
        >
          {t("action.reset")}
        </button>
        <button
          type="button"
          className="dsn-tree__toolbar-button dsn-tree__toolbar-button--danger"
          onClick={openSelectionCancel}
          disabled={!canCancelSelected}
          title={cancelSelectionTitle}
          aria-label={cancelSelectionTitle}
        >
          {t("lanes.cancelSelected", { count: selectedCount })}
        </button>
        <span className="dsn-tree__count">
          {t("tree.workersSummary", {
            total: filteredSessions.length,
            running: filteredSessions.filter((session) => session.status === "thinking" || session.status === "tool-running" || session.status === "awaiting-approval").length,
            queued: filteredSessions.filter((session) => session.status === "queued").length,
          })}
        </span>
      </div>

      <div
        className="dsn-tree__viewport"
        ref={listRef}
        onScroll={handleScroll}
        role="tree"
        aria-multiselectable="true"
        aria-label={t("tree.aria")}
        tabIndex={0}
      >
        <div
          className={`dsn-tree__root${activeSelectedId ? " is-active-path" : ""}`}
          role="treeitem"
          aria-level={1}
          aria-expanded={batchIds.length > 0 ? !allCollapsed : undefined}
          tabIndex={0}
          style={{ "--dsn-path-tone": pathColor } as CSSProperties}
          onKeyDown={onRootKeyDown}
        >
          <span className="dsn-tree__root-icon"><AgentIcon size={18} aria-hidden="true" /></span>
          <div className="dsn-tree__root-body">
            <div className="dsn-tree__root-line">
              <span
                className="dsn-tree__root-dot"
                aria-hidden="true"
                style={{ "--dsn-root-tone": metrics.gateway.status === "healthy" ? TOKENS.signalJade : metrics.gateway.status === "offline" ? TOKENS.signalRed : TOKENS.signalAmber } as CSSProperties}
              />
              <span className="dsn-tree__root-title">{t("tree.root.title")}</span>
              <span className="dsn-tree__root-bridge" title={t("tree.root.bridge")}>{t("tree.root.bridge")}</span>
            </div>
            <div className="dsn-tree__root-metrics">{rootMetrics}</div>
          </div>
          {batchIds.length > 0 ? (
            <button
              type="button"
              className="dsn-tree__root-toggle"
              onClick={toggleAllBatches}
              aria-label={rootToggleLabel}
              title={rootToggleLabel}
            >
              {allCollapsed
                ? <ChevronDownIcon size={11} aria-hidden="true" />
                : <ChevronUpIcon size={11} aria-hidden="true" />}
              {rootToggleLabel}
            </button>
          ) : null}
        </div>
        <div
          className="dsn-tree__spacer"
          role="group"
          aria-label={t("tree.viewportAria")}
          style={{ height: Math.max(totalHeight, Math.max(120, viewportHeight - ROOT_HEIGHT)) }}
        >
          {visibleRows.map((row) => {
            if (row.kind === "batch") {
              const group = row.group;
              const isActivePath = selectedBatchId === group.batchId;
              const shortBatchId = formatShortBatchId(group.batchId);
              const cancelAria = t(
                group.activeCount === 1
                  ? "tree.batch.cancelAria.one"
                  : "tree.batch.cancelAria.other",
                { batch: shortBatchId, count: group.activeCount },
              );
              return (
                <div
                  key={row.key}
                  className={`dsn-tree__batch${isActivePath ? " is-active-path" : ""}`}
                  style={{ top: row.offset, height: row.height }}
                  role="treeitem"
                  aria-level={2}
                  aria-expanded={!row.collapsed}
                  data-batch-id={group.batchId}
                  data-path-tone={pathTone}
                  data-path-trunk={isOnSelectedPath(row) ? "true" : undefined}
                  tabIndex={0}
                  onClick={() => toggleBatchCollapsed(group.batchId)}
                  onKeyDown={(event) => onBatchKeyDown(event, group, row.collapsed)}
                >
                  <button
                    type="button"
                    className="dsn-tree__chevron"
                    onClick={(event) => {
                      event.stopPropagation();
                      toggleBatchCollapsed(group.batchId);
                    }}
                    aria-label={t(
                      row.collapsed
                        ? "tree.batch.expandAria"
                        : "tree.batch.collapseAria",
                      { batch: shortBatchId },
                    )}
                    title={t(
                      row.collapsed
                        ? "tree.batch.expandAria"
                        : "tree.batch.collapseAria",
                      { batch: shortBatchId },
                    )}
                  >
                    {row.collapsed
                      ? <ChevronRightIcon size={12} aria-hidden="true" />
                      : <ChevronDownIcon size={12} aria-hidden="true" />}
                  </button>
                  <span className="dsn-tree__batch-icon"><BatchIcon size={12} aria-hidden="true" /></span>
                  <span className="dsn-tree__batch-title">{t("tree.batch.title", { batch: shortBatchId })}</span>
                  <span className="dsn-tree__batch-progress">
                    {t("tree.batch.progress", {
                      done: group.finished,
                      total: group.total,
                    })}
                  </span>
                  {group.approvals > 0 ? (
                    <span
                      className="dsn-tree__batch-approval"
                      title={t("tree.batch.approvals", { count: group.approvals })}
                      aria-label={t("tree.batch.approvals", { count: group.approvals })}
                    >
                      ◆ {group.approvals}
                    </span>
                  ) : null}
                  {group.hasWriteRisk ? (
                    <span
                      className="dsn-tree__batch-write"
                      title={t("conflict.writeRisk")}
                      aria-label={t("conflict.writeRisk")}
                      role="img"
                    >
                      <WriteConflictShieldIcon size={11} aria-hidden="true" />
                    </span>
                  ) : null}
                  {onCancelBatch && group.activeCount > 0 ? (
                    <button
                      type="button"
                      className="dsn-tree__batch-cancel"
                      onClick={(event) => {
                        event.stopPropagation();
                        openBatchCancel(group);
                      }}
                      aria-label={cancelAria}
                      title={cancelAria}
                    >
                      {t("action.cancelBatch")}
                    </button>
                  ) : null}
                </div>
              );
            }

            const session = row.session;
            const isSelected = activeSelectedId === session.session_id;
            const isChecked = selectedSet.has(session.session_id);
            const statusKey = `status.${session.status}` as TranslationKey;
            const statusLabel = t(statusKey);
            const modeLabel = session.mode === "sync"
              ? t("mode.sync")
              : t("tree.batch.title", {
                  batch: session.batch_id ? formatShortBatchId(session.batch_id) : "—",
                });
            const contextLimit = session.context_limit ?? 0;
            const contextUsed = sessionContextUsed(session);
            const contextPercent = contextLimit > 0
              ? Math.min(100, (contextUsed / contextLimit) * 100)
              : 0;
            const startedAt = session.started_at_ms;
            const duration = session.duration_ms ??
              (terminalStatus(session.status) ? undefined : nowMs - startedAt);
            const conflict = session.conflict ??
              conflictBySession.get(session.session_id) ??
              null;
            const activeTool = sessionToolName(session);
            const subagentHint = isSubagentTool(activeTool);
            const displayId = session.label?.trim() || formatShortSessionId(session.session_id);
            const summaryText = sessionSummaryText(session);
            const promptText = sessionPromptText(session) || session.prompt_preview;
            const errorDetail = sessionErrorDetail(session);
            const errorSummary = sessionErrorSummary(session);
            const activityText = errorSummary
              ? t("tree.errorSummary", { message: errorSummary })
              : activeTool
                ? t("tree.toolLabel", { tool: activeTool })
                : session.status === "queued"
                  ? t("tree.waitingSlot")
                  : session.exit_reason
                    ? t("tree.exitReason", { reason: session.exit_reason })
                    : summaryText || promptText || "—";
            const activityTone = errorSummary
              ? " dsn-tree__activity--error"
              : activeTool
                ? " dsn-tree__activity--tool"
                : session.status === "queued"
                  ? " dsn-tree__activity--waiting"
                  : "";
            const pendingApprovals = session.status === "awaiting-approval"
              ? Math.max(1, session.pending_approval_count ?? 0)
              : session.pending_approval_count ?? 0;
            const isCompact = density === "compact";
            const rowTitle = `${session.cwd} · ${errorSummary || summaryText || promptText || statusLabel}`;
            const modeBadge = session.mode === "sync"
              ? (
                  <span className="dsn-tree__badge dsn-tree__badge--sync">
                    <SyncIcon size={9} aria-hidden="true" />
                    {t("mode.sync")}
                  </span>
                )
              : null;
            const queueBadge = session.status === "queued" &&
                typeof session.queue_rank === "number"
              ? <span className="dsn-tree__badge dsn-tree__badge--queue">#Q{session.queue_rank}</span>
              : null;

            return (
              <div
                key={row.key}
                className={`dsn-tree__leaf dsn-tree__leaf--${row.depth === 2 ? "batch" : "sync"} dsn-tree__leaf--${density}${isSelected ? " is-selected is-active-path" : ""}`}
                style={{ top: row.offset, height: row.height }}
                role="treeitem"
                aria-level={row.depth + 1}
                aria-selected={isSelected}
                aria-label={t("tree.sessionAria", {
                  id: session.session_id,
                  status: statusLabel,
                  mode: modeLabel,
                  cwd: session.cwd,
                })}
                data-session-id={session.session_id}
                data-status={session.status}
                data-last={row.last ? "true" : "false"}
                data-path-tone={pathTone}
                data-path-trunk={isOnSelectedPath(row) ? "true" : undefined}
                tabIndex={0}
                onClick={() => onSelectSession(session.session_id)}
                onKeyDown={(event) => onLeafKeyDown(event, session)}
              >
                <span
                  className="dsn-tree__leaf-select"
                  onClick={(event) => event.stopPropagation()}
                >
                  <input
                    type="checkbox"
                    checked={isChecked}
                    onChange={() => toggleSelected(session.session_id)}
                    aria-label={t("tree.selectAria", {
                      id: sessionWorkerId(session),
                    })}
                  />
                </span>
                <div className="dsn-tree__card">
                  <div className="dsn-tree__row1">
                    <span
                      className="dsn-tree__status-icon"
                      style={{ color: workerStatusColor(session.status) }}
                    >
                      <WorkerStatusIcon status={session.status} size={isCompact ? 12 : 14} aria-hidden="true" />
                    </span>
                    <span
                      className="dsn-tree__id"
                      title={session.session_id}
                    >
                      {displayId}
                    </span>
                    {modeBadge}
                    {queueBadge}
                    <span className="dsn-tree__row-spacer" aria-hidden="true" />
                    <button
                      type="button"
                      className="dsn-tree__status-badge"
                      style={{ "--dsn-status-color": workerStatusColor(session.status) } as CSSProperties}
                      onClick={(event) => {
                        event.stopPropagation();
                        applyStatusFilter(session.status);
                      }}
                      aria-label={t("tree.filterStatusAria", { status: statusLabel })}
                      title={t("tree.filterStatusAria", { status: statusLabel })}
                    >
                      {statusLabel}
                    </button>
                    <span className="dsn-tree__duration">
                      {formatDuration(duration, locale)}
                    </span>
                  </div>
                  <div className="dsn-tree__row2">
                    <span className="dsn-tree__work" title={rowTitle}>
                      <span className="dsn-tree__cwd">{lastPathSegment(session.cwd)}</span>
                      <span aria-hidden="true">·</span>
                      <span
                        className={`dsn-tree__activity${activityTone}`}
                        title={errorDetail || activityText}
                      >
                        {activityText}
                      </span>
                    </span>
                    {subagentHint ? (
                      <span
                        className="dsn-tree__chip dsn-tree__chip--subagent"
                        title={t("tree.subagent.aria", { name: activeTool ?? "subagent" })}
                      >
                        ↳ {t("tree.subagent.chip")}
                      </span>
                    ) : null}
                    {pendingApprovals > 0 ? (
                      <span
                        className="dsn-tree__chip dsn-tree__chip--approval"
                        title={t("tree.batch.approvals", { count: pendingApprovals })}
                        aria-label={t("tree.batch.approvals", { count: pendingApprovals })}
                      >
                        ◆ {pendingApprovals}
                      </span>
                    ) : null}
                    {conflict === "write_risk" ? (
                      <button
                        type="button"
                        className="dsn-tree__chip dsn-tree__chip--write"
                        onClick={(event) => {
                          event.stopPropagation();
                          toggleConflictFilter();
                        }}
                        title={t("conflict.writeAria", { cwd: session.cwd })}
                        aria-label={t("conflict.writeAria", { cwd: session.cwd })}
                      >
                        <WriteConflictShieldIcon size={10} aria-hidden="true" />
                        {t("conflict.writeRisk")}
                      </button>
                    ) : conflict === "shared" ? (
                      <span
                        className="dsn-tree__chip dsn-tree__chip--shared"
                        title={t("conflict.sharedTitle")}
                      >
                        <LockIcon size={9} aria-hidden="true" />
                        {t("conflict.sharedCwd")}
                      </span>
                    ) : session.is_read_only ? (
                      <span
                        className="dsn-tree__chip dsn-tree__chip--readonly"
                        title={t("conflict.readOnlyTitle")}
                      >
                        <LockIcon size={9} aria-hidden="true" />
                        {t("conflict.readOnly")}
                      </span>
                    ) : null}
                    {contextLimit > 0 ? (
                      <span
                        className="dsn-tree__context"
                        role="img"
                        aria-label={t("tree.contextAria", {
                          used: formatCompactTokens(contextUsed),
                          limit: formatCompactTokens(contextLimit),
                          percent: Math.round(contextPercent),
                        })}
                        title={t("tree.contextTitle", {
                          used: formatCompactTokens(contextUsed),
                          limit: formatCompactTokens(contextLimit),
                          percent: contextPercent.toFixed(1),
                        })}
                      >
                        <span className="dsn-tree__context-bar" aria-hidden="true">
                          <span
                            className="dsn-tree__context-fill"
                            style={{
                              width: `${contextPercent}%`,
                              "--dsn-context-tone": contextTone(contextPercent),
                            } as CSSProperties}
                          />
                        </span>
                        {Math.round(contextPercent)}%
                      </span>
                    ) : null}
                  </div>
                  </div>
              </div>
            );
          })}
          {rows.length === 0 ? (
            <div className="dsn-tree__empty">
              <span className="dsn-tree__empty-icon"><WorkersIcon size={28} aria-hidden="true" /></span>
              <span>
                {emptyMessage ??
                  (filterActive ? t("lanes.empty") : t("tree.emptyWorkers"))}
              </span>
            </div>
          ) : null}
        </div>
      </div>

      <dialog
        ref={dialogRef}
        className="dsn-tree__dialog"
        aria-labelledby={dialogTitleId}
        onClose={closeDialog}
        onCancel={(event) => {
          if (cancelling) event.preventDefault();
        }}
      >
        <div className="dsn-tree__dialog-inner">
          <div className="dsn-tree__dialog-head">
            <h2 className="dsn-tree__dialog-title" id={dialogTitleId}>
              {t("stream.batchDialogTitle", {
                batch: pendingCancel
                  ? formatShortBatchId(pendingCancel.batchId)
                  : "—",
              })}
            </h2>
            <button
              type="button"
              className="dsn-tree__dialog-close"
              onClick={closeDialog}
              aria-label={t("stream.batchDialogCloseAria")}
              title={t("stream.batchDialogCloseAria")}
            >
              <CloseIcon size={13} aria-hidden="true" />
            </button>
          </div>
          <p className="dsn-tree__dialog-subtitle">
            {t("stream.batchDialogSubtitle", {
              count: pendingCancel?.sessions.length ?? 0,
            })}
          </p>
          <ul
            className="dsn-tree__dialog-list"
            aria-label={t("stream.batchDialogAffectedAria")}
          >
            {(pendingCancel?.sessions ?? []).map((session) => (
              <li key={session.session_id}>{session.session_id}</li>
            ))}
          </ul>
          {dialogError ? (
            <p className="dsn-tree__dialog-error" role="alert">
              {t("stream.batchDialogError")}
            </p>
          ) : null}
          <div className="dsn-tree__dialog-actions">
            <button
              type="button"
              className="dsn-tree__dialog-button"
              onClick={closeDialog}
              disabled={cancelling}
            >
              {t("stream.batchDialogKeep")}
            </button>
            <button
              type="button"
              className="dsn-tree__dialog-button dsn-tree__dialog-button--danger"
              onClick={() => { void confirmCancel(); }}
              disabled={cancelling}
            >
              {t("stream.batchDialogCancelCount", {
                count: pendingCancel?.sessions.length ?? 0,
              })}
            </button>
          </div>
        </div>
      </dialog>
    </section>
  );
}