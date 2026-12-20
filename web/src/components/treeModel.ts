/* ============================================================================
   DSH MCP Nexus — pure relationship-tree model (zero React / DOM deps)
   Extracted from TopologySwimlanes.tsx for Stage 3 Vitest coverage
   (P0-1, P0-2, P0-5, P1-2, P1-3).
   ========================================================================== */

import {
  TOKENS,
  sessionPromptText,
  sessionSummaryText,
  sessionToolName,
  type BatchSummary,
  type ConflictGroup,
  type ConflictSeverity,
  type WorkerSession,
  type WorkerStatus,
} from "./types";

export const BATCH_HEIGHT = 36;
export const ROOT_HEIGHT = 54;
export const OVERSCAN_ROWS = 4;
export const AUTO_CONTINUE_MAX_ROUNDS = 2;

const SUBAGENT_TOOL_NAMES = new Set([
  "subagent",
  "subagent_fork",
  "invoke_subagent",
]);

export interface BatchGroupView {
  batchId: string;
  sessions: WorkerSession[];
  total: number;
  finished: number;
  approvals: number;
  activeCount: number;
  hasWriteRisk: boolean;
}

export type TreeRow =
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

export interface TreeBuildInput {
  sessions: readonly WorkerSession[];
  batches?: readonly BatchSummary[];
  collapsedBatches: Readonly<Record<string, boolean>>;
  laneHeight: number;
  conflictBySession: ReadonlyMap<string, ConflictSeverity>;
}

export interface TreeBuildResult {
  rows: TreeRow[];
  groups: BatchGroupView[];
  totalHeight: number;
}

export function terminalStatus(status: WorkerStatus): boolean {
  return status === "completed" || status === "error" || status === "cancelled";
}

export function lastPathSegment(value: string): string {
  const trimmed = value.replace(/[\\/]+$/, "");
  if (!trimmed) return value;
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  if (parts.length === 0) return value;
  const tail = parts[parts.length - 1] ?? value;
  return parts.length > 1 ? `…/${tail}` : tail;
}

export function isSubagentTool(tool: string | null): boolean {
  if (!tool) return false;
  if (SUBAGENT_TOOL_NAMES.has(tool)) return true;
  return tool.startsWith("subagent");
}

export function buildConflictMap(
  conflicts?: readonly ConflictGroup[],
): Map<string, ConflictSeverity> {
  const map = new Map<string, ConflictSeverity>();
  for (const group of conflicts ?? []) {
    for (const sessionId of group.session_ids) {
      const current = map.get(sessionId);
      if (!current || group.severity === "write_risk") {
        map.set(sessionId, group.severity);
      }
    }
  }
  return map;
}

export function contextTone(percentUsed: number): string {
  if (percentUsed >= 95) return TOKENS.signalRed;
  if (percentUsed >= 85) return TOKENS.signalAmber;
  return TOKENS.signalCyan;
}

export function compareSessions(left: WorkerSession, right: WorkerSession): number {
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

/**
 * Error diagnostic text, most specific field first (P0-2). Never falls back
 * to last_summary/thought preview: normal output must not be shown as error.
 */
export function sessionErrorDetail(session: WorkerSession): string {
  if (session.status !== "error") return "";
  const candidates: Array<string | null | undefined> = [
    session.error_message,
    session.error_code,
    session.stderr_tail,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate;
    }
  }
  return "";
}

export function sessionErrorSummary(session: WorkerSession): string {
  const detail = sessionErrorDetail(session);
  if (!detail) return "";
  const line = detail.split(/\r?\n/).find((part) => part.trim().length > 0);
  return line ? line.trim() : "";
}

export interface SessionDiagnostics {
  errorDetail: string;
  errorSummary: string;
  summaryText: string;
  thoughtPreview: string;
  truncatedIncomplete: boolean;
  autoContinueActive: boolean;
  autoContinueRound: number;
  autoContinueMax: number;
  promptText: string;
  activeTool: string | null;
}

export function sessionDiagnostics(
  session: WorkerSession,
  maxContinuationRounds: number = AUTO_CONTINUE_MAX_ROUNDS,
): SessionDiagnostics {
  const autoContinueMax =
    Number.isFinite(maxContinuationRounds) && maxContinuationRounds > 0
      ? Math.floor(maxContinuationRounds)
      : AUTO_CONTINUE_MAX_ROUNDS;
  const rawThought = session.last_thought_preview || session.thought_preview || "";
  const rawSummary = sessionSummaryText(session).trim();
  const thoughtPreview = typeof rawThought === "string" ? rawThought.trim() : "";
  const roundsValue = session.continuation_rounds ?? session.auto_continue_rounds;
  const rounds = typeof roundsValue === "number"
    ? Math.max(0, Math.floor(roundsValue))
    : 0;
  const autoContinueActive = session.auto_continue_active === true;
  const autoContinueRound = Math.min(
    autoContinueMax,
    Math.max(1, rounds > 0 ? rounds : 1),
  );
  return {
    errorDetail: sessionErrorDetail(session),
    errorSummary: sessionErrorSummary(session),
    summaryText: rawSummary,
    thoughtPreview,
    truncatedIncomplete: session.truncated_incomplete === true,
    autoContinueActive,
    autoContinueRound,
    autoContinueMax,
    promptText: sessionPromptText(session) || session.prompt_preview,
    activeTool: sessionToolName(session),
  };
}

export function buildTree(input: TreeBuildInput): TreeBuildResult {
  const { sessions, batches, collapsedBatches, laneHeight, conflictBySession } = input;
  const batchSummaryById = new Map(
    (batches ?? []).map((batch) => [batch.batch_id, batch]),
  );
  const groupMap = new Map<string, WorkerSession[]>();
  const syncSessions: WorkerSession[] = [];
  for (const session of sessions) {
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

  const rows: TreeRow[] = [];
  const groups: BatchGroupView[] = [];
  let offset = 0;

  for (const batchId of sortedBatchIds) {
    const groupSessions = [...(groupMap.get(batchId) ?? [])].sort(compareSessions);
    if (groupSessions.length === 0) continue;
    const summary = batchSummaryById.get(batchId);
    const terminalCount = groupSessions.filter(
      (session) => terminalStatus(session.status),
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
      hasWriteRisk: groupSessions.some(
        (session) =>
          (session.conflict ??
            conflictBySession.get(session.session_id)) === "write_risk",
      ),
    };
    const collapsed = collapsedBatches[batchId] === true;
    groups.push(group);
    rows.push({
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
        rows.push({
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
    rows.push({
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

  return { rows, groups, totalHeight: offset };
}

export function findFirstVisible(rows: readonly TreeRow[], y: number): number {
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

export function findLastVisible(rows: readonly TreeRow[], y: number): number {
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

/** Flatten visible leaf rows in render order (J/K navigation respects collapse). */
export function flattenNavigableSessionIds(rows: readonly TreeRow[]): string[] {
  const ids: string[] = [];
  for (const row of rows) {
    if (row.kind === "session") ids.push(row.session.session_id);
  }
  return ids;
}

export function nextNavigableSessionId(
  ids: readonly string[],
  currentId: string | null | undefined,
  direction: 1 | -1,
): string | null {
  if (ids.length === 0) return null;
  const currentIndex = currentId
    ? ids.findIndex((id) => id === currentId)
    : -1;
  if (currentIndex === -1) {
    return direction === 1 ? ids[0] ?? null : ids[ids.length - 1] ?? null;
  }
  const nextIndex = (currentIndex + direction + ids.length) % ids.length;
  return ids[nextIndex] ?? null;
}

export type TreeNavKey = "j" | "k" | "ArrowLeft" | "ArrowRight";

export interface TreeNavContext {
  key: string;
  isImeComposing: boolean;
  selectedSessionId?: string | null;
  selectedBatchId?: string | null;
  batchIds: readonly string[];
  navigableIds: readonly string[];
  selectedBatchCollapsed?: boolean;
  allCollapsed?: boolean;
}

export interface TreeNavAction {
  kind: "select" | "collapse-batch" | "expand-batch" | "collapse-all" | "expand-all";
  sessionId?: string;
  batchId?: string;
  batchIds?: string[];
}

/** Pure keyboard router for the relationship tree (J/K/ArrowLeft/ArrowRight). */
export function resolveTreeNavAction(ctx: TreeNavContext): TreeNavAction | null {
  if (ctx.isImeComposing) return null;
  const key = ctx.key.length === 1 ? ctx.key.toLowerCase() : ctx.key;
  if (key === "j" || key === "k") {
    const nextId = nextNavigableSessionId(
      ctx.navigableIds,
      ctx.selectedSessionId,
      key === "j" ? 1 : -1,
    );
    return nextId ? { kind: "select", sessionId: nextId } : null;
  }
  if (key === "ArrowLeft") {
    if (ctx.selectedBatchId) {
      return { kind: "collapse-batch", batchId: ctx.selectedBatchId };
    }
    if (ctx.batchIds.length > 0) {
      return { kind: "collapse-all", batchIds: [...ctx.batchIds] };
    }
    return null;
  }
  if (key === "ArrowRight") {
    if (ctx.selectedBatchId && ctx.selectedBatchCollapsed) {
      return { kind: "expand-batch", batchId: ctx.selectedBatchId };
    }
    if (ctx.batchIds.length > 0 && ctx.allCollapsed) {
      return { kind: "expand-all" };
    }
    return null;
  }
  return null;
}

/** Tick only while any session is non-terminal (P1-3 idle zero re-renders). */
export function hasActiveSessions(sessions: readonly WorkerSession[]): boolean {
  return sessions.some((session) => !terminalStatus(session.status));
}

export type SessionActivityKind =
  | "error"
  | "tool"
  | "waiting"
  | "thought"
  | "exit"
  | "summary"
  | "prompt"
  | "empty";

export interface SessionActivity {
  kind: SessionActivityKind;
  text: string;
  toneClass: string;
}

/**
 * Resolve the second-line activity text without confusing thought previews,
 * body summaries and error diagnostics (P0-2).
 */
export function resolveSessionActivity(
  session: WorkerSession,
  diagnostics: SessionDiagnostics,
): SessionActivity {
  if (diagnostics.errorSummary) {
    return {
      kind: "error",
      text: diagnostics.errorSummary,
      toneClass: " dsn-tree__activity--error",
    };
  }
  if (diagnostics.activeTool) {
    return {
      kind: "tool",
      text: diagnostics.activeTool,
      toneClass: " dsn-tree__activity--tool",
    };
  }
  if (session.status === "queued") {
    return {
      kind: "waiting",
      text: "",
      toneClass: " dsn-tree__activity--waiting",
    };
  }
  if (session.status === "thinking" && diagnostics.thoughtPreview) {
    return {
      kind: "thought",
      text: diagnostics.thoughtPreview,
      toneClass: " dsn-tree__activity--thought",
    };
  }
  if (diagnostics.summaryText) {
    return {
      kind: "summary",
      text: diagnostics.summaryText,
      toneClass: "",
    };
  }
  if (session.status === "cancelled" && session.exit_reason) {
    return {
      kind: "exit",
      text: session.exit_reason,
      toneClass: "",
    };
  }
  if (diagnostics.promptText) {
    return {
      kind: "prompt",
      text: diagnostics.promptText,
      toneClass: "",
    };
  }
  return { kind: "empty", text: "", toneClass: "" };
}
