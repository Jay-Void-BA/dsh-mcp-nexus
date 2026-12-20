/* ============================================================================
   DSH MCP Nexus — English dictionary (single source of truth for all keys).

   Rules:
   - UI shell copy lives here; technical identifiers (session ids, cwd, tool
     names, model names, seq ids, HTTP codes) stay verbatim at the call site.
   - Named placeholders use {camelCase}; plural forms use explicit .one/.other
     keys so the compiler and reviewers never guess at runtime plural rules.
   - Values are intentionally flat strings. No external i18n dependency.
   ========================================================================== */

export const en = {
  /* ------------------------------------------------------------------------
     Application shell, document metadata and notifications
     ---------------------------------------------------------------------- */
  "app.title": "DSH MCP Nexus — Local Telemetry Console",
  "app.brand": "DSH MCP Nexus",
  "app.workspace.liveAria": "Live worker topology and relationship tree",
  "app.workspace.detailAria": "Selected session detail",
  "app.notificationsAria": "Notifications",
  "app.dismissNotificationAria": "Dismiss notification: {title}",

  /* ------------------------------------------------------------------------
     System banners
     ---------------------------------------------------------------------- */
  "banner.gapTitle": "Event gap exceeded",
  "banner.gapBody":
    "The gateway ring buffer moved past the last received frame. Syncing from a fresh snapshot.",
  "banner.resyncTitle": "Resyncing event stream",
  "banner.resyncBody":
    "Replaying buffered frames. Live updates resume automatically once the replay completes.",
  "banner.resyncSnapshot": "Resync snapshot",
  "banner.dismiss": "Dismiss",
  "banner.reconnect": "Reconnect",
  "banner.gatewayError": "Gateway error",
  "banner.offlineTitle": "Gateway offline",
  "banner.offlineBody":
    "Automatic reconnection stopped after repeated attempts. Reconnect to resume the live stream.",
  "banner.reconnectingTitle": "Reconnecting to gateway",
  "banner.reconnectingBody":
    "Attempt {attempt} in progress. Live frames resume once the socket reopens.",

  /* ------------------------------------------------------------------------
     Session error diagnostics
     ---------------------------------------------------------------------- */
  "errorBanner.title": "Session Error",
  "errorBanner.unknown":
    "The worker terminated with an unspecified error.",
  "errorBanner.copy": "Copy error",
  "errorBanner.copied": "Copied",
  "errorBanner.copyFailed": "Copy failed",
  "errorBanner.codeUnknown": "unknown",
  "errorBanner.stderrHeader": "Worker stderr",
  "errorBanner.stderrToggle": "Worker stderr ({lines} lines)",
  "errorBanner.stderrEmpty": "No worker stderr captured.",

  /* ------------------------------------------------------------------------
     Navigation, top bar and concurrency governance
     ---------------------------------------------------------------------- */
  "nav.live": "Live Operations",
  "nav.history": "History & Replay",
  "nav.primaryAria": "Primary view",
  "topbar.controlsAria": "Global console controls",
  "topbar.approvals": "Approvals",
  "topbar.approvalsAria.one":
    "{count} permission request awaiting approval. Open approval queue. Shortcut A",
  "topbar.approvalsAria.other":
    "{count} permission requests awaiting approval. Open approval queue. Shortcut A",
  "topbar.maxConcurrency": "Max concurrency",
  "topbar.maxConcurrencyDecreaseAria": "Decrease max concurrency",
  "topbar.maxConcurrencyIncreaseAria": "Increase max concurrency",
  "topbar.maxConcurrencyInputAria": "Max concurrency, 1 to 32",
  "topbar.concurrencySaving": "Saving concurrency",
  "topbar.drainingShort": "Draining {running}→{max}",
  "topbar.drainingTooltip":
    "Target max {max}; {running} workers are draining naturally",
  "topbar.density.aria": "Information density",
  "topbar.density.compact": "Compact",
  "topbar.density.comfortable": "Comfortable",
  "topbar.density.compactTitle": "Compact density",
  "topbar.density.comfortableTitle": "Comfortable density",
  "topbar.focus": "Focus",
  "topbar.focusTooltip": "Focus mode: hide health strip and topology bar (F)",
  "topbar.locale.aria": "Interface language",
  "topbar.locale.en": "EN",
  "topbar.locale.zh": "中",
  "topbar.locale.switchToEn": "Switch to English",
  "topbar.locale.switchToZh": "Switch to Simplified Chinese",
  "topbar.reconnect": "Reconnect",

  /* ------------------------------------------------------------------------
     Connection phases and compact diagnostics
     ---------------------------------------------------------------------- */
  "conn.connected": "Connected",
  "conn.reconnecting": "Reconnecting",
  "conn.catchingUp": "Catching up",
  "conn.disconnected": "Disconnected",
  "conn.replayedPercent": "{percent}% replayed",
  "conn.replayingFrames": "Replaying frames",
  "conn.retryIn": "Retry in {sec}s",
  "conn.gapExceeded": "Gap exceeded · snapshot required · {seq}",
  "conn.offline": "Offline · {seq}",
  "conn.manualOfflineDetail": "Manual offline mode",
  "conn.reconnectingSocketDetail": "Reconnecting WebSocket",
  "conn.catchingUpDetail": "Catching up on replay",
  "conn.drainingDetail": "Draining excess workers",
  "conn.connectedDetail": "WebSocket connected",
  "conn.noUpstreamSamples": "No upstream samples yet",
  "conn.upstreamRateLimited": "Upstream rate limited",
  "conn.lastUpstreamStatus": "Last upstream status {status}",

  /* ------------------------------------------------------------------------
     Worker status, short labels and session modes
     ---------------------------------------------------------------------- */
  "status.idle": "Idle",
  "status.queued": "Queued",
  "status.thinking": "Thinking",
  "status.tool-running": "Running tool",
  "status.awaiting-approval": "Needs approval",
  "status.completed": "Completed",
  "status.error": "Error",
  "status.cancelled": "Cancelled",
  "status.short.idle": "Idle",
  "status.short.queued": "Queued",
  "status.short.thinking": "Thinking",
  "status.short.tool-running": "Running",
  "status.short.awaiting-approval": "Approval",
  "status.short.completed": "Done",
  "status.short.error": "Error",
  "status.short.cancelled": "Cancelled",
  "mode.sync": "Sync",
  "mode.batch": "Batch",

  /* ------------------------------------------------------------------------
     Antigravity → DSH relationship tree
     ---------------------------------------------------------------------- */
  "tree.aria": "Antigravity to DSH relationship tree",
  "tree.viewportAria": "Concurrent DSH worker branches",
  "tree.root.title": "Antigravity Coordinator",
  "tree.root.bridge": "MCP Bridge · dsh-mcp-nexus",
  "tree.expandAll": "Expand all",
  "tree.collapseAll": "Collapse all",
  "tree.root.metrics": "{running}/{max} slots · Q:{queued} · {rate}/min",
  "tree.batch.title": "Batch {batch}",
  "tree.batch.progress": "{done}/{total} done",
  "tree.batch.approvals": "{count} pending",
  "tree.batch.cancelAria.one": "Cancel batch {batch}, {count} session",
  "tree.batch.cancelAria.other": "Cancel batch {batch}, {count} sessions",
  "tree.batch.expandAria": "Expand batch {batch}",
  "tree.batch.collapseAria": "Collapse batch {batch}",
  "tree.workersSummary":
    "{total} workers · {running} running · {queued} queued",
  "tree.sessionAria": "{id}, {status}, {mode}, cwd {cwd}",
  "tree.selectAria": "Select {id} for batch actions",
  "tree.filterStatusAria": "Filter swimlanes by {status}",
  "tree.toolLabel": "tool: {tool}",
  "tree.waitingSlot": "Waiting for slot",
  "tree.exitReason": "exit: {reason}",
  "tree.errorSummary": "Error: {message}",
  "tree.contextAria":
    "Context window {used} of {limit} tokens, {percent} percent",
  "tree.contextTitle": "Context {used} / {limit} tokens ({percent}%)",
  "tree.contextUnavailable": "Context window unavailable",
  "tree.subagent.preview": "subagent · {name}",
  "tree.subagent.chip": "subagent",
  "tree.subagent.aria": "Open subagent tool call for {name}",
  "tree.emptyWorkers": "No active workers. New dispatches will appear here.",

  /* ------------------------------------------------------------------------
     Global actions (approval-specific verbs live under approval.*)
     ---------------------------------------------------------------------- */
  "action.cancel": "Cancel",
  "action.confirmCancelCountdown": "Confirm cancel? ({sec}s)",
  "action.cancelling": "Cancelling...",
  "action.cancelBatch": "Cancel batch",
  "action.reset": "Reset",
  "action.keepRunning": "Keep running",
  "action.reconnect": "Reconnect",
  "action.recheck": "Recheck",
  "action.dismiss": "Dismiss",
  "action.close": "Close",
  "action.copy": "Copy",
  "action.copied": "Copied",
  "action.copyFailed": "Copy failed",
  "action.copyId": "Copy ID",
  "action.copiedId": "ID copied",
  "action.copyJson": "Copy JSON",
  "action.copiedJson": "JSON copied",
  "action.remove": "Remove",
  "action.go": "Go",
  "action.keepPending": "Keep pending",
  "action.openQueue": "Open queue",
  "action.pause": "Pause",
  "action.resume": "Resume",
  "action.showFullOutput": "Show full output ({bytes})",
  "action.collapseOutput": "Collapse output",
  "action.showFullArguments": "Show full arguments",
  "action.collapseArguments": "Collapse arguments",
  "action.expandDetails": "Expand health details",
  "action.collapseDetails": "Collapse health details",
  "action.refreshSnapshot": "Resync snapshot",
  "action.inspect": "Inspect",
  "action.exportJsonl": "Export JSONL",

  /* ------------------------------------------------------------------------
     Lane toolbar and empty states
     ---------------------------------------------------------------------- */
  "lanes.filterLabel": "Filter",
  "lanes.searchPlaceholder": "Filter by id, cwd, model or prompt (/)",
  "lanes.searchAria": "Filter live sessions",
  "lanes.allStatuses": "All statuses",
  "lanes.conflictsOnly": "Conflicts only",
  "lanes.clearStatusTitle": "Clear status filter",
  "lanes.conflictFilterTitle": "Show only write-conflict swimlanes",
  "lanes.cancelSelected": "Cancel selected ({count})",
  "lanes.cancelSelectedTitle.valid":
    "Cancel batch {batch} with the selected sessions",
  "lanes.cancelSelectedTitle.invalid":
    "Select at least two sessions from the same batch",
  "lanes.empty": "No sessions match the current filters.",

  /* ------------------------------------------------------------------------
     Health strip and upstream telemetry
     ---------------------------------------------------------------------- */
  "health.aria": "Pool, process and upstream health",
  "health.pool": "Worker Pool",
  "health.poolLine": "Run {running} · Queue {queued} · Idle {idle} / Max {max}",
  "health.draining": "Draining {count}",
  "health.concurrencyAria":
    "Concurrency {running} running against a target of {max}",
  "health.concurrencyAriaDraining":
    "Concurrency {running} running against a target of {max}, draining {count}",
  "health.rss": "RSS {value} MB",
  "health.fd": "FD {used}/{limit}",
  "health.upstream": "Upstream",
  "health.upstream.urlPending": "Upstream URL pending",
  "health.upstream.checking": "Checking",
  "health.upstream.healthy": "Healthy",
  "health.upstream.rateLimited": "Rate limited",
  "health.upstream.unreachable": "Unreachable",
  "health.awaitingHeartbeat": "Awaiting the first pool_metrics heartbeat",
  "health.responding": "{url} · responding",
  "health.httpStatus": "{url} · HTTP {status}",
  "health.connectionFailed": "{url} · connection failed",
  "health.chart.label":
    "Upstream latency telemetry for {url}. {summary}. {status}.",
  "health.chart.waiting": "Waiting for upstream samples",
  "health.chart.pauseAria": "Pause the live telemetry chart",
  "health.chart.resumeAria": "Resume the live telemetry chart",
  "health.ring": "1 Hz ring · 300 slots",
  "health.writeConflict": "Write conflict {count}",
  "health.writeConflictAria.one":
    "{count} write conflict workspace. Filter conflicting swimlanes",
  "health.writeConflictAria.other":
    "{count} write conflict workspaces. Filter conflicting swimlanes",
  "health.expandDetails": "Expand health details",
  "health.collapseDetails": "Collapse health details",
  "health.processGroup": "Process group",
  "health.activeWorkers": "Active workers",
  "health.sample": "Sample",
  "health.workspaceConflicts": "Workspace conflicts",
  "health.noSharedConflicts": "No shared cwd conflicts",
  "health.sharedReadOnlyGroups.one":
    "{count} shared read-only workspace group",
  "health.sharedReadOnlyGroups.other":
    "{count} shared read-only workspace groups",
  "health.conflictRow.one": "{severity} · {cwd} · {count} session",
  "health.conflictRow.other": "{severity} · {cwd} · {count} sessions",

  /* ------------------------------------------------------------------------
     Workspace conflict vocabulary
     ---------------------------------------------------------------------- */
  "conflict.writeRisk": "Write conflict",
  "conflict.sharedCwd": "Shared cwd",
  "conflict.readOnly": "Read-only",
  "conflict.writeAria":
    "Write conflict in {cwd}. Filter conflicting swimlanes",
  "conflict.sharedTitle": "Shared cwd, read-only sessions only",
  "conflict.readOnlyTitle": "Read-only tool access",

  /* ------------------------------------------------------------------------
     Session detail stream, tool blocks and system dividers
     ---------------------------------------------------------------------- */
  "stream.aria": "Session communication stream for {id}",
  "stream.ariaGeneric": "Session communication stream",
  "stream.eventLogAria": "Session event stream",
  "stream.divider.gapExceeded":
    "Reconnected · Synced from snapshot (older frames available via SQLite history)",
  "stream.resumeTail": "Resume live tail",
  "stream.resumeTailCount": "Resume live tail ({count} new)",
  "stream.eventSeq": "seq #{seq} · {time}",
  "stream.raw": "Raw",
  "stream.rawPayload": "Raw payload · {kind}",
  "stream.toggleRawAria": "Toggle raw JSON payload",
  "stream.thinking": "Thinking",
  "stream.chars": "{count} chars",
  "stream.noArgs": "No arguments or result captured.",
  "stream.previewSummary":
    "{lines} lines · {bytes} · preview shows 12 head + 6 tail lines",
  "stream.omissionLines": "[Omitted {lines} lines / {bytes}]",
  "stream.omissionBytes": "[Omitted {bytes}]",
  "stream.toolUpdate": "Tool update",
  "stream.toolFailedError": "Tool error output",
  "stream.argumentsAndResultAria": "{tool} arguments and result",
  "stream.pendingApprovalTitle": "Needs approval · {tool}",
  "stream.pendingApprovalSummaryFallback":
    "Permission request awaiting review",
  "stream.pendingApprovalRegion": "Pending approval for this session",
  "stream.pendingApprovalRegionLocked":
    "Pending approval for this session, locked while the session is cancelling",
  "stream.sharedWriteRisk": "shared cwd write risk",
  "stream.allowDisabledAria":
    "Session is cancelling; approvals are locked (allow once disabled)",
  "stream.rejectDisabledAria":
    "Session is cancelling; approvals are locked (reject once disabled)",
  "stream.openQueue": "Open queue",
  "stream.cancelThisSession": "Cancel this session",
  "stream.confirmCancelAria":
    "Confirm cancel. Press Escape to keep running.",
  "stream.cancelEscapeAria": "Press Escape to keep running",
  "stream.contextAria": "Session context window",
  "stream.contextWindowAria":
    "Context window {used} of {limit} tokens, {percent} percent",
  "stream.contextText": "{used} / {limit} · {percent}%",
  "stream.outputTokens": "+{count} out",
  "stream.contextUsageAria": "Context usage",
  "stream.contextUnavailable": "Context window unavailable",
  "stream.sessionStatus": "Session {status}",
  "stream.emptySession": "No events captured for this session yet.",
  "stream.loadOlder": "Load earlier events",
  "stream.loadingOlder": "Loading earlier events...",
  "stream.selectLane":
    "Select a worker swimlane to inspect its live stream.",
  "stream.batchDialogTitle": "Cancel batch {batch}?",
  "stream.batchDialogSubtitle":
    "{count} affected sessions will receive SIGTERM, then SIGKILL if they do not exit. Pending approvals for these sessions expire automatically.",
  "stream.batchDialogCloseAria": "Close batch cancel dialog",
  "stream.batchDialogAffectedAria": "Affected sessions",
  "stream.batchDialogKeep": "Keep running",
  "stream.batchDialogCancelCount": "Cancel {count} sessions",
  "stream.batchDialogError":
    "Batch cancel failed. Review the worker states and retry.",
  "stream.permissionDecisionRecorded": "Permission decision recorded",
  "stream.approvalAllowedOnce": "Approval allowed once",
  "stream.approvalRejectedOnce": "Approval rejected once",
  "stream.approvalAllowedByPolicy": "Approval allowed by policy",
  "stream.approvalExpiredCancelled":
    "Approval expired because the session was cancelled",
  "stream.resolvedBy": "resolved by {name}",

  /* ------------------------------------------------------------------------
     Tool status vocabulary
     ---------------------------------------------------------------------- */
  "tool.status.completed": "Completed",
  "tool.status.failed": "Failed",
  "tool.status.running": "Running",
  "tool.status.pending": "Pending",
  "tool.noOutput": "No output returned",
  "tool.argumentsSummaryAria": "Tool arguments summary",

  /* ------------------------------------------------------------------------
     Approval drawer and reject-all dialog
     ---------------------------------------------------------------------- */
  "approval.title": "Approval queue",
  "approval.subtitle.none": "No permission requests waiting.",
  "approval.subtitle.one":
    "{count} request awaiting a single-use decision.",
  "approval.subtitle.other":
    "{count} requests awaiting a single-use decision.",
  "approval.policyGuard":
    "Least privilege · each decision applies to one request in one session. Bulk allow is intentionally unavailable.",
  "approval.locked": "Session is cancelling; approvals are locked",
  "approval.closeAria": "Close approval queue",
  "approval.rejectAll": "Reject all pending",
  "approval.pendingSection": "Pending queue · {count}",
  "approval.closedSection": "Closed · {count}",
  "approval.empty":
    "Nothing needs review. Pending permission requests arrive here without interrupting the current view.",
  "approval.waitingTime": "Waiting time",
  "approval.requestAria":
    "Approval request from {id} for {tool}",
  "approval.argsSummaryAria": "Tool arguments summary",
  "approval.noPreview": "No parameter preview provided.",
  "approval.allowOnce": "Allow once",
  "approval.rejectOnce": "Reject once",
  "approval.inspect": "Inspect",
  "approval.allowOnceForAria": "Allow once for {id}",
  "approval.rejectOnceForAria": "Reject once for {id}",
  "approval.allowUnavailableAria":
    "Allow once unavailable for expired request",
  "approval.rejectUnavailableAria":
    "Reject once unavailable for expired request",
  "approval.allowing": "Allowing...",
  "approval.rejecting": "Rejecting...",
  "approval.remove": "Remove",
  "approval.expiredAria": "Expired approval request",
  "approval.expiredNote":
    "Approval closed because the session was cancelled or the request timed out. No decision was sent.",
  "approval.footer":
    "Single-request approvals only. Cancel has priority: a cancelled session automatically expires its pending approvals without an error.",
  "approval.rejectAll.title": "Reject all pending approvals?",
  "approval.rejectAll.body":
    "This sends reject-once for all {count} pending requests across every worker. It does not change the approval policy or allow any tool.",
  "approval.keepPending": "Keep pending",
  "approval.error.resolve":
    "Could not resolve this approval. The queue was not changed; retry once.",
  "approval.error.rejectAll":
    "Could not reject all pending approvals. Retry after checking the gateway connection.",
  "approval.decision.expired": "Expired",
  "approval.decision.allowedOnce": "Allowed once",
  "approval.decision.rejectedOnce": "Rejected once",
  "approval.decision.allowedByPolicy": "Allowed by policy",
  "approval.decision.pending": "Pending",
  "approval.policy.readOnly":
    "Read-only policy hint · this tool cannot mutate the workspace, but this approval still covers one request only.",
  "approval.policy.shell":
    "Shell request · review the exact command and cwd. Allow once grants one execution only.",
  "approval.policy.mutating":
    "Mutating request · writes to the workspace. Review the cwd and parameters before allowing once.",
  "approval.policy.ask":
    "Ask policy · this request requires an explicit single-use decision.",

  /* ------------------------------------------------------------------------
     History, filters and replay controls
     ---------------------------------------------------------------------- */
  "history.aria": "History and replay",
  "history.filtersAria": "History session filters",
  "history.searchPlaceholder":
    "Search prompts, tools, output, cwd, session ID",
  "history.searchAria": "Search historical sessions",
  "history.statusFilterAria": "Filter by status",
  "history.modeFilterAria": "Filter by mode",
  "history.timeFilterAria": "Filter by time range",
  "history.sortAria": "Sort sessions",
  "history.allStatuses": "All statuses",
  "history.allModes": "All modes",
  "history.allTime": "All time",
  "history.lastHour": "Last hour",
  "history.last24Hours": "Last 24 hours",
  "history.last7Days": "Last 7 days",
  "history.newestFirst": "Newest first",
  "history.oldestFirst": "Oldest first",
  "history.longestDuration": "Longest duration",
  "history.mostTokens": "Most tokens",
  "history.tableAria": "Historical sessions",
  "history.sessionsAria": "Historical sessions",
  "history.col.status": "Status",
  "history.col.sessionId": "Session ID",
  "history.col.modeBatch": "Mode / Batch",
  "history.col.cwdWorktree": "cwd / Worktree",
  "history.col.started": "Started",
  "history.col.duration": "Duration",
  "history.col.tokens": "Tokens",
  "history.count": "{shown} / {total} sessions",
  "history.empty": "No sessions match this query.",
  "history.loading": "Loading history from SQLite WAL...",
  "history.copyId": "Copy ID",
  "history.copiedId": "ID copied",
  "history.eventFilter": "Event filter",
  "history.filter.all": "All events",
  "history.filter.prompts": "Prompts",
  "history.filter.thinking": "Thinking",
  "history.filter.assistant": "Assistant",
  "history.filter.tools": "Tools",
  "history.filter.usage": "Usage",
  "history.jumpAria": "Jump to sequence number",
  "history.replay.prevTool": "Prev tool",
  "history.replay.nextError": "Next error",
  "history.replay.jumpSeq": "Jump to seq",
  "history.replay.go": "Go",
  "history.replay.exportJsonl": "Export JSONL",
  "history.eventsLoading": "Loading event history...",
  "history.emptyFilter": "No events match this replay filter.",
  "history.selectSession":
    "Select a historical session to replay its read-only event stream.",
  "history.totalTokens": "{count} total tokens",
  "history.ctxPercent": "{percent}% ctx",
  "history.ctxTokens": "{count} ctx",
  "history.sortByAria": "Sort by {label}",

  /* ------------------------------------------------------------------------
     Stream event kind labels
     ---------------------------------------------------------------------- */
  "event.kind.prompt": "Prompt",
  "event.kind.thinking": "Thinking",
  "event.kind.assistant": "Assistant",
  "event.kind.toolCall": "Tool call",
  "event.kind.toolUpdate": "Tool update",
  "event.kind.usage": "Usage",
  "event.kind.permission": "Permission",
  "event.kind.lifecycle": "Lifecycle",
  "event.kind.system": "System",

  /* ------------------------------------------------------------------------
     Empty readiness view
     ---------------------------------------------------------------------- */
  "empty.aria": "First-run readiness",
  "empty.headline.ready":
    "Gateway ready — awaiting DeepSeek Harness workers",
  "empty.subtitle.ready":
    "dsh-mcp-nexus is a high-concurrency MCP bridge gateway orchestrating multi-process DeepSeek Harness (dsh) workers. The Antigravity → DSH tree appears automatically on the first worker event.",
  "empty.headline.offline": "Gateway offline",
  "empty.headline.reconnecting": "Reconnecting to gateway...",
  "empty.headline.connecting": "Connecting to the gateway...",
  "empty.headline.detailDown":
    "The gateway link is not healthy, so these readiness checks may be stale until it answers again. Reconnect to restore the live stream.",
  "empty.headline.detailReady":
    "This is a zero-noise readiness view, not a tour. It clears automatically when the first session event arrives. No active workers are blocking the gateway.",
  "empty.checked": "Checked {ago}",
  "empty.liveChecks": "Live checks",
  "empty.recheck": "Recheck",
  "empty.reconnect": "Reconnect",
  "empty.checksAria": "Readiness checks",
  "empty.checkAria": "{label}: {status}. {summary}",
  "empty.check.gateway": "Gateway",
  "empty.check.slots": "Worker Slots",
  "empty.check.upstream": "Upstream",
  "empty.check.wal": "SQLite WAL",
  "readiness.checking": "Checking",
  "readiness.ready": "Ready",
  "readiness.degraded": "Degraded",
  "readiness.offline": "Offline",
  "empty.gateway.ready": "{url} Ready",
  "empty.gateway.unreachable": "{url} Unreachable",
  "empty.gateway.checking": "{url} Checking",
  "empty.slots.summary":
    "{total} slots · {used} running · {queued} queued",
  "empty.slots.waiting": "{count} waiting",
  "empty.slots.idle": "Semaphore idle",
  "empty.upstream.summary": "{url} · {status} ({latency} ms)",
  "empty.upstream.awaitProbe": "{url} · Awaiting probe",
  "empty.upstream.errorRate": "429/error rate {rate}%",
  "empty.wal.ok": "SQLite WAL OK",
  "empty.wal.lagging": "SQLite WAL lagging",
  "empty.wal.unavailable": "SQLite WAL unavailable",
  "empty.wal.checking": "Checking SQLite WAL",
  "empty.wal.behind": "{count} frames behind",
  "empty.verifyLink": "Verify the local link",
  "empty.integrationSnippetAria": "Integration snippet",
  "empty.tab.health": "Health check",
  "empty.tab.mcp": "MCP config",
  "empty.copyAria": "Copy integration snippet",
  "empty.copiedAria": "Copied to clipboard",
  "empty.copy": "Copy",
  "empty.copied": "Copied",
  "empty.note":
    "From your MCP client, connect to the local gateway and call dsh_status once. The stream and swimlanes replace this view on the first worker event.",

  /* ------------------------------------------------------------------------
     Keyboard shortcuts and IME guard
     ---------------------------------------------------------------------- */
  "shortcuts.title": "Keyboard shortcuts",
  "shortcuts.close": "Close",
  "shortcuts.closeAria": "Close keyboard shortcuts",
  "shortcuts.nextPrev": "Next / previous visible session",
  "shortcuts.approval": "Toggle the global approval queue",
  "shortcuts.focus": "Toggle focus mode",
  "shortcuts.tail": "Toggle tail lock in the event stream",
  "shortcuts.search": "Focus the active search field",
  "shortcuts.help": "Toggle this shortcut sheet",
  "shortcuts.escape":
    "Close the topmost overlay, exit focus, or blur search",
  "shortcuts.collapseExpandBatch":
    "Collapse / expand batch branch",
  "shortcuts.imeNote":
    "Single-key shortcuts yield to IME composition, modifier chords, and text inputs. Use J/K/A/F/T in English half-width mode when composing Chinese. Esc keeps working everywhere so a layer can always be dismissed.",

  /* ------------------------------------------------------------------------
     Toast notifications (titles, messages and ARIA)
     ---------------------------------------------------------------------- */
  "toast.permissionRequired.title": "Permission required",
  "toast.permissionRequired.message": "{tool} · {cwd}",
  "toast.snapshotFailed.title": "Snapshot failed",
  "toast.websocketOpenFailed.title": "WebSocket open failed",
  "toast.snapshotRefreshFailed.title": "Snapshot refresh failed",
  "toast.eventsLoadFailed.title": "Failed to load session events",
  "toast.cancelRequested.title": "Cancel requested",
  "toast.cancelRequested.message": "{id} · {status}",
  "toast.cancelFailed.title": "Cancel failed",
  "toast.batchCancelRequested.title": "Batch cancel requested",
  "toast.batchCancelRequested.message": "{batch} · {count} sessions",
  "toast.batchCancelFailed.title": "Batch cancel failed",
  "toast.approvalLocked.title": "Approval locked",
  "toast.approvalLocked.message":
    "Approval locked · {id} is cancelling; the request will expire automatically.",
  "toast.approvalFailed.title": "Approval failed",
  "toast.concurrencyUpdated.title": "Concurrency updated",
  "toast.concurrencyUpdated.message": "Target max {max}",
  "toast.concurrencyUpdateFailed.title": "Concurrency update failed",
  "toast.approvalPolicySaved.title": "Approval policy saved",
  "toast.approvalPolicyUpdateFailed.title":
    "Approval policy update failed",
  "toast.permissionAwaiting.one":
    "{count} permission request awaiting approval",
  "toast.permissionAwaiting.other":
    "{count} permission requests awaiting approval",
  "toast.errorDetail": "{error}",
  "toast.dismiss": "Dismiss",
  "toast.dismissAria": "Dismiss notification: {title}",

  /* ------------------------------------------------------------------------
     Structured system notices
     ---------------------------------------------------------------------- */
  "notice.snapshotFailed": "Snapshot failed: {error}",
  "notice.websocketOpenFailed": "WebSocket open failed: {error}",
  "notice.resyncFailed": "Snapshot resync failed: {error}",
  "notice.gapExceeded":
    "Reconnected · Synced from snapshot (older frames available via SQLite history)",
  "notice.approvalClosedCancelled":
    "Approval closed because the session was cancelled",
  "notice.approvalLocked":
    "Approval locked · {id} is cancelling; the request will expire automatically.",

  /* ------------------------------------------------------------------------
     Polite live-region announcements
     ---------------------------------------------------------------------- */
  "announce.connectionRestored":
    "Connection restored · live stream resumed",
  "announce.approvalsPending.one": "{count} approval pending",
  "announce.approvalsPending.other": "{count} approvals pending",
  "locale.switched.zh": "已切换为简体中文",
  "locale.switched.en": "Switched language to English",

  /* ------------------------------------------------------------------------
     Structured error copy used by dialogs and inline panels
     ---------------------------------------------------------------------- */
  "errors.batchCancelDialog":
    "Batch cancel failed. Review the worker states and retry.",
  "errors.resolveApproval":
    "Could not resolve this approval. The queue was not changed; retry once.",
  "errors.rejectAll":
    "Could not reject all pending approvals. Retry after checking the gateway connection.",

  /* ------------------------------------------------------------------------
     Truncation, continuation, thought/output separation (P0-2)
     ---------------------------------------------------------------------- */
  "session.truncated_incomplete": "Truncated incomplete",
  "session.truncated_incompleteHint":
    "The worker stopped before producing a complete response (stop reason: {reason}).",
  "session.autoContinuing": "Auto-continuing ({round}/{max})",
  "session.autoContinuingAria":
    "Automatic continuation round {round} of {max} in progress",
  "session.autoContinueExhausted":
    "Auto-continuation limit ({max}) reached; " +
    "output may be incomplete.",
  "session.thoughtPreview": "Thought preview",
  "session.lastOutput": "Last output",
  "session.stopReason": "Stop reason",
  "session.stopReason.end_turn": "End turn",
  "session.stopReason.max_tokens": "Max tokens",
  "session.stopReason.max_turn_requests": "Max turn requests",
  "session.stopReason.refusal": "Refusal",
  "session.stopReason.cancelled": "Cancelled",
  "session.thoughtChars": "{count} thought chars",
  "session.messageChars": "{count} output chars",

  /* ------------------------------------------------------------------------
     Token authentication modal and 401 handling (P0-7)
     ---------------------------------------------------------------------- */
  "auth.title": "Gateway authentication",
  "auth.unauthorizedTitle": "Authentication required",
  "auth.unauthorizedBody":
    "The gateway rejected this session's credentials (HTTP 401). " +
    "Enter the access token configured for --token to reconnect.",
  "auth.tokenLabel": "Access token",
  "auth.tokenPlaceholder": "Paste gateway token",
  "auth.tokenInputAria": "Gateway access token (masked input)",
  "auth.submit": "Authenticate",
  "auth.submitting": "Authenticating...",
  "auth.clear": "Clear token",
  "auth.closeAria": "Close authentication dialog",
  "auth.invalid": "Invalid token. Check the token and try again.",
  "auth.requiredBanner": "Authentication required",
  "auth.requiredDetail":
    "Live reconnection is paused until a valid access token is provided.",
  "auth.tokenStored": "Token saved for this browser session only.",
  "auth.tokenCleared": "Stored token cleared.",
  "auth.sessionOnlyNote":
    "The token is kept in sessionStorage only and is never written to localStorage or logs.",

  /* ------------------------------------------------------------------------
     Snapshot timeout and retry (P0-3)
     ---------------------------------------------------------------------- */
  "toast.snapshotTimeout.title": "Snapshot request timed out",
  "notice.snapshotTimeout":
    "Snapshot request timed out after {timeoutMs} ms. Retry or resync the snapshot.",
  "notice.resyncTimeout":
    "Snapshot resync timed out after {timeoutMs} ms. Check gateway health and retry.",
  "action.retry": "Retry",
  "banner.authRequiredTitle": "Authentication required",
  "banner.authRequiredBody":
    "The gateway returned HTTP 401. Reconnection is paused until a valid access token is provided.",
} as const;

/**
 * Every translation key is derived from the English baseline object. Adding a
 * key here forces `zh-CN.ts` to implement the exact same key at compile time.
 */
export type TranslationKey = keyof typeof en;