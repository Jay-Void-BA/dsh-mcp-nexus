import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent } from "react";

import { ApprovalDrawer } from "./components/ApprovalDrawer";
import { EmptyReadiness } from "./components/EmptyReadiness";
import { HealthStrip } from "./components/HealthStrip";
import { HistoryReplay } from "./components/HistoryReplay";
import { BatchCancelDialog, SessionDetailStream } from "./components/SessionDetailStream";
import { TokenAuthModal } from "./components/TokenAuthModal";
import { TopBar } from "./components/TopBar";
import { TopologySwimlanes } from "./components/TopologySwimlanes";
import { useI18n } from "./i18n";
import type { ConnectionInfo, ReadinessSnapshot, TopologyMetrics } from "./components/types";
import {
  collectCancellingSessionIds,
  createStreamEventCache,
  deriveBannerState,
  gatewayHealth,
  isEditableTarget,
  isFilterActive,
  isWorkerStatus,
  pruneSelection,
  readinessStatusOf,
  routeShortcut,
  selectionBatchId as computeSelectionBatchId,
  statusKey,
  statusSelectValue,
  toStreamEvents,
  upstreamHealth,
  type ShortcutIntent,
} from "./appModel";
import {
  selectBatches,
  selectConfig,
  selectConflicts,
  selectConnection,
  selectFilter,
  selectGatewayMeta,
  selectMetrics,
  selectMetricsRing,
  selectPendingApprovalCount,
  selectSelectedSessionEvents,
  selectSessions,
  selectVisibleSessions,
  useAuthState,
  useConsoleActions,
  useConsoleSelector,
} from "./store";
import type { ConsoleState } from "./store";
import { WORKER_STATUSES } from "./types";
import type { ConsoleView, WorkerStatus } from "./types";

/* ----------------------------------------------------------------------------
   Narrow per-field selectors (P0-5): one subscription per field, no whole-tree
   store subscription. Module-level so selector identity stays stable.
   -------------------------------------------------------------------------- */

const selectResyncing = (state: ConsoleState) => state.resyncing;
const selectReconnectAttempt = (state: ConsoleState) => state.reconnectAttempt;
const selectLastSeq = (state: ConsoleState) => state.lastSeq;
const selectSnapshotLoadedAt = (state: ConsoleState) => state.snapshotLoadedAt;
const selectAuthRequired = (state: ConsoleState) => state.authRequired;
const selectPendingApprovals = (state: ConsoleState) => state.pendingApprovals;
const selectSelectedSessionId = (state: ConsoleState) => state.selectedSessionId;
const selectEventsLoading = (state: ConsoleState) => state.eventsLoading;
const selectEventsHasMore = (state: ConsoleState) => state.eventsHasMore;
const selectLoadingOlder = (state: ConsoleState) => state.loadingOlder;
const selectDensity = (state: ConsoleState) => state.density;
const selectFocusMode = (state: ConsoleState) => state.focusMode;
const selectCancelConfirm = (state: ConsoleState) => state.cancelConfirm;
const selectToasts = (state: ConsoleState) => state.toasts;
const selectLiveAnnouncement = (state: ConsoleState) => state.liveAnnouncement;
const selectLiveAnnouncementRef = (state: ConsoleState) => state.liveAnnouncementRef;
const selectSystemNotices = (state: ConsoleState) => state.systemNotices;
const selectCancellingSessions = (state: ConsoleState) => state.cancellingSessions;
const selectCollapsedBatches = (state: ConsoleState) => state.collapsedBatches;
const selectSnapshotError = (state: ConsoleState) => state.snapshotError;
const selectSnapshotLoading = (state: ConsoleState) => state.snapshotLoading;





/* ----------------------------------------------------------------------------
   Application assembly
   -------------------------------------------------------------------------- */

export default function App() {
  const { t, resolve } = useI18n();
  const actions = useConsoleActions();
  const authState = useAuthState();
  const authRequired = useConsoleSelector(selectAuthRequired);
  const connection = useConsoleSelector(selectConnection);
  const resyncing = useConsoleSelector(selectResyncing);
  const reconnectAttempt = useConsoleSelector(selectReconnectAttempt);
  const lastSeq = useConsoleSelector(selectLastSeq);
  const snapshotLoadedAt = useConsoleSelector(selectSnapshotLoadedAt);
  const snapshotError = useConsoleSelector(selectSnapshotError);
  const snapshotLoading = useConsoleSelector(selectSnapshotLoading);
  const config = useConsoleSelector(selectConfig);
  const gatewayMeta = useConsoleSelector(selectGatewayMeta);
  const metrics = useConsoleSelector(selectMetrics);
  const metricsRing = useConsoleSelector(selectMetricsRing);
  const sessions = useConsoleSelector(selectSessions);
  const batches = useConsoleSelector(selectBatches);
  const pendingApprovals = useConsoleSelector(selectPendingApprovals);
  const conflicts = useConsoleSelector(selectConflicts);
  const selectedSessionId = useConsoleSelector(selectSelectedSessionId);
  const eventsLoading = useConsoleSelector(selectEventsLoading);
  const eventsHasMore = useConsoleSelector(selectEventsHasMore);
  const loadingOlder = useConsoleSelector(selectLoadingOlder);
  const filter = useConsoleSelector(selectFilter);
  const density = useConsoleSelector(selectDensity);
  const focusMode = useConsoleSelector(selectFocusMode);
  const cancelConfirm = useConsoleSelector(selectCancelConfirm);
  const toasts = useConsoleSelector(selectToasts);
  const liveAnnouncement = useConsoleSelector(selectLiveAnnouncement);
  const liveAnnouncementRef = useConsoleSelector(selectLiveAnnouncementRef);
  const systemNotices = useConsoleSelector(selectSystemNotices);
  const cancellingSessions = useConsoleSelector(selectCancellingSessions);
  const collapsedBatches = useConsoleSelector(selectCollapsedBatches);

  const visibleSessions = useConsoleSelector(selectVisibleSessions);
  const pendingCount = useConsoleSelector(selectPendingApprovalCount);
  const selectedEvents = useConsoleSelector(selectSelectedSessionEvents);

  const [mode, setMode] = useState<ConsoleView>("live");
  const [approvalOpen, setApprovalOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [authAttempted, setAuthAttempted] = useState(false);
  const [selectedSessionIds, setSelectedSessionIds] = useState<string[]>([]);
  const [batchCancelTarget, setBatchCancelTarget] = useState<{
    batchId: string;
    sessionIds: string[];
  } | null>(null);

  const workspaceRef = useRef<HTMLElement | null>(null);
  const liveSearchRef = useRef<HTMLInputElement | null>(null);
  const helpCloseRef = useRef<HTMLButtonElement | null>(null);
  const [streamCache] = useState(createStreamEventCache);
  const authRisingEdgeRef = useRef(authRequired);

  const cacheSessionRef = useRef<string | null>(selectedSessionId);

  const banner = useMemo(
    () => deriveBannerState({ connection, resyncing, notices: systemNotices }),
    [connection, resyncing, systemNotices],
  );
  const { gapExceeded, errorNotice, showSync, showError, showOffline, syncKind, syncNotice } = banner;

  const cancellingSessionIds = useMemo(
    () => collectCancellingSessionIds(cancellingSessions, sessions),
    [cancellingSessions, sessions],
  );

  const selectedSession = useMemo(
    () => sessions.find((session) => session.session_id === selectedSessionId) ?? null,
    [sessions, selectedSessionId],
  );

  const streamEvents = useMemo(() => {
    if (cacheSessionRef.current !== selectedSessionId) {
      cacheSessionRef.current = selectedSessionId;
      streamCache.clear();
    }
    return toStreamEvents(selectedEvents, streamCache);
  }, [selectedEvents, selectedSessionId]);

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

  const selectionBatchId = useMemo(
    () => computeSelectionBatchId(selectedSessions),
    [selectedSessions],
  );

  // P2-4: drop selected ids whose sessions disappeared from this snapshot.
  useEffect(() => {
    setSelectedSessionIds((previous) => pruneSelection(previous, sessions));
  }, [sessions]);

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

  const handleLoadOlderEvents = useCallback(() => {
    if (!selectedSessionId) return;
    void actions.loadOlderEvents(selectedSessionId);
  }, [actions, selectedSessionId]);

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

  const handleStatusSelect = useCallback(
    (event: ChangeEvent<HTMLSelectElement>) => {
      const value = event.target.value;
      handleFilterStatus(value === "all" || !isWorkerStatus(value) ? "all" : value);
    },
    [handleFilterStatus],
  );

  const handleSearchChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      actions.setFilter({ search: event.target.value });
    },
    [actions],
  );

  const handleToggleConflictFilter = useCallback(() => {
    actions.setFilter({ conflictOnly: !filter.conflictOnly });
  }, [actions, filter.conflictOnly]);

  const handleResetFilter = useCallback(() => actions.resetFilter(), [actions]);

  const handleSubmitAuthToken = useCallback(
    async (token: string) => {
      setAuthAttempted(true);
      await actions.submitAuthToken(token);
    },
    [actions],
  );

  const handleClearAuthToken = useCallback(async () => {
    setAuthAttempted(false);
    actions.clearAuthToken();
  }, [actions]);

  const handleCloseAuthModal = useCallback(() => setAuthModalOpen(false), []);

  const handleOpenAuthModal = useCallback(() => {
    setAuthAttempted(false);
    setAuthModalOpen(true);
  }, []);

  const handleCloseBatchCancel = useCallback(() => setBatchCancelTarget(null), []);

  const handleReconnect = useCallback(() => actions.reconnect(), [actions]);

  const handleDismissSyncNotices = useCallback(() => {
    for (const notice of systemNotices) {
      if (notice.kind === "sync") actions.dismissSystemNotice(notice.id);
    }
  }, [actions, systemNotices]);

  const openSelectionCancel = useCallback(() => {
    if (!selectionBatchId || selectedSessions.length < 2) return;
    setBatchCancelTarget({
      batchId: selectionBatchId,
      sessionIds: selectedSessions.map((session) => session.session_id),
    });
  }, [selectedSessions, selectionBatchId]);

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
    if (authRequired && !authRisingEdgeRef.current) setAuthModalOpen(true);
    authRisingEdgeRef.current = authRequired;
  }, [authRequired]);

  useEffect(() => {
    if (authAttempted && !authRequired && !authState.unauthorized) {
      setAuthModalOpen(false);
      setAuthAttempted(false);
    }
  }, [authAttempted, authRequired, authState.unauthorized]);

  const runShortcutIntent = useCallback(
    (intent: ShortcutIntent) => {
      switch (intent.type) {
        case "help-open":
          setHelpOpen(true);
          return;
        case "help-close":
          setHelpOpen(false);
          return;
        case "select-session":
          actions.selectSession(intent.sessionId);
          return;
        case "batch-collapsed":
          actions.setBatchCollapsed(intent.batchId, intent.collapsed);
          return;
        case "approvals-toggle":
          setApprovalOpen((open) => !open);
          return;
        case "focus-mode":
          actions.setFocusMode(intent.enabled);
          return;
        case "cancel-dismiss":
          actions.dismissCancel();
          return;
        case "focus-blur": {
          const active = document.activeElement;
          if (active instanceof HTMLElement) active.blur();
          return;
        }
        case "tail": {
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
        case "search": {
          const historyInput = workspaceRef.current?.querySelector<HTMLInputElement>(
            ".dsn-history__search input",
          );
          if (historyInput) {
            historyInput.focus();
            historyInput.select();
            return;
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
    },
    [actions],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const active = document.activeElement;
      const intent = routeShortcut({
        key: event.key,
        keyCode: event.keyCode,
        isComposing: event.isComposing,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        editableTarget: isEditableTarget(event.target),
        activeInTree:
          active instanceof HTMLElement &&
          active.closest('[role="tree"], [role="treeitem"]') !== null,
        activeElementEditable: isEditableTarget(active),
        helpOpen,
        approvalOpen,
        batchCancelOpen: batchCancelTarget !== null,
        cancelConfirmOpen: cancelConfirm !== null,
        dialogOpen: authModalOpen,
        focusMode,
        streamConfirmPresent: document.querySelector(".dsn-stream__action--confirm") !== null,
        selectedSessionId,
        selectedBatchId: selectedSession?.batch_id ?? null,
        visibleSessions,
        collapsedBatches,
      });
      if (!intent) return;
      event.preventDefault();
      runShortcutIntent(intent);
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    approvalOpen,
    authModalOpen,
    batchCancelTarget,
    cancelConfirm,
    collapsedBatches,
    focusMode,
    helpOpen,
    runShortcutIntent,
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
        onOpenApprovals={handleOpenApprovals}
        maxConcurrency={maxConcurrency}
        runningCount={topologyMetrics.running}
        onMaxConcurrencyChange={actions.patchConcurrency}
        density={density}
        onDensityChange={actions.setDensity}
        focusMode={focusMode}
        onFocusModeChange={actions.setFocusMode}
        connection={connection}
        connectionInfo={connectionInfo}
        onReconnect={handleReconnect}
        gatewayLabel={gatewayMeta?.server ?? t("app.brand")}
        auth={authState}
        onOpenTokenAuth={handleOpenAuthModal}
        onClearToken={handleClearAuthToken}
      />

      {showSync ? (
        <div className="dsn-app__banner" data-kind={syncKind}>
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
              onClick={handleDismissSyncNotices}
            >
              {t("banner.dismiss")}
            </button>
          ) : (
            <button type="button" className="dsn-app__banner-button" onClick={handleReconnect}>
              {t("banner.reconnect")}
            </button>
          )}
        </div>
      ) : null}

      {authRequired || authState.unauthorized ? (
        <div className="dsn-app__banner" data-kind="auth" role="alert">
          <strong>{t("auth.requiredBanner")}</strong>
          <span className="dsn-app__banner-text">{t("auth.requiredDetail")}</span>
          <button type="button" className="dsn-app__banner-button" onClick={handleOpenAuthModal}>
            {t("auth.submit")}
          </button>
          {authState.tokenPresent ? (
            <button type="button" className="dsn-app__banner-button" onClick={handleClearAuthToken}>
              {t("auth.clear")}
            </button>
          ) : null}
        </div>
      ) : null}

      {showError && errorNotice ? (
        <div className="dsn-app__banner" data-kind="error" role="alert">
          <strong>{t("banner.gatewayError")}</strong>
          <span
            className="dsn-app__banner-text"
            title={resolve(errorNotice.messageRef, errorNotice.message)}
          >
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

      {showOffline ? (
        <div className="dsn-app__banner" data-kind="offline">
          <strong>
            {connection === "offline_manual" ? t("banner.offlineTitle") : t("banner.reconnectingTitle")}
          </strong>
          <span className="dsn-app__banner-text" role="status" aria-live="polite">
            {connection === "offline_manual"
              ? t("banner.offlineBody")
              : t("banner.reconnectingBody", { attempt: reconnectAttempt })}
          </span>
          <button type="button" className="dsn-app__banner-button" onClick={handleReconnect}>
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
            hasMoreEvents={selectedSessionId ? eventsHasMore[selectedSessionId] ?? false : false}
            loadingOlderEvents={selectedSessionId ? loadingOlder[selectedSessionId] ?? false : false}
            onLoadOlderEvents={handleLoadOlderEvents}
            maxContinuationRounds={config?.max_continuation_rounds}
            onSelectSession={actions.selectSession}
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
              authRequired={authRequired}
              onOpenTokenAuth={handleOpenAuthModal}
              snapshotError={snapshotError}
              snapshotLoading={snapshotLoading}
              onRetry={handleRefreshSnapshot}
              onReconnect={handleReconnect}
            />
          </div>
        ) : (
          <>
            <section className="dsn-app__lane-pane" aria-label={t("app.workspace.liveAria")}>
              <div
                className="dsn-app__lane-toolbar"
                role="group"
                aria-label={t("lanes.filterLabel")}
              >
                <label className="dsn-app__search">
                  <span className="dsn-app__search-label">{t("lanes.filterLabel")}</span>
                  <input
                    ref={liveSearchRef}
                    type="search"
                    value={filter.search}
                    onChange={handleSearchChange}
                    placeholder={t("lanes.searchPlaceholder")}
                    aria-label={t("lanes.searchAria")}
                  />
                </label>
                <label className="dsn-app__select">
                  <span className="sr-only">{t("lanes.filterLabel")}</span>
                  <select
                    value={statusSelectValue(filter)}
                    onChange={handleStatusSelect}
                    aria-label={t("lanes.filterLabel")}
                  >
                    <option value="all">{t("lanes.allStatuses")}</option>
                    {WORKER_STATUSES.map((status) => (
                      <option key={status} value={status}>
                        {t(statusKey(status))}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  className="dsn-app__toolbar-button"
                  aria-pressed={filter.conflictOnly}
                  data-active={filter.conflictOnly ? "true" : "false"}
                  onClick={handleToggleConflictFilter}
                  title={t("lanes.conflictFilterTitle")}
                >
                  {t("lanes.conflictsOnly")}
                </button>
                <button
                  type="button"
                  className="dsn-app__toolbar-button"
                  onClick={handleResetFilter}
                  disabled={!isFilterActive(filter)}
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
                hasMoreEvents={selectedSessionId ? eventsHasMore[selectedSessionId] ?? false : false}
                loadingOlderEvents={selectedSessionId ? loadingOlder[selectedSessionId] ?? false : false}
                onLoadOlderEvents={handleLoadOlderEvents}
                maxContinuationRounds={config?.max_continuation_rounds}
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
        onClose={handleCloseBatchCancel}
        onConfirm={handleConfirmSelectionCancel}
      />

      <TokenAuthModal
        open={authModalOpen}
        auth={authState}
        onSubmit={handleSubmitAuthToken}
        onClear={handleClearAuthToken}
        onClose={handleCloseAuthModal}
        errorMessage={authAttempted && authState.unauthorized ? t("auth.invalid") : undefined}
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
  .dsn-app__banner[data-kind="auth"] {
    border-bottom-color: var(--signal-orange, #FB923C);
    background: var(--signal-orange-tint, #361E0D);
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
    flex-wrap: wrap;
    align-items: center;
    gap: 4px var(--space-2, 8px);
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
    flex: 1 1 180px;
    min-width: 140px;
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
  .dsn-app__search input:focus-visible,
  .dsn-app__select select:focus-visible {
    outline: var(--focus-ring-width, 2px) solid var(--focus-ring, #38BDF8);
    outline-offset: 1px;
  }
  .dsn-app__select { display: flex; flex: 0 0 auto; min-width: 0; }
  .dsn-app__select select {
    height: 26px;
    max-width: 180px;
    padding: 0 6px;
    border: 1px solid var(--border-control, #5A718F);
    border-radius: var(--radius-xs, 2px);
    background: var(--bg-surface-inset, #080C10);
    color: var(--text-primary, #E6EDF5);
    font: inherit;
    font-size: var(--text-xs, 0.75rem);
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
  .dsn-app__toolbar-button[data-active="true"] {
    border-color: var(--signal-amber, #FBBF24);
    background: var(--signal-amber-tint, #33240B);
    color: var(--signal-amber, #FBBF24);
  }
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

  @media (prefers-reduced-motion: reduce) {
    .dsn-app__banner-button,
    .dsn-app__toolbar-button,
    .dsn-app__toast-close { transition: none !important; }
  }
`;