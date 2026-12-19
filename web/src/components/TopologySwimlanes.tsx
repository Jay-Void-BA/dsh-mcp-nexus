import { useEffect, useMemo, useRef, useState, type CSSProperties, type UIEvent } from "react";
import {
  AgentIcon,
  ArrowRightIcon,
  BatchIcon,
  GatewayIcon,
  LockIcon,
  SyncIcon,
  WorkerStatusIcon,
  WorkersIcon,
  WriteConflictShieldIcon,
} from "./Icons";
import {
  DENSITY_LANE_HEIGHT,
  TOKENS,
  WORKER_STATUS_META,
  sessionContextUsed,
  sessionPromptText,
  sessionSummaryText,
  sessionToolName,
  sessionWorkerId,
  workerStatusColor,
  type BatchSummary,
  type ConflictGroup,
  type Density,
  type TopologyNodeHealth,
  type TopologyMetrics,
  type WorkerStatus,
  type WorkerSession,
} from "./types";
import { BatchCancelDialog } from "./SessionDetailStream";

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
  headerOffset: number;
  bracketTop: number;
  bracketHeight: number;
  total: number;
  finished: number;
  approvals: number;
}

type LaneEntry =
  | {
      kind: "header";
      key: string;
      offset: number;
      height: number;
      group: BatchGroupView;
    }
  | {
      kind: "lane";
      key: string;
      offset: number;
      height: number;
      session: WorkerSession;
    };

const GROUP_HEADER_HEIGHT = 30;
const OVERSCAN = 6;

function terminalStatus(status: WorkerStatus): boolean {
  return status === "completed" || status === "error" || status === "cancelled";
}

function formatDuration(ms: number | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1_000) return "<1s";
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1_000);
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

function formatTokens(value: number | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return "—";
  if (value < 1_000) return String(Math.round(value));
  if (value < 1_000_000) return `${(value / 1_000).toFixed(1)}k`;
  return `${(value / 1_000_000).toFixed(2)}m`;
}

function contextTone(percentUsed: number): string {
  if (percentUsed >= 95) return TOKENS.signalRed;
  if (percentUsed >= 85) return TOKENS.signalAmber;
  return TOKENS.signalCyan;
}

function nodeTone(health: TopologyNodeHealth): string {
  switch (health.status) {
    case "healthy":
      return TOKENS.signalJade;
    case "draining":
      return TOKENS.signalAmber;
    case "degraded":
      return TOKENS.signalOrange;
    case "offline":
      return TOKENS.signalRed;
    default:
      return TOKENS.textMuted;
  }
}

function nodeLabel(health: TopologyNodeHealth): string {
  switch (health.status) {
    case "healthy":
      return "Healthy";
    case "draining":
      return "Draining";
    case "degraded":
      return "Degraded";
    case "offline":
      return "Offline";
    default:
      return "Unknown";
  }
}

function findFirstVisible(entries: readonly LaneEntry[], y: number): number {
  let low = 0;
  let high = entries.length - 1;
  let result = entries.length;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const entry = entries[mid];
    if (!entry) break;
    if (entry.offset + entry.height >= y) {
      result = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  return Math.min(result, entries.length);
}

function findLastVisible(entries: readonly LaneEntry[], y: number): number {
  let low = 0;
  let high = entries.length - 1;
  let result = -1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const entry = entries[mid];
    if (!entry) break;
    if (entry.offset <= y) {
      result = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return result;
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
  emptyMessage = "No active workers. New dispatches will appear here.",
}: TopologySwimlanesProps) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const scrollRaf = useRef<number | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(420);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [internalSelected, setInternalSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingBatch, setPendingBatch] = useState<{ batchId: string; sessions: WorkerSession[] } | null>(null);

  const laneHeight = DENSITY_LANE_HEIGHT[density];
  const batchSummaryById = useMemo(
    () => new Map((batches ?? []).map((batch) => [batch.batch_id, batch])),
    [batches],
  );
  const conflictBySession = useMemo(() => {
    const map = new Map<string, "shared" | "write_risk">();
    for (const group of conflicts ?? []) {
      for (const sessionId of group.session_ids) {
        const current = map.get(sessionId);
        if (!current || group.severity === "write_risk") map.set(sessionId, group.severity);
      }
    }
    return map;
  }, [conflicts]);
  const selectedSet = useMemo(
    () => (selectedSessionIds ? new Set(selectedSessionIds) : internalSelected),
    [selectedSessionIds, internalSelected],
  );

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

  const { entries, groups, totalHeight } = useMemo(() => {
    const groupMap = new Map<string, WorkerSession[]>();
    const groupOrder: string[] = [];
    const syncSessions: WorkerSession[] = [];
    for (const session of sessions) {
      if (session.batch_id) {
        let group = groupMap.get(session.batch_id);
        if (!group) {
          group = [];
          groupMap.set(session.batch_id, group);
          groupOrder.push(session.batch_id);
        }
        group.push(session);
      } else {
        syncSessions.push(session);
      }
    }

    const nextEntries: LaneEntry[] = [];
    const nextGroups: BatchGroupView[] = [];
    let offset = 0;

    for (const batchId of groupOrder) {
      const groupSessions = groupMap.get(batchId) ?? [];
      if (groupSessions.length === 0) continue;
      const headerOffset = offset;
      const batchSummary = batchSummaryById.get(batchId);
      const finished = Math.max(
        groupSessions.filter((session) => terminalStatus(session.status)).length,
        ...groupSessions.map((session) => session.batch_done ?? 0),
        batchSummary?.completed ?? 0,
      );
      const approvals = Math.max(
        groupSessions.filter((session) => session.status === "awaiting-approval").length,
        ...groupSessions.map((session) => session.batch_approvals ?? 0),
        batchSummary?.awaiting_approval ?? 0,
      );
      const total = Math.max(
        groupSessions.length,
        ...groupSessions.map((session) => session.batch_total ?? 0),
        batchSummary?.total ?? 0,
      );
      const group: BatchGroupView = {
        batchId,
        sessions: groupSessions,
        headerOffset,
        bracketTop: 0,
        bracketHeight: 0,
        total,
        finished,
        approvals,
      };
      nextEntries.push({
        kind: "header",
        key: `header:${batchId}`,
        offset,
        height: GROUP_HEADER_HEIGHT,
        group,
      });
      offset += GROUP_HEADER_HEIGHT;
      const laneStart = offset;
      groupSessions.forEach((session, index) => {
        nextEntries.push({
          kind: "lane",
          key: `lane:${session.session_id}:${index}`,
          offset,
          height: laneHeight,
          session,
        });
        offset += laneHeight;
      });
      group.bracketTop = laneStart - 2;
      group.bracketHeight = Math.max(0, offset - laneStart - 4);
      nextGroups.push(group);
    }

    for (const session of syncSessions) {
      nextEntries.push({
        kind: "lane",
        key: `lane:${session.session_id}:sync`,
        offset,
        height: laneHeight,
        session,
      });
      offset += laneHeight;
    }

    return { entries: nextEntries, groups: nextGroups, totalHeight: offset };
  }, [sessions, laneHeight, batchSummaryById]);

  const overscanPx = laneHeight * 4;
  const firstVisible = useMemo(
    () => findFirstVisible(entries, Math.max(0, scrollTop - overscanPx)),
    [entries, scrollTop, overscanPx],
  );
  const lastVisible = useMemo(
    () => findLastVisible(entries, scrollTop + viewportHeight + overscanPx),
    [entries, scrollTop, viewportHeight, overscanPx],
  );
  const visibleEntries = entries.slice(
    Math.max(0, firstVisible - OVERSCAN),
    Math.min(entries.length, lastVisible + OVERSCAN + 1),
  );
  const visibleGroups = groups.filter(
    (group) =>
      group.bracketTop < scrollTop + viewportHeight + overscanPx &&
      group.bracketTop + group.bracketHeight > scrollTop - overscanPx,
  );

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
    if (!selectedSessionIds) setInternalSelected(next);
    onSelectionChange?.([...next]);
  };

  const openBatchCancel = (group: BatchGroupView) => {
    setPendingBatch({
      batchId: group.batchId,
      sessions: group.sessions.filter((session) => !terminalStatus(session.status)),
    });
  };

  const gatewayTone = nodeTone(metrics.gateway);
  const upstreamTone = nodeTone(metrics.upstream);
  const totalActive = metrics.running + metrics.queued;

  return (
    <section
      className={`dsn-topology${className ? ` ${className}` : ""}`}
      aria-label="Deterministic flow topology and concurrent worker swimlanes"
      data-density={density}
    >
      <style>{`
        .dsn-topology { display: flex; flex-direction: column; min-height: 0; height: 100%; background: var(--bg-surface, #111720); color: var(--text-primary, #E6EDF5); font-family: var(--font-sans, "IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans CJK SC", sans-serif); }
        .dsn-topology * { box-sizing: border-box; }
        .dsn-topology__flow {
          height: var(--topology-bar-height, 72px);
          min-height: var(--topology-bar-height, 72px);
          display: grid;
          grid-template-columns: minmax(180px, 1fr) 42px minmax(220px, 1.25fr) 42px minmax(220px, 1.25fr);
          align-items: center;
          gap: 0;
          padding: 0 var(--space-3, 12px);
          border-bottom: 1px solid var(--border-default, #2D3B4E);
          background: linear-gradient(180deg, var(--bg-surface, #111720), var(--bg-surface-inset, #080C10));
          overflow: hidden;
        }
        .dsn-topology__flow-node {
          min-width: 0;
          display: flex;
          align-items: center;
          gap: var(--space-2, 8px);
          height: 52px;
          padding: 0 var(--space-3, 12px);
          border: 1px solid var(--border-default, #2D3B4E);
          border-radius: var(--radius-sm, 4px);
          background: var(--bg-surface, #111720);
          overflow: hidden;
        }
        .dsn-topology__flow-icon {
          display: inline-flex; align-items: center; justify-content: center;
          width: 30px; height: 30px; flex: 0 0 auto;
          border: 1px solid var(--border-subtle, #1F2A37);
          border-radius: var(--radius-xs, 2px);
          background: var(--bg-surface-elevated, #17202C);
          color: var(--signal-cyan, #38BDF8);
        }
        .dsn-topology__flow-body { min-width: 0; display: flex; flex-direction: column; gap: 1px; }
        .dsn-topology__flow-title { font-size: var(--text-sm, 0.8125rem); font-weight: 600; color: var(--text-primary, #E6EDF5); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .dsn-topology__flow-metrics { display: flex; align-items: center; gap: 8px; font-family: var(--font-mono, ui-monospace, monospace); font-size: 10px; color: var(--text-muted, #8A9DB2); font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; }
        .dsn-topology__flow-status { display: inline-flex; align-items: center; gap: 4px; color: var(--dsn-node-tone, #34D399); font-weight: 600; }
        .dsn-topology__flow-status-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--dsn-node-tone, #34D399); }
        .dsn-topology__connector { display: flex; align-items: center; justify-content: center; gap: 0; color: var(--border-control, #5A718F); }
        .dsn-topology__connector-line {
          flex: 1 1 auto; height: 1px;
          background-image: linear-gradient(90deg, var(--border-control, #5A718F) 50%, transparent 50%);
          background-size: 8px 1px;
          animation: dsn-topology-flow 1.4s linear infinite;
        }
        .dsn-topology__connector svg { flex: 0 0 auto; }
        .dsn-topology__list-head {
          display: flex; align-items: center; justify-content: space-between; gap: 8px;
          min-height: 32px; padding: 0 var(--space-3, 12px);
          border-bottom: 1px solid var(--border-subtle, #1F2A37);
          background: var(--bg-surface, #111720);
          font-size: var(--text-xs, 0.75rem); color: var(--text-muted, #8A9DB2);
          flex: 0 0 auto;
        }
        .dsn-topology__list-head strong { color: var(--text-secondary, #9FB0C4); font-weight: 600; }
        .dsn-topology__list-head-actions { display: flex; align-items: center; gap: 8px; }
        .dsn-topology__filter-button {
          display: inline-flex; align-items: center; gap: 4px;
          min-height: 24px; padding: 0 7px;
          border: 1px solid var(--border-subtle, #1F2A37);
          border-radius: var(--radius-xs, 2px);
          background: transparent; color: var(--text-muted, #8A9DB2);
          font: inherit; font-size: 10px; cursor: pointer;
        }
        .dsn-topology__filter-button:hover { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
        .dsn-topology__filter-button[aria-pressed="true"] { border-color: var(--signal-orange, #FB923C); color: var(--signal-orange, #FB923C); background: var(--signal-orange-tint, #361E0D); }
        .dsn-topology__viewport {
          flex: 1 1 auto; min-height: 0; overflow: auto; position: relative;
          overscroll-behavior: contain;
          scrollbar-color: var(--border-control, #5A718F) transparent;
          scrollbar-width: thin;
        }
        .dsn-topology__viewport:focus-visible { outline: var(--focus-ring-width, 2px) solid var(--focus-ring, #38BDF8); outline-offset: -2px; }
        .dsn-topology__spacer { position: relative; width: 100%; min-width: 0; }
        .dsn-topology__bracket { position: absolute; left: 5px; width: 9px; border-left: 2px solid var(--border-control, #5A718F); border-top: 1px solid var(--border-control, #5A718F); border-bottom: 1px solid var(--border-control, #5A718F); border-top-left-radius: 3px; border-bottom-left-radius: 3px; opacity: 0.7; pointer-events: none; }
        .dsn-topology__group-head {
          position: absolute; left: 0; right: 0;
          display: flex; align-items: center; gap: 8px;
          padding: 0 var(--space-3, 12px) 0 20px;
          border-bottom: 1px solid var(--border-subtle, #1F2A37);
          background: var(--bg-surface, #111720);
          color: var(--text-muted, #8A9DB2);
          font-size: 10px; white-space: nowrap; overflow: hidden;
        }
        .dsn-topology__group-title { display: inline-flex; align-items: center; gap: 5px; color: var(--text-secondary, #9FB0C4); font-weight: 600; }
        .dsn-topology__group-progress { font-family: var(--font-mono, ui-monospace, monospace); font-variant-numeric: tabular-nums; }
        .dsn-topology__batch-cancel {
          margin-left: auto; display: inline-flex; align-items: center; gap: 4px;
          min-height: 22px; padding: 0 6px;
          border: 1px solid var(--border-default, #2D3B4E);
          border-radius: var(--radius-xs, 2px);
          background: transparent; color: var(--text-muted, #8A9DB2);
          font: inherit; font-size: 10px; cursor: pointer;
        }
        .dsn-topology__batch-cancel:hover { border-color: var(--signal-red, #F87171); color: var(--signal-red, #F87171); background: var(--signal-red-tint, #3B1219); }
        .dsn-topology__batch-cancel:focus-visible, .dsn-topology__filter-button:focus-visible, .dsn-lane:focus-visible, .dsn-lane__status-button:focus-visible, .dsn-lane__conflict-button:focus-visible, .dsn-lane__select input:focus-visible { outline: var(--focus-ring-width, 2px) solid var(--focus-ring, #38BDF8); outline-offset: 2px; }
        .dsn-lane {
          position: absolute; left: 0; right: 0;
          display: grid;
          grid-template-columns: 24px 18px minmax(120px, 1.1fr) minmax(150px, 1.8fr) minmax(80px, 0.65fr) minmax(110px, 1.1fr) minmax(112px, 0.9fr);
          align-items: center;
          gap: 8px;
          padding: 0 var(--space-3, 12px) 0 19px;
          border-bottom: 1px solid var(--border-subtle, #1F2A37);
          background: var(--bg-surface, #111720);
          color: var(--text-primary, #E6EDF5);
          cursor: pointer;
          transition: background var(--dur-fast, 140ms) ease;
          overflow: hidden;
        }
        .dsn-lane:hover { background: var(--bg-hover, #1D2836); }
        .dsn-lane.is-selected { background: var(--bg-surface-elevated, #17202C); box-shadow: inset 2px 0 0 var(--signal-cyan, #38BDF8); }
        .dsn-lane.has-approval { box-shadow: inset 3px 0 0 var(--signal-amber, #FBBF24); }
        .dsn-lane.has-approval.is-selected { box-shadow: inset 3px 0 0 var(--signal-amber, #FBBF24), inset 5px 0 0 var(--signal-cyan, #38BDF8); }
        .dsn-lane.is-running-tool { position: absolute; }
        .dsn-lane__select { display: flex; align-items: center; justify-content: center; }
        .dsn-lane__select input { width: 13px; height: 13px; accent-color: var(--signal-cyan, #38BDF8); cursor: pointer; }
        .dsn-lane__status-icon { display: flex; align-items: center; justify-content: center; }
        .dsn-lane__identity { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
        .dsn-lane__id-row { display: flex; align-items: center; gap: 6px; min-width: 0; }
        .dsn-lane__id { font-family: var(--font-mono, ui-monospace, monospace); font-size: var(--text-xs, 0.75rem); font-weight: 600; color: var(--text-primary, #E6EDF5); white-space: nowrap; }
        .dsn-lane__status-button {
          display: inline-flex; align-items: center; gap: 3px;
          max-width: 105px; padding: 0 4px; min-height: 17px;
          border: 1px solid transparent; border-radius: var(--radius-xs, 2px);
          background: transparent; color: var(--dsn-status-color, #9FB0C4);
          font: inherit; font-size: 10px; white-space: nowrap; cursor: pointer;
        }
        .dsn-lane__status-button:hover { border-color: var(--border-default, #2D3B4E); background: var(--bg-surface-inset, #080C10); }
        .dsn-lane__status-text { overflow: hidden; text-overflow: ellipsis; }
        .dsn-lane__meta { display: flex; align-items: center; gap: 5px; color: var(--text-muted, #8A9DB2); font-size: 10px; font-family: var(--font-mono, ui-monospace, monospace); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .dsn-lane__badge { display: inline-flex; align-items: center; gap: 3px; padding: 0 4px; border: 1px solid var(--border-subtle, #1F2A37); border-radius: var(--radius-xs, 2px); color: var(--text-muted, #8A9DB2); font-size: 9px; line-height: 15px; }
        .dsn-lane__badge--sync { color: var(--signal-cyan-text, #7DD3FC); border-color: var(--signal-cyan-tint, #0C2538); background: var(--signal-cyan-tint, #0C2538); }
        .dsn-lane__cwd { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
        .dsn-lane__cwd-path { color: var(--text-secondary, #9FB0C4); font-family: var(--font-mono, ui-monospace, monospace); font-size: 10px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .dsn-lane__cwd-branch { color: var(--text-muted, #8A9DB2); font-family: var(--font-mono, ui-monospace, monospace); font-size: 9px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .dsn-lane__conflict { min-width: 0; display: flex; align-items: center; gap: 4px; justify-content: flex-start; }
        .dsn-lane__conflict-button {
          display: inline-flex; align-items: center; gap: 4px;
          max-width: 100%; padding: 0 4px; min-height: 18px;
          border: 1px solid var(--border-subtle, #1F2A37);
          border-radius: var(--radius-xs, 2px);
          background: transparent; color: var(--text-muted, #8A9DB2);
          font: inherit; font-size: 9px; white-space: nowrap; cursor: pointer;
        }
        .dsn-lane__conflict-button.is-write { border-color: var(--signal-orange, #FB923C); color: var(--signal-orange, #FB923C); background: var(--signal-orange-tint, #361E0D); }
        .dsn-lane__conflict-button.is-shared { color: var(--text-secondary, #9FB0C4); }
        .dsn-lane__conflict-button.is-readonly { color: var(--text-muted, #8A9DB2); }
        .dsn-lane__summary { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
        .dsn-lane__tool { color: var(--signal-teal, #2DD4BF); font-family: var(--font-mono, ui-monospace, monospace); font-size: 10px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .dsn-lane__summary-text { color: var(--text-secondary, #9FB0C4); font-size: 10px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .dsn-lane__context { min-width: 0; display: flex; flex-direction: column; gap: 3px; }
        .dsn-lane__context-bar { height: 4px; border-radius: 1px; background: var(--bg-surface-inset, #080C10); overflow: hidden; }
        .dsn-lane__context-fill { height: 100%; border-radius: 1px; background: var(--dsn-context-tone, #38BDF8); transition: width var(--dur-base, 220ms) var(--ease-out, cubic-bezier(0.16, 1, 0.3, 1)); }
        .dsn-lane__context-text { color: var(--text-muted, #8A9DB2); font-family: var(--font-mono, ui-monospace, monospace); font-size: 9px; font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .dsn-lane__duration { color: var(--text-secondary, #9FB0C4); font-family: var(--font-mono, ui-monospace, monospace); font-size: 10px; font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
        .dsn-lane__duration small { display: block; color: var(--text-muted, #8A9DB2); font-size: 9px; }
        .dsn-lane--compact { grid-template-columns: 22px 16px minmax(105px, 1.1fr) minmax(120px, 1.5fr) minmax(90px, 0.8fr) minmax(95px, 1fr); padding-top: 2px; padding-bottom: 2px; }
        .dsn-lane--compact .dsn-lane__summary { display: none; }
        .dsn-lane--compact .dsn-lane__context-text { display: none; }
        .dsn-lane--compact .dsn-lane__cwd-branch { display: none; }
        .dsn-lane--compact .dsn-lane__meta { font-size: 9px; }
        .dsn-topology__empty { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; flex-direction: column; gap: 8px; color: var(--text-muted, #8A9DB2); font-size: var(--text-sm, 0.8125rem); }
        .dsn-topology__empty-icon { color: var(--border-control, #5A718F); }
        @keyframes dsn-topology-flow { from { background-position: 0 0; } to { background-position: 8px 0; } }
        @media (max-width: 1279px) {
          .dsn-topology__flow { grid-template-columns: minmax(150px, 1fr) 28px minmax(190px, 1.2fr) 28px minmax(190px, 1.2fr); padding-left: 8px; padding-right: 8px; }
          .dsn-lane { grid-template-columns: 22px 16px minmax(115px, 1.1fr) minmax(135px, 1.7fr) minmax(78px, 0.7fr) minmax(95px, 1fr); gap: 6px; }
          .dsn-lane__summary { display: none; }
        }
        @media (max-width: 1023px) {
          .dsn-topology__flow { grid-template-columns: minmax(130px, 1fr) 20px minmax(165px, 1.2fr) 20px minmax(155px, 1fr); }
          .dsn-topology__flow-icon { display: none; }
          .dsn-topology__flow-metrics { gap: 4px; }
          .dsn-lane { grid-template-columns: 22px 16px minmax(105px, 1.1fr) minmax(120px, 1.4fr) minmax(85px, 0.9fr); }
          .dsn-lane__conflict { display: none; }
        }
        @media (prefers-reduced-motion: reduce) {
          .dsn-topology__connector-line { animation: none !important; }
        }
      `}</style>

      <div
        className="dsn-topology__flow"
        role="group"
        aria-label={`Flow: Antigravity main agent to MCP Gateway to ${totalActive} concurrent DSH workers`}
      >
        <div className="dsn-topology__flow-node">
          <span className="dsn-topology__flow-icon"><AgentIcon size={18} aria-hidden="true" /></span>
          <div className="dsn-topology__flow-body">
            <span className="dsn-topology__flow-title">Antigravity 主代理</span>
            <span className="dsn-topology__flow-metrics">
              <span>{metrics.throughput_per_min.toFixed(1)} calls/min</span>
              <span>{metrics.active_batches ?? 0} batch</span>
              <span>{metrics.active_sync ?? 0} sync</span>
            </span>
          </div>
        </div>
        <div className="dsn-topology__connector" aria-hidden="true">
          <span className="dsn-topology__connector-line" />
          <ArrowRightIcon size={14} />
        </div>
        <div className="dsn-topology__flow-node">
          <span className="dsn-topology__flow-icon"><GatewayIcon size={18} aria-hidden="true" /></span>
          <div className="dsn-topology__flow-body">
            <span className="dsn-topology__flow-title">MCP Gateway <span style={{ color: TOKENS.textMuted, fontWeight: 400 }}>信号量 / 等待队列</span></span>
            <span className="dsn-topology__flow-metrics">
              <span className="dsn-topology__flow-status" style={{ "--dsn-node-tone": gatewayTone } as CSSProperties}>
                <span className="dsn-topology__flow-status-dot" aria-hidden="true" />
                {nodeLabel(metrics.gateway)}
              </span>
              <span>{metrics.running}/{metrics.max_concurrency} slots</span>
              <span>Q {metrics.queued}</span>
            </span>
          </div>
        </div>
        <div className="dsn-topology__connector" aria-hidden="true">
          <span className="dsn-topology__connector-line" />
          <ArrowRightIcon size={14} />
        </div>
        <div className="dsn-topology__flow-node">
          <span className="dsn-topology__flow-icon" style={{ color: TOKENS.signalTeal }}><WorkersIcon size={18} aria-hidden="true" /></span>
          <div className="dsn-topology__flow-body">
            <span className="dsn-topology__flow-title">并发 DSH Workers</span>
            <span className="dsn-topology__flow-metrics">
              <span className="dsn-topology__flow-status" style={{ "--dsn-node-tone": upstreamTone } as CSSProperties}>
                <span className="dsn-topology__flow-status-dot" aria-hidden="true" />
                {nodeLabel(metrics.upstream)}
              </span>
              <span>{metrics.running} active</span>
              <span>{metrics.queued} queued</span>
            </span>
          </div>
        </div>
      </div>

      <div className="dsn-topology__list-head">
        <span>
          <strong>{sessions.length}</strong> workers · <strong>{metrics.running}</strong> running · <strong>{metrics.queued}</strong> queued
        </span>
        <span className="dsn-topology__list-head-actions">
          {onFilterStatus ? (
            <button
              type="button"
              className="dsn-topology__filter-button"
              onClick={() => onFilterStatus("all")}
              title="Clear status filter"
            >
              All statuses
            </button>
          ) : null}
          {onToggleConflictFilter ? (
            <button
              type="button"
              className="dsn-topology__filter-button"
              aria-pressed={conflictFilterActive}
              onClick={onToggleConflictFilter}
              title="Show only write-conflict swimlanes"
            >
              <WriteConflictShieldIcon size={11} aria-hidden="true" />
              Conflicts only
            </button>
          ) : null}
        </span>
      </div>

      <div
        className="dsn-topology__viewport"
        ref={listRef}
        onScroll={handleScroll}
        role="list"
        aria-label="Concurrent worker swimlanes"
        tabIndex={0}
      >
        <div className="dsn-topology__spacer" style={{ height: Math.max(totalHeight, viewportHeight) }}>
          {visibleGroups.map((group) => (
            <div
              key={`bracket:${group.batchId}`}
              className="dsn-topology__bracket"
              style={{ top: group.bracketTop, height: group.bracketHeight }}
              aria-hidden="true"
            />
          ))}
          {visibleEntries.map((entry) => {
            if (entry.kind === "header") {
              const group = entry.group;
              return (
                <div
                  key={entry.key}
                  className="dsn-topology__group-head"
                  style={{ top: entry.offset, height: entry.height }}
                  role="presentation"
                >
                  <span className="dsn-topology__group-title">
                    <BatchIcon size={12} aria-hidden="true" />
                    Batch {group.batchId}
                  </span>
                  <span className="dsn-topology__group-progress">
                    {group.finished}/{group.total} done
                    {group.approvals > 0 ? ` · ${group.approvals} approval${group.approvals === 1 ? "" : "s"}` : ""}
                  </span>
                  {onCancelBatch ? (
                    <button
                      type="button"
                      className="dsn-topology__batch-cancel"
                      onClick={(event) => {
                        event.stopPropagation();
                        openBatchCancel(group);
                      }}
                      aria-label={`Cancel batch ${group.batchId}, ${group.sessions.length} sessions`}
                    >
                      Cancel batch
                    </button>
                  ) : null}
                </div>
              );
            }

            const session = entry.session;
            const isSelected = selectedSessionId === session.session_id;
            const isChecked = selectedSet.has(session.session_id);
            const contextLimit = session.context_limit ?? 0;
            const contextUsed = sessionContextUsed(session);
            const contextPercent = contextLimit > 0 ? Math.min(100, (contextUsed / contextLimit) * 100) : 0;
            const startedAt = session.started_at_ms;
            const duration = session.duration_ms ?? (terminalStatus(session.status) ? undefined : nowMs - startedAt);
            const statusMeta = WORKER_STATUS_META[session.status];
            const conflict = session.conflict ?? conflictBySession.get(session.session_id) ?? null;
            const isCompact = density === "compact";

            return (
              <div
                key={entry.key}
                className={`dsn-lane dsn-lane--${density}${isSelected ? " is-selected" : ""}${session.status === "awaiting-approval" ? " has-approval" : ""}${session.status === "tool-running" ? " is-running-tool" : ""}`}
                style={{ top: entry.offset, height: entry.height }}
                role="listitem"
                tabIndex={0}
                aria-current={isSelected ? "true" : undefined}
                aria-label={`${sessionWorkerId(session)}, ${statusMeta.label}, ${session.mode === "sync" ? "Sync" : `Batch ${session.batch_id ?? ""}`}, cwd ${session.cwd}`}
                onClick={() => onSelectSession(session.session_id)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    if (event.target === event.currentTarget) {
                      event.preventDefault();
                      onSelectSession(session.session_id);
                    }
                  }
                }}
              >
                <span className="dsn-lane__select" onClick={(event) => event.stopPropagation()}>
                  <input
                    type="checkbox"
                    checked={isChecked}
                    onChange={() => toggleSelected(session.session_id)}
                    aria-label={`Select ${sessionWorkerId(session)} for batch actions`}
                  />
                </span>

                <span className="dsn-lane__status-icon" style={{ color: workerStatusColor(session.status) }}>
                  <WorkerStatusIcon status={session.status} size={15} aria-hidden="true" />
                </span>

                <span className="dsn-lane__identity">
                  <span className="dsn-lane__id-row">
                    <span className="dsn-lane__id">{sessionWorkerId(session)}</span>
                    {onFilterStatus ? (
                      <button
                        type="button"
                        className="dsn-lane__status-button"
                        style={{ "--dsn-status-color": workerStatusColor(session.status) } as CSSProperties}
                        onClick={(event) => {
                          event.stopPropagation();
                          onFilterStatus(session.status);
                        }}
                        aria-label={`Filter swimlanes by ${statusMeta.label}`}
                      >
                        <span className="dsn-lane__status-text">{statusMeta.label}</span>
                      </button>
                    ) : (
                      <span className="dsn-lane__status-button" style={{ "--dsn-status-color": workerStatusColor(session.status) } as CSSProperties}>
                        <span className="dsn-lane__status-text">{statusMeta.label}</span>
                      </span>
                    )}
                    {session.status === "queued" && typeof session.queue_rank === "number" ? (
                      <span className="dsn-lane__badge">#Q{session.queue_rank}</span>
                    ) : null}
                  </span>
                  <span className="dsn-lane__meta">
                    {session.mode === "sync" ? (
                      <span className="dsn-lane__badge dsn-lane__badge--sync"><SyncIcon size={9} aria-hidden="true" />Sync</span>
                    ) : (
                      <span className="dsn-lane__badge"><BatchIcon size={9} aria-hidden="true" />Batch</span>
                    )}
                    <span>{formatDuration(duration)}</span>
                  </span>
                </span>

                <span className="dsn-lane__cwd">
                  <span className="dsn-lane__cwd-path" title={session.cwd}>{session.cwd}</span>
                  <span className="dsn-lane__cwd-branch">
                    {session.worktree_branch ? `wt:${session.worktree_branch}` : session.workspace_key ?? ""}
                  </span>
                </span>

                <span className="dsn-lane__conflict">
                  {conflict === "write_risk" ? (
                    <button
                      type="button"
                      className="dsn-lane__conflict-button is-write"
                      onClick={(event) => {
                        event.stopPropagation();
                        onToggleConflictFilter?.();
                      }}
                      aria-label={`Write conflict in ${session.cwd}. Filter conflicting swimlanes`}
                    >
                      <WriteConflictShieldIcon size={11} aria-hidden="true" />
                      Write conflict
                    </button>
                  ) : conflict === "shared" ? (
                    <span className="dsn-lane__conflict-button is-shared" title="Shared cwd, read-only sessions only">
                      <LockIcon size={10} aria-hidden="true" />
                      Shared cwd
                    </span>
                  ) : session.is_read_only ? (
                    <span className="dsn-lane__conflict-button is-readonly" title="Read-only tool access">
                      <LockIcon size={10} aria-hidden="true" />
                      Read-only
                    </span>
                  ) : null}
                </span>

                <span className="dsn-lane__summary">
                  <span className="dsn-lane__tool">
                    {sessionToolName(session) ? `tool: ${sessionToolName(session)}` : session.status === "queued" ? "Waiting for slot" : "—"}
                  </span>
                  <span className="dsn-lane__summary-text" title={sessionSummaryText(session) || sessionPromptText(session)}>
                    {sessionSummaryText(session) || sessionPromptText(session) || (session.exit_reason ? `exit: ${session.exit_reason}` : "")}
                  </span>
                </span>

                <span className="dsn-lane__context">
                  <span
                    className="dsn-lane__context-bar"
                    role="img"
                    aria-label={contextLimit > 0 ? `Context window ${formatTokens(contextUsed)} of ${formatTokens(contextLimit)} tokens, ${Math.round(contextPercent)} percent` : "Context window unavailable"}
                    title={contextLimit > 0 ? `Context ${formatTokens(contextUsed)} / ${formatTokens(contextLimit)} tokens (${contextPercent.toFixed(1)}%)` : "Context window unavailable"}
                  >
                    <span
                      className="dsn-lane__context-fill"
                      style={{
                        width: `${contextPercent}%`,
                        "--dsn-context-tone": contextTone(contextPercent),
                      } as CSSProperties}
                    />
                  </span>
                  <span className="dsn-lane__context-text">
                    {contextLimit > 0 ? `${formatTokens(contextUsed)} / ${formatTokens(contextLimit)} · ${contextPercent.toFixed(1)}%` : "context n/a"}
                  </span>
                </span>

                <span className="dsn-lane__duration">
                  {formatDuration(duration)}
                  <small>{isCompact ? (session.model ?? "") : (session.model ?? "worker")}</small>
                </span>
              </div>
            );
          })}
          {entries.length === 0 ? (
            <div className="dsn-topology__empty">
              <span className="dsn-topology__empty-icon"><WorkersIcon size={28} aria-hidden="true" /></span>
              <span>{emptyMessage}</span>
            </div>
          ) : null}
        </div>
      </div>

      <BatchCancelDialog
        open={pendingBatch !== null}
        batchId={pendingBatch?.batchId ?? ""}
        sessions={pendingBatch?.sessions ?? []}
        onClose={() => setPendingBatch(null)}
        onConfirm={async (batchId, sessionIds) => {
          await onCancelBatch?.(batchId, sessionIds);
          setPendingBatch(null);
        }}
      />
    </section>
  );
}
