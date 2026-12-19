import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ApprovalDrawer } from "./components/ApprovalDrawer";
import { EmptyReadiness } from "./components/EmptyReadiness";
import { HealthStrip } from "./components/HealthStrip";
import { HistoryReplay } from "./components/HistoryReplay";
import { BatchCancelDialog, SessionDetailStream } from "./components/SessionDetailStream";
import { TopBar } from "./components/TopBar";
import { TopologySwimlanes } from "./components/TopologySwimlanes";
import { useI18n, type TranslationKey, type TranslationParams } from "./i18n";
import type {
  ConnectionInfo,
  HistoryFilters,
  ReadinessSnapshot,
  ReadinessStatus,
  SessionEvent,
  TopologyMetrics,
  TopologyNodeHealth,
} from "./components/types";
import {
  selectPendingApprovalCount,
  selectSelectedSessionEvents,
  selectVisibleSessions,
  useConsoleActions,
  useConsoleSelector,
  useConsoleStore,
} from "./store";
import type {
  ConsoleEvent,
  ConsoleView,
  ConnectionStatus,
  PoolMetrics,
  WorkerStatus,
} from "./types";

/* ----------------------------------------------------------------------------
   Event adapter: ConsoleEvent (WS envelope) -> SessionEvent (stream view model)
   -------------------------------------------------------------------------- */

/**
 * Bug 4 front-end normalisation: ACP `result` may be `null`, `""`, `[]` or `{}`.
 * All of those mean "no output"; only real content reaches the stream view model.
 */
function normalizeToolOutput(value: unknown): unknown | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value.trim().length > 0 ? value : undefined;
  if (Array.isArray(value)) return value.length > 0 ? value : undefined;
  if (typeof value === "object") {
    return Object.keys(value as Record<string, unknown>).length > 0 ? value : undefined;
  }
  return value;
}

function toStreamEvent(event: ConsoleEvent): SessionEvent | null {
  const base = {
    id: `event-${event.type}-${event.seq_id}`,
    seq_id: event.seq_id,
    ts_ms: event.ts_ms,
    raw: event,
  };

  switch (event.type) {
    case "session_update": {
      const payload = event.payload;
      switch (payload.kind) {
        case "user_prompt":
          return {
            ...base,
            kind: "user_prompt",
            block_id: payload.block_id ?? undefined,
            text: payload.delta ?? "",
          };
        case "agent_thought_chunk":
          return {
            ...base,
            kind: "agent_thought_chunk",
            block_id: payload.block_id ?? undefined,
            text: payload.delta ?? "",
            char_count: (payload.delta ?? "").length,
          };
        case "agent_message_chunk":
          return {
            ...base,
            kind: "agent_message_chunk",
            block_id: payload.block_id ?? undefined,
            text: payload.delta ?? "",
          };
        case "tool_call":
          return {
            ...base,
            kind: "tool_call",
            tool_call_id: payload.tool_call_id,
            tool_name: payload.tool_name,
            tool_status: payload.tool_status,
            args: payload.args,
            result: normalizeToolOutput(payload.result),
          };
        case "tool_call_update":
          return {
            ...base,
            kind: "tool_call_update",
            tool_call_id: payload.tool_call_id,
            tool_name: payload.tool_name ?? undefined,
            tool_status: payload.tool_status ?? undefined,
            args: payload.args ?? undefined,
            result: normalizeToolOutput(payload.result),
          };
        case "usage_update":
          return {
            ...base,
            kind: "usage_update",
            usage: {
              context_tokens: payload.context_tokens,
              context_limit: payload.context_limit,
              output_tokens: payload.output_tokens,
            },
          };
        default:
          if (payload.kind === "system_divider") {
            const divider = payload as {
              delta?: unknown;
              code?: unknown;
              i18nRef?: SessionEvent["i18nRef"];
            };
            const dividerText = typeof divider.delta === "string" ? divider.delta : "";
            const code = typeof divider.code === "string" ? divider.code : undefined;
            return {
              ...base,
              kind: "system_divider",
              text: dividerText,
              code,
              i18nRef: divider.i18nRef,
              tone: code === "gap_exceeded" ? "warning" : "neutral",
            };
          }
          return null;
      }
    }
    case "permission_requested":
      return {
        ...base,
        kind: "permission_audit",
        request_id: event.payload.request_id,
        tool_name: event.payload.tool_name,
        text: event.payload.summary,
      };
    case "permission_resolved":
      return {
        ...base,
        kind: "permission_resolved",
        request_id: event.payload.request_id,
        tool_name: event.payload.tool_name,
        decision: event.payload.decision,
        resolved_by: event.payload.resolved_by,
        text: `${event.payload.tool_name} · ${event.payload.decision}`,
      };
    case "session_lifecycle":
      return {
        ...base,
        kind: "session_lifecycle",
        status: event.payload.status,
        reason: event.payload.exit_reason ?? undefined,
        error_code: event.payload.error_code ?? undefined,
        error_message: event.payload.error_message ?? event.payload.error ?? undefined,
        stderr_tail: event.payload.stderr_tail ?? undefined,
      };
    default:
      return null;
  }
}

function toStreamEvents(events: readonly ConsoleEvent[]): SessionEvent[] {
  const mapped: SessionEvent[] = [];
  for (const event of events) {
    const converted = toStreamEvent(event);
    if (converted) mapped.push(converted);
  }
  return mapped;
}

/* ----------------------------------------------------------------------------
   Small pure helpers
   -------------------------------------------------------------------------- */

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select";
}

function readinessStatusOf(connection: ConnectionStatus): ReadinessStatus {
  if (connection === "connected") return "ready";
  if (connection === "reconnecting") return "degraded";
  if (connection === "offline_manual") return "offline";
  return "checking";
}

type Translate = (key: TranslationKey, params?: TranslationParams) => string;

function gatewayHealth(connection: ConnectionStatus, draining: boolean, t: Translate): TopologyNodeHealth {
  if (connection === "offline_manual") {
    return { status: "offline", detail: t("conn.manualOfflineDetail") };
  }
  if (connection === "reconnecting") {
    return { status: "degraded", detail: t("conn.reconnectingSocketDetail") };
  }
  if (connection === "hydrating" || connection === "resyncing") {
    return { status: "degraded", detail: t("conn.catchingUpDetail") };
  }
  if (draining) {
    return { status: "draining", detail: t("conn.drainingDetail") };
  }
  return { status: "healthy", detail: t("conn.connectedDetail") };
}

function upstreamHealth(metrics: PoolMetrics | null, t: Translate): TopologyNodeHealth {
  if (!metrics) {
    return { status: "offline", detail: t("conn.noUpstreamSamples") };
  }
  if (metrics.upstream_healthy) {
    return { status: "healthy", latency_ms: metrics.upstream_p95_ms };
  }
  if (metrics.upstream_last_status === 429) {
    return {
      status: "degraded",
      latency_ms: metrics.upstream_p95_ms,
      detail: t("conn.upstreamRateLimited"),
    };
  }
  return {
    status: "degraded",
    latency_ms: metrics.upstream_p95_ms,
    detail: t("conn.lastUpstreamStatus", {
      status: metrics.upstream_last_status ?? "—",
    }),
  };
}

/* ----------------------------------------------------------------------------
   Application assembly
   -------------------------------------------------------------------------- */

export default function App() {
  const { t, resolve } = useI18n();
  const state = useConsoleStore();
  const actions = useConsoleActions();
  const visibleSessions = useConsoleSelector(selectVisibleSessions);
  const pendingCount = useConsoleSelector(selectPendingApprovalCount);
  const selectedEvents = useConsoleSelector(selectSelectedSessionEvents);

  const [mode, setMode] = useState<ConsoleView>("live");
  const [approvalOpen, setApprovalOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [selectedSessionIds, setSelectedSessionIds] = useState<string[]>([]);
  const [batchCancelTarget, setBatchCancelTarget] = useState<{
    batchId: string;
    sessionIds: string[];
  } | null>(null);

  const workspaceRef = useRef<HTMLElement | null>(null);
  const liveSearchRef = useRef<HTMLInputElement | null>(null);
  const helpCloseRef = useRef<HTMLButtonElement | null>(null);

  const {
    connection,
    resyncing: resyncingFlag,
    reconnectAttempt,
    lastSeq,
    snapshotLoadedAt,
    config,
    gatewayMeta,
    metrics,
    metricsRing,
    sessions,
    batches,
    pendingApprovals,
    conflicts,
    selectedSessionId,
    eventsLoading,
    filter,
    density,
    focusMode,
    cancelConfirm,
    toasts,
    liveAnnouncement,
    liveAnnouncementRef,
    systemNotices,
    cancellingSessions,
    collapsedBatches,
  } = state;

  const isResyncing = resyncingFlag || connection === "resyncing";

  const syncNotice = useMemo(() => {
    for (let index = systemNotices.length - 1; index >= 0; index -= 1) {
      const notice = systemNotices[index];
      if (notice.kind === "sync") return notice;
    }
    return null;
  }, [systemNotices]);

  const gapExceeded = syncNotice !== null;

  const errorNotice = useMemo(() => {
    for (let index = systemNotices.length - 1; index >= 0; index -= 1) {
      const notice = systemNotices[index];
      if (notice.kind === "error") return notice;
    }
    return null;
  }, [systemNotices]);

  const cancellingSessionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const [sessionId, flag] of Object.entries(cancellingSessions)) {
      if (flag) ids.add(sessionId);
    }
    for (const session of sessions) {
      if (session.cancelling) ids.add(session.session_id);
    }
    return Array.from(ids).sort();
  }, [cancellingSessions, sessions]);

  const connectionDegraded = connection !== "connected" && connection !== "hydrating";

  const selectedSession = useMemo(
    () => sessions.find((session) => session.session_id === selectedSessionId) ?? null,
    [sessions, selectedSessionId],
  );

  const streamEvents = useMemo(() => toStreamEvents(selectedEvents), [selectedEvents]);

  const pendingApproval = useMemo(
    () => pendingApprovals.find((approval) => approval.session_id === selectedSessionId) ?? null,
    [pendingApprovals, selectedSessionId],
  );

  const batchSessions = useMemo(() => {
    const batchId = selectedSession?.batch_id;
    if (!batchId) return [];
    return sessions.filter((session) => session.batch_id === batchId);
  }, [sessions, selectedSession]);

  const maxConcurrency = config?.max_concurrency ?? metrics?.max_concurrency ?? 8;

  const topologyMetrics = useMemo<TopologyMetrics>(() => {
    const now = Date.now();
    const running =
      metrics?.running ??
      sessions.filter((session) => session.status === "thinking" || session.status === "tool-running")
        .length;
    const queued = metrics?.queued ?? sessions.filter((session) => session.status === "queued").length;
    const activeSync = sessions.filter(
      (session) =>
        session.mode === "sync" &&
        (session.status === "thinking" ||
          session.status === "tool-running" ||
          session.status === "awaiting-approval"),
    ).length;
    const activeBatches = batches.filter(
      (batch) => batch.running + batch.queued + batch.awaiting_approval > 0,
    ).length;
    const recentTerminal = sessions.filter(
      (session) =>
        (session.status === "completed" ||
          session.status === "error" ||
          session.status === "cancelled") &&
        (session.ended_at_ms ?? session.updated_at_ms) >= now - 60_000,
    ).length;

    return {
      throughput_per_min: recentTerminal,
      running,
      queued,
      max_concurrency: maxConcurrency,
      gateway: gatewayHealth(connection, metrics?.draining ?? false, t),
      upstream: upstreamHealth(metrics, t),
      active_batches: activeBatches,
      active_sync: activeSync,
    };
  }, [batches, connection, maxConcurrency, metrics, sessions, t]);

  const connectionInfo = useMemo<ConnectionInfo>(
    () => ({
      last_event_id: lastSeq,
      latest_seq: lastSeq,
      reconnect_attempt: reconnectAttempt,
      gap_exceeded: gapExceeded,
    }),
    [gapExceeded, lastSeq, reconnectAttempt],
  );

  const selectedSessions = useMemo(() => {
    const ids = new Set(selectedSessionIds);
    return visibleSessions.filter((session) => ids.has(session.session_id));
  }, [selectedSessionIds, visibleSessions]);

  const selectionBatchId = useMemo(() => {
    if (selectedSessions.length < 2) return null;
    const first = selectedSessions[0];
    if (!first || !first.batch_id) return null;
    return selectedSessions.every((session) => session.batch_id === first.batch_id)
      ? first.batch_id
      : null;
  }, [selectedSessions]);

  const batchCancelSessions = useMemo(() => {
    if (!batchCancelTarget) return [];
    const ids = new Set(batchCancelTarget.sessionIds);
    return sessions.filter((session) => ids.has(session.session_id));
  }, [batchCancelTarget, sessions]);

  const readinessSnapshot = useMemo<ReadinessSnapshot>(
    () => ({
      gateway: {
        status: readinessStatusOf(connection),
        url: gatewayMeta?.bind_addr,
      },
      slots: {
        status: metrics ? (metrics.draining ? "degraded" : "ready") : "checking",
        total: maxConcurrency,
        used: metrics?.running ?? 0,
        queued: metrics?.queued ?? 0,
      },
      upstream: {
        status: metrics ? (metrics.upstream_healthy ? "ready" : "degraded") : "checking",
        url: config?.upstream_url ?? metrics?.upstream_url,
        latency_ms: metrics?.upstream_p95_ms,
        error_rate_1m: metrics?.upstream_err_rate_1m,
      },
      wal: {
        status: gatewayMeta ? (gatewayMeta.sqlite_wal_ok ? "ready" : "degraded") : "checking",
      },
    }),
    [config, connection, gatewayMeta, maxConcurrency, metrics],
  );

  /* ------------------------------ stable callbacks ------------------------------ */

  const handleCloseApprovals = useCallback(() => setApprovalOpen(false), []);

  const handleRefreshSnapshot = useCallback(() => {
    void actions.refreshSnapshot();
  }, [actions]);

  const handleOpenApprovals = useCallback(
    (requestId?: string) => {
      if (requestId) {
        const request = pendingApprovals.find((item) => item.request_id === requestId);
        if (request) {
          actions.ensureSessionVisible(request.session_id);
          actions.selectSession(request.session_id);
        }
      }
      setApprovalOpen(true);
    },
    [actions, pendingApprovals],
  );

  const handleInspectApproval = useCallback(
    (requestId: string) => {
      const request = pendingApprovals.find((item) => item.request_id === requestId);
      if (request) {
        actions.ensureSessionVisible(request.session_id);
        actions.selectSession(request.session_id);
      }
      setApprovalOpen(false);
    },
    [actions, pendingApprovals],
  );

  const handleRejectAll = useCallback(async () => {
    await Promise.all(
      pendingApprovals.map((request) => actions.resolvePermission(request.request_id, "reject_once")),
    );
  }, [actions, pendingApprovals]);

  const handleResolveApproval = useCallback(
    async (requestId: string, decision: "allow_once" | "reject_once") => {
      await actions.resolvePermission(requestId, decision);
    },
    [actions],
  );

  const runBatchCancel = useCallback(
    async (batchId: string, sessionIds: string[]) => {
      actions.beginCancelBatch(batchId, sessionIds);
      await actions.confirmCancel();
    },
    [actions],
  );

  const handleCancelSession = useCallback(
    async (sessionId: string) => {
      actions.beginCancelSession(sessionId);
      await actions.confirmCancel();
    },
    [actions],
  );

  const handleConfirmSelectionCancel = useCallback(
    async (batchId: string, sessionIds: string[]) => {
      await runBatchCancel(batchId, sessionIds);
      setBatchCancelTarget(null);
      setSelectedSessionIds([]);
    },
    [runBatchCancel],
  );

  const handleFilterStatus = useCallback(
    (status: WorkerStatus | "all") => {
      actions.setFilter({ statuses: status === "all" ? [] : [status] });
    },
    [actions],
  );

  const handleToggleConflictFilter = useCallback(() => {
    actions.setFilter({ conflictOnly: !filter.conflictOnly });
  }, [actions, filter.conflictOnly]);

  const handleHistoryQueryChange = useCallback(
    (next: HistoryFilters) => {
      actions.setFilter({
        search: next.query,
        statuses: next.status === "all" ? [] : [next.status],
        mode: next.mode,
      });
    },
    [actions],
  );

  const openSelectionCancel = () => {
    if (!selectionBatchId || selectedSessions.length < 2) return;
    setBatchCancelTarget({
      batchId: selectionBatchId,
      sessionIds: selectedSessions.map((session) => session.session_id),
    });
  };

  /* ------------------------------ focus + keyboard ------------------------------ */

  useEffect(() => {
    if (!helpOpen) return;
    helpCloseRef.current?.focus();
  }, [helpOpen]);

  useEffect(() => {
    if (selectedSessionId || visibleSessions.length === 0) return;
    const first = visibleSessions[0];
    if (first) actions.selectSession(first.session_id);
  }, [actions, selectedSessionId, visibleSessions]);

  useEffect(() => {
    if (!helpOpen && batchCancelTarget === null) return;
    const onEscapeCapture = (event: KeyboardEvent) => {
      // Chinese IME guard: composing keys and legacy keyCode 229 must never
      // be treated as Escape.
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (helpOpen) {
        setHelpOpen(false);
        return;
      }
      setBatchCancelTarget(null);
    };
    window.addEventListener("keydown", onEscapeCapture, true);
    return () => window.removeEventListener("keydown", onEscapeCapture, true);
  }, [batchCancelTarget, helpOpen]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // Chinese IME guard: composing keys, legacy keyCode 229 and the
      // Safari/Chrome "Process" sentinel must never trigger a shortcut.
      if (
        event.isComposing ||
        event.keyCode === 229 ||
        event.key === "Process"
      ) {
        return;
      }

      const editableTarget = isEditableTarget(event.target);

      if (event.key === "Escape") {
        if (helpOpen || batchCancelTarget !== null || approvalOpen) return;
        if (document.querySelector(".dsn-stream__action--confirm")) return;
        if (cancelConfirm !== null) {
          event.preventDefault();
          actions.dismissCancel();
          return;
        }
        if (focusMode) {
          event.preventDefault();
          actions.setFocusMode(false);
          return;
        }
        const active = document.activeElement;
        if (active instanceof HTMLElement && isEditableTarget(active)) {
          event.preventDefault();
          active.blur();
        }
        return;
      }

      if (editableTarget) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;

      // Half-width "?" and Chinese full-width "？" both open the shortcut sheet.
      if (event.key === "?" || event.key === "\uFF1F") {
        if (helpOpen) {
          event.preventDefault();
          setHelpOpen(false);
          return;
        }
        if (batchCancelTarget !== null || approvalOpen) return;
        event.preventDefault();
        setHelpOpen(true);
        return;
      }

      if (helpOpen || batchCancelTarget !== null) return;
      if (event.shiftKey) return;

      const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
      if (approvalOpen && key !== "a") return;

      switch (key) {
        case "j":
        case "k": {
          // Walk only the leaves the tree currently renders: children of a
          // collapsed batch are hidden and must not steal selection.
          const navigable = visibleSessions.filter(
            (session) =>
              !(session.batch_id && collapsedBatches[session.batch_id] === true),
          );
          if (navigable.length === 0) return;
          const currentIndex = navigable.findIndex(
            (session) => session.session_id === selectedSessionId,
          );
          const step = key === "j" ? 1 : -1;
          const nextIndex =
            currentIndex === -1
              ? step === 1
                ? 0
                : navigable.length - 1
              : (currentIndex + step + navigable.length) % navigable.length;
          const next = navigable[nextIndex];
          if (next) actions.selectSession(next.session_id);
          event.preventDefault();
          return;
        }
        case "ArrowLeft":
        case "ArrowRight": {
          // If focus already sits inside the tree, its own handler owns the key.
          const active = document.activeElement;
          if (
            active instanceof HTMLElement &&
            active.closest('[role="tree"], [role="treeitem"]')
          ) {
            return;
          }
          if (!selectedSession?.batch_id) return;
          event.preventDefault();
          actions.setBatchCollapsed(
            selectedSession.batch_id,
            key === "ArrowLeft",
          );
          return;
        }
        case "a":
          event.preventDefault();
          setApprovalOpen((open) => !open);
          return;
        case "f":
          event.preventDefault();
          actions.setFocusMode(!focusMode);
          return;
        case "t": {
          event.preventDefault();
          const root = workspaceRef.current;
          if (!root) return;
          const pill = root.querySelector<HTMLButtonElement>(".dsn-stream__tail-pill");
          if (pill) {
            pill.click();
            return;
          }
          const scroller = root.querySelector<HTMLElement>(".dsn-stream__scroll");
          if (!scroller) return;
          const maxScroll = scroller.scrollHeight - scroller.clientHeight;
          if (maxScroll <= 32) return;
          scroller.scrollTop = Math.max(0, maxScroll - 48);
          scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
          return;
        }
        case "/": {
          event.preventDefault();
          if (mode === "history") {
            const historyInput = workspaceRef.current?.querySelector<HTMLInputElement>(
              ".dsn-history__search input",
            );
            if (historyInput) {
              historyInput.focus();
              historyInput.select();
              return;
            }
          }
          const liveInput = liveSearchRef.current;
          if (liveInput) {
            liveInput.focus();
            liveInput.select();
          }
          return;
        }
        default:
          return;
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    actions,
    approvalOpen,
    batchCancelTarget,
    cancelConfirm,
    focusMode,
    helpOpen,
    collapsedBatches,
    mode,
    selectedSession,
    selectedSessionId,
    visibleSessions,
  ]);

  /* --------------------------------- rendering --------------------------------- */

  const workspaceClass =
    mode === "history" || sessions.length === 0
      ? "dsn-app__workspace dsn-app__workspace--single"
      : "dsn-app__workspace";

  const bannerText = gapExceeded
    ? resolve(syncNotice?.messageRef, syncNotice?.message) || t("banner.gapBody")
    : t("banner.resyncBody");

  return (
    <div className="dsn-app" data-focus-mode={focusMode ? "true" : "false"}>
      <style>{APP_CSS}</style>

      <TopBar
        mode={mode}
        onModeChange={setMode}
        pendingApprovalCount={pendingCount}
        onOpenApprovals={() => handleOpenApprovals()}
        maxConcurrency={maxConcurrency}
        runningCount={topologyMetrics.running}
        onMaxConcurrencyChange={actions.patchConcurrency}
        density={density}
        onDensityChange={actions.setDensity}
        focusMode={focusMode}
        onFocusModeChange={actions.setFocusMode}
        connection={connection}
        connectionInfo={connectionInfo}
        onReconnect={() => actions.reconnect()}
        gatewayLabel={gatewayMeta?.server ?? "DSH MCP Nexus"}
      />

      {isResyncing || gapExceeded ? (
        <div className="dsn-app__banner" data-kind={gapExceeded ? "warning" : "sync"}>
          <strong>{gapExceeded ? t("banner.gapTitle") : t("banner.resyncTitle")}</strong>
          <span className="dsn-app__banner-text" role="status" aria-live="polite">
            {bannerText}
          </span>
          <button type="button" className="dsn-app__banner-button" onClick={handleRefreshSnapshot}>
            {t("banner.resyncSnapshot")}
          </button>
          {gapExceeded ? (
            <button
              type="button"
              className="dsn-app__banner-button"
              onClick={() => {
                for (const notice of systemNotices) {
                  if (notice.kind === "sync") actions.dismissSystemNotice(notice.id);
                }
              }}
            >
              {t("banner.dismiss")}
            </button>
          ) : (
            <button type="button" className="dsn-app__banner-button" onClick={() => actions.reconnect()}>
              {t("banner.reconnect")}
            </button>
          )}
        </div>
      ) : null}

      {errorNotice ? (
        <div className="dsn-app__banner" data-kind="error" role="alert">
          <strong>{t("banner.gatewayError")}</strong>
          <span className="dsn-app__banner-text" title={resolve(errorNotice.messageRef, errorNotice.message)}>
            {resolve(errorNotice.messageRef, errorNotice.message)}
          </span>
          <button
            type="button"
            className="dsn-app__banner-button"
            onClick={() => actions.dismissSystemNotice(errorNotice.id)}
          >
            {t("banner.dismiss")}
          </button>
        </div>
      ) : null}

      {connectionDegraded && !isResyncing && !gapExceeded ? (
        <div className="dsn-app__banner" data-kind="offline">
          <strong>
            {connection === "offline_manual" ? t("banner.offlineTitle") : t("banner.reconnectingTitle")}
          </strong>
          <span className="dsn-app__banner-text" role="status" aria-live="polite">
            {connection === "offline_manual"
              ? t("banner.offlineBody")
              : t("banner.reconnectingBody", { attempt: reconnectAttempt })}
          </span>
          <button
            type="button"
            className="dsn-app__banner-button"
            onClick={() => actions.reconnect()}
          >
            {t("banner.reconnect")}
          </button>
        </div>
      ) : null}

      {!focusMode ? (
        <HealthStrip
          metrics={metrics}
          metricsRing={metricsRing}
          conflicts={conflicts}
          onFilterConflicts={handleToggleConflictFilter}
        />
      ) : null}

      <main className={workspaceClass} ref={workspaceRef}>
        {mode === "history" ? (
          <HistoryReplay
            sessions={sessions}
            selectedSessionId={selectedSessionId}
            events={streamEvents}
            density={density}
            loading={connection === "hydrating"}
            eventsLoading={selectedSessionId ? eventsLoading[selectedSessionId] ?? false : false}
            onSelectSession={actions.selectSession}
            onQueryChange={handleHistoryQueryChange}
            className="dsn-app__history"
          />
        ) : sessions.length === 0 ? (
          <div className="dsn-app__empty">
            <EmptyReadiness
              snapshot={readinessSnapshot}
              connectionStatus={connection}
              connection={connection}
              gatewayUrl={gatewayMeta?.bind_addr}
              upstreamUrl={config?.upstream_url}
              maxConcurrency={maxConcurrency}
              running={metrics?.running ?? 0}
              queued={metrics?.queued ?? 0}
              checkedAtMs={snapshotLoadedAt ?? undefined}
              onRetry={handleRefreshSnapshot}
              onReconnect={() => actions.reconnect()}
            />
          </div>
        ) : (
          <>
            <section className="dsn-app__lane-pane" aria-label={t("app.workspace.liveAria")}>
              <div className="dsn-app__lane-toolbar">
                <label className="dsn-app__search">
                  <span className="dsn-app__search-label">{t("lanes.filterLabel")}</span>
                  <input
                    ref={liveSearchRef}
                    type="search"
                    value={filter.search}
                    onChange={(event) => actions.setFilter({ search: event.target.value })}
                    placeholder={t("lanes.searchPlaceholder")}
                    aria-label={t("lanes.searchAria")}
                  />
                </label>
                <button
                  type="button"
                  className="dsn-app__toolbar-button"
                  onClick={actions.resetFilter}
                >
                  {t("action.reset")}
                </button>
                <button
                  type="button"
                  className="dsn-app__toolbar-button dsn-app__toolbar-button--danger"
                  onClick={openSelectionCancel}
                  disabled={selectionBatchId === null}
                  title={
                    selectionBatchId
                      ? t("lanes.cancelSelectedTitle.valid", { batch: selectionBatchId })
                      : t("lanes.cancelSelectedTitle.invalid")
                  }
                >
                  {t("lanes.cancelSelected", { count: selectedSessions.length })}
                </button>
              </div>
              <div className="dsn-app__lane-body">
                <TopologySwimlanes
                  sessions={visibleSessions}
                  metrics={topologyMetrics}
                  density={density}
                  batches={batches}
                  conflicts={conflicts}
                  selectedSessionId={selectedSessionId}
                  selectedSessionIds={selectedSessionIds}
                  onSelectSession={actions.selectSession}
                  onSelectionChange={setSelectedSessionIds}
                  onCancelBatch={runBatchCancel}
                  onFilterStatus={handleFilterStatus}
                  conflictFilterActive={filter.conflictOnly}
                  onToggleConflictFilter={handleToggleConflictFilter}
                  emptyMessage={t("lanes.empty")}
                />
              </div>
            </section>

            <section className="dsn-app__detail-pane" aria-label={t("app.workspace.detailAria")}>
              <SessionDetailStream
                session={selectedSession}
                events={streamEvents}
                pendingApproval={pendingApproval}
                density={density}
                batchSessions={batchSessions}
                onCancelSession={handleCancelSession}
                onCancelBatch={runBatchCancel}
                onOpenApprovals={handleOpenApprovals}
                onResolveApproval={handleResolveApproval}
                cancellingSessionIds={cancellingSessionIds}
                emptyMessage={
                  selectedSession ? t("stream.emptySession") : t("stream.selectLane")
                }
              />
            </section>
          </>
        )}
      </main>

      <ApprovalDrawer
        open={approvalOpen}
        approvals={pendingApprovals}
        onClose={handleCloseApprovals}
        onResolve={handleResolveApproval}
        onDismiss={handleRefreshSnapshot}
        onInspect={handleInspectApproval}
        onRejectAll={handleRejectAll}
        cancellingSessionIds={cancellingSessionIds}
      />

      <BatchCancelDialog
        open={batchCancelTarget !== null}
        batchId={batchCancelTarget?.batchId ?? ""}
        sessions={batchCancelSessions}
        onClose={() => setBatchCancelTarget(null)}
        onConfirm={handleConfirmSelectionCancel}
      />

      {helpOpen ? (
        <div
          className="dsn-app__help-backdrop"
          onClick={(event) => {
            if (event.target === event.currentTarget) setHelpOpen(false);
          }}
        >
          <section
            className="dsn-app__help"
            role="dialog"
            aria-modal="true"
            aria-labelledby="dsn-app-shortcuts-title"
          >
            <div className="dsn-app__help-head">
              <h2 className="dsn-app__help-title" id="dsn-app-shortcuts-title">
                {t("shortcuts.title")}
              </h2>
              <button
                ref={helpCloseRef}
                type="button"
                className="dsn-app__help-close"
                onClick={() => setHelpOpen(false)}
                aria-label={t("shortcuts.closeAria")}
              >
                {t("shortcuts.close")}
              </button>
            </div>
            <dl className="dsn-app__shortcuts">
              <div className="dsn-app__shortcut">
                <dt><kbd>J</kbd> / <kbd>K</kbd></dt>
                <dd>{t("shortcuts.nextPrev")}</dd>
              </div>
              <div className="dsn-app__shortcut">
                <dt><kbd>←</kbd> / <kbd>→</kbd></dt>
                <dd>{t("shortcuts.collapseExpandBatch")}</dd>
              </div>
              <div className="dsn-app__shortcut">
                <dt><kbd>A</kbd></dt>
                <dd>{t("shortcuts.approval")}</dd>
              </div>
              <div className="dsn-app__shortcut">
                <dt><kbd>F</kbd></dt>
                <dd>{t("shortcuts.focus")}</dd>
              </div>
              <div className="dsn-app__shortcut">
                <dt><kbd>T</kbd></dt>
                <dd>{t("shortcuts.tail")}</dd>
              </div>
              <div className="dsn-app__shortcut">
                <dt><kbd>/</kbd></dt>
                <dd>{t("shortcuts.search")}</dd>
              </div>
              <div className="dsn-app__shortcut">
                <dt><kbd>?</kbd></dt>
                <dd>{t("shortcuts.help")}</dd>
              </div>
              <div className="dsn-app__shortcut">
                <dt><kbd>Esc</kbd></dt>
                <dd>{t("shortcuts.escape")}</dd>
              </div>
            </dl>
            <p className="dsn-app__help-note">
              {t("shortcuts.imeNote")}
            </p>
          </section>
        </div>
      ) : null}

      <section
        className="toast-region"
        aria-label={t("app.notificationsAria")}
        aria-live="polite"
        aria-relevant="additions"
      >
        {toasts.map((toast) => (
          <div
            key={toast.id}
            className="toast dsn-app__toast"
            data-tone={toast.tone}
            data-kind={toast.kind}
            role="status"
          >
            <div className="dsn-app__toast-body">
              <strong className="dsn-app__toast-title">
                {resolve(toast.titleRef, toast.title)}
              </strong>
              {toast.message || toast.messageRef ? (
                <span className="dsn-app__toast-message">
                  {resolve(toast.messageRef, toast.message)}
                </span>
              ) : null}
            </div>
            <button
              type="button"
              className="dsn-app__toast-close"
              aria-label={t("toast.dismissAria", { title: resolve(toast.titleRef, toast.title) })}
              onClick={() => actions.dismissToast(toast.id)}
            >
              {t("toast.dismiss")}
            </button>
          </div>
        ))}
      </section>

      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {resolve(liveAnnouncementRef, liveAnnouncement)}
      </p>
    </div>
  );
}

/* ----------------------------------------------------------------------------
   Assembly-only styles (tokens come from styles/tokens.css)
   -------------------------------------------------------------------------- */

const APP_CSS = `
  .dsn-app {
    display: flex;
    flex-direction: column;
    width: 100%;
    height: 100vh;
    height: 100dvh;
    min-height: 0;
    overflow: hidden;
    background: var(--bg-canvas, #0B0F14);
    color: var(--text-primary, #E6EDF5);
    font-family: var(--font-sans);
  }
  .dsn-app *, .dsn-app *::before, .dsn-app *::after { box-sizing: border-box; }

  .dsn-app__banner {
    display: flex;
    align-items: center;
    gap: var(--space-2, 8px);
    flex: 0 0 auto;
    min-height: 32px;
    padding: 4px var(--panel-pad, 12px);
    border-bottom: 1px solid var(--signal-amber, #FBBF24);
    background: var(--signal-amber-tint, #33240B);
    color: var(--text-primary, #E6EDF5);
    font-size: var(--text-xs, 0.75rem);
    line-height: 1.4;
  }
  .dsn-app__banner[data-kind="sync"] {
    border-bottom-color: var(--signal-cyan, #38BDF8);
    background: var(--signal-cyan-tint, #0C2538);
  }
  .dsn-app__banner[data-kind="error"] {
    border-bottom-color: var(--signal-red, #F87171);
    background: var(--signal-red-tint, #3B1219);
  }
  .dsn-app__banner[data-kind="offline"] {
    border-bottom-color: var(--border-control, #5A718F);
    background: var(--bg-surface-elevated, #17202C);
  }
  .dsn-app__banner strong {
    flex: 0 0 auto;
    font-weight: 600;
    white-space: nowrap;
  }
  .dsn-app__banner-text {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    color: var(--text-secondary, #9FB0C4);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .dsn-app__banner-button {
    flex: 0 0 auto;
    min-height: 24px;
    padding: 0 8px;
    border: 1px solid var(--border-control, #5A718F);
    border-radius: var(--radius-xs, 2px);
    background: var(--bg-surface-inset, #080C10);
    color: var(--text-primary, #E6EDF5);
    font: inherit;
    font-size: var(--text-xs, 0.75rem);
    cursor: pointer;
  }
  .dsn-app__banner-button:hover { background: var(--bg-hover, #1D2836); }
  .dsn-app__banner-button:focus-visible,
  .dsn-app__toolbar-button:focus-visible,
  .dsn-app__help-close:focus-visible,
  .dsn-app__toast-close:focus-visible {
    outline: var(--focus-ring-width, 2px) solid var(--focus-ring, #38BDF8);
    outline-offset: 2px;
  }

  .dsn-app__workspace {
    display: grid;
    grid-template-columns: minmax(0, 40%) minmax(0, 60%);
    flex: 1 1 auto;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    background: var(--bg-canvas, #0B0F14);
  }
  .dsn-app__workspace--single { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr); }

  .dsn-app__lane-pane,
  .dsn-app__detail-pane {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    background: var(--bg-surface, #111720);
  }
  .dsn-app__lane-pane { border-right: 1px solid var(--border-default, #2D3B4E); }
  .dsn-app__lane-body,
  .dsn-app__detail-pane > * {
    flex: 1 1 auto;
    min-width: 0;
    min-height: 0;
  }
  .dsn-app__lane-body { display: flex; }
  .dsn-app__lane-body > * { flex: 1 1 auto; min-width: 0; min-height: 0; }

  .dsn-app__lane-toolbar {
    display: flex;
    align-items: center;
    gap: var(--space-2, 8px);
    flex: 0 0 auto;
    min-height: 36px;
    padding: 4px var(--space-3, 12px);
    border-bottom: 1px solid var(--border-default, #2D3B4E);
    background: var(--bg-surface, #111720);
  }
  .dsn-app__search {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: 1 1 auto;
    min-width: 0;
  }
  .dsn-app__search-label {
    color: var(--text-muted, #8A9DB2);
    font-size: 11px;
    letter-spacing: 0.04em;
    text-transform: uppercase;
  }
  .dsn-app__search input {
    flex: 1 1 auto;
    min-width: 0;
    height: 26px;
    padding: 0 8px;
    border: 1px solid var(--border-control, #5A718F);
    border-radius: var(--radius-xs, 2px);
    background: var(--bg-surface-inset, #080C10);
    color: var(--text-primary, #E6EDF5);
    font: inherit;
    font-size: var(--text-xs, 0.75rem);
  }
  .dsn-app__search input:focus-visible {
    outline: var(--focus-ring-width, 2px) solid var(--focus-ring, #38BDF8);
    outline-offset: 1px;
  }
  .dsn-app__toolbar-button {
    flex: 0 0 auto;
    min-height: 26px;
    padding: 0 8px;
    border: 1px solid var(--border-control, #5A718F);
    border-radius: var(--radius-xs, 2px);
    background: transparent;
    color: var(--text-secondary, #9FB0C4);
    font: inherit;
    font-size: var(--text-xs, 0.75rem);
    cursor: pointer;
  }
  .dsn-app__toolbar-button:hover { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
  .dsn-app__toolbar-button:disabled { opacity: 0.55; cursor: not-allowed; }
  .dsn-app__toolbar-button--danger {
    border-color: var(--signal-red, #F87171);
    color: var(--signal-red-text, #FCA5A5);
  }

  .dsn-app__empty { display: flex; flex: 1 1 auto; width: 100%; min-height: 0; overflow: auto; }
  .dsn-app__empty > .dsn-empty { flex: 1 1 auto; }
  .dsn-app__history { min-height: 0; height: 100%; }

  .dsn-app__help-backdrop {
    position: fixed;
    inset: 0;
    z-index: calc(var(--z-toast, 300) + 100);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: var(--space-4, 16px);
    background: var(--bg-backdrop, rgba(8, 12, 16, 0.72));
  }
  .dsn-app__help {
    width: min(520px, 100%);
    max-height: calc(100dvh - 48px);
    overflow: auto;
    padding: var(--space-4, 16px);
    border: 1px solid var(--border-default, #2D3B4E);
    border-radius: var(--radius-md, 6px);
    background: var(--bg-surface-elevated, #17202C);
    color: var(--text-primary, #E6EDF5);
    box-shadow: var(--shadow-popover, 0 8px 24px rgba(0, 0, 0, 0.48));
  }
  .dsn-app__help-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3, 12px);
  }
  .dsn-app__help-title { margin: 0; font-size: var(--text-md, 1rem); font-weight: 600; }
  .dsn-app__help-close {
    min-height: 26px;
    padding: 0 8px;
    border: 1px solid var(--border-control, #5A718F);
    border-radius: var(--radius-xs, 2px);
    background: transparent;
    color: var(--text-secondary, #9FB0C4);
    font: inherit;
    font-size: var(--text-xs, 0.75rem);
    cursor: pointer;
  }
  .dsn-app__help-close:hover { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
  .dsn-app__shortcuts { margin: var(--space-3, 12px) 0 0; }
  .dsn-app__shortcut {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--space-3, 12px);
    padding: 5px 0;
    border-bottom: 1px solid var(--border-subtle, #1F2A37);
    font-size: var(--text-xs, 0.75rem);
  }
  .dsn-app__shortcut:last-child { border-bottom: 0; }
  .dsn-app__shortcut dt { flex: 0 0 auto; min-width: 72px; white-space: nowrap; color: var(--text-primary, #E6EDF5); font-family: var(--font-mono); font-variant-numeric: tabular-nums; }
  .dsn-app__shortcut dd { margin: 0; color: var(--text-secondary, #9FB0C4); font-size: var(--text-xs, 0.75rem); line-height: 1.5; text-align: right; }
  .dsn-app__shortcut kbd {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 18px;
    height: 18px;
    padding: 0 4px;
    border: 1px solid var(--border-control, #5A718F);
    border-radius: var(--radius-xs, 2px);
    background: var(--bg-surface-inset, #080C10);
    color: var(--text-secondary, #9FB0C4);
    font-family: var(--font-mono);
    font-size: 11px;
  }
  .dsn-app__help-note {
    margin: var(--space-3, 12px) 0 0;
    color: var(--text-muted, #8A9DB2);
    font-size: var(--text-xs, 0.75rem);
    line-height: 1.5;
  }

  .dsn-app__toast { display: flex; align-items: flex-start; gap: var(--space-2, 8px); }
  .dsn-app__toast-body { display: flex; flex-direction: column; gap: 2px; flex: 1 1 auto; min-width: 0; }
  .dsn-app__toast-title { font-size: var(--text-xs, 0.75rem); font-weight: 600; }
  .dsn-app__toast-message {
    overflow-wrap: anywhere;
    color: var(--text-secondary, #9FB0C4);
    font-size: var(--text-xs, 0.75rem);
    line-height: 1.45;
  }
  .dsn-app__toast-close {
    flex: 0 0 auto;
    min-height: 22px;
    padding: 0 6px;
    border: 1px solid var(--border-subtle, #1F2A37);
    border-radius: var(--radius-xs, 2px);
    background: transparent;
    color: var(--text-muted, #8A9DB2);
    font: inherit;
    font-size: 11px;
    cursor: pointer;
  }
  .dsn-app__toast-close:hover { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }

  @media (max-width: 1023px) {
    .dsn-app { height: auto; min-height: 100vh; min-height: 100dvh; overflow: visible; }
    .dsn-app__workspace {
      grid-template-columns: minmax(0, 1fr);
      grid-template-rows: minmax(240px, 44vh) minmax(320px, 1fr);
      overflow: visible;
    }
    .dsn-app__lane-pane { border-right: 0; border-bottom: 1px solid var(--border-default, #2D3B4E); }
  }

  @media (min-width: 1024px) {
    .dsn-app[data-focus-mode="true"] .dsn-app__workspace:not(.dsn-app__workspace--single) {
      grid-template-columns: minmax(260px, 30%) minmax(0, 70%);
    }
  }
  .dsn-app[data-focus-mode="true"] .dsn-topology__flow { display: none; }

  @media (prefers-reduced-motion: reduce) {
    .dsn-app__banner-button,
    .dsn-app__toolbar-button,
    .dsn-app__toast-close { transition: none !important; }
  }
`;