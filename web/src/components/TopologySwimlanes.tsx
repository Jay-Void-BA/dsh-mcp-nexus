import {
  memo,
  useCallback,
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
  SyncIcon,
  WorkerStatusIcon,
  WorkersIcon,
  WriteConflictShieldIcon,
} from "./Icons";
import {
  DENSITY_LANE_HEIGHT,
  TOKENS,
  sessionContextUsed,
  sessionWorkerId,
  workerStatusColor,
  type TopologySwimlanesProps,
  type WorkerSession,
  type WorkerStatus,
} from "./types";
import {
  formatCompactTokens,
  formatDuration,
  formatShortBatchId,
  formatShortSessionId,
  useI18n,
  type TranslationKey,
} from "../i18n";
import { useConsoleActions, useConsoleSelector } from "../store";
import {
  AUTO_CONTINUE_MAX_ROUNDS,
  OVERSCAN_ROWS,
  ROOT_HEIGHT,
  buildConflictMap,
  buildTree,
  contextTone,
  findFirstVisible,
  findLastVisible,
  flattenNavigableSessionIds,
  hasActiveSessions,
  isSubagentTool,
  lastPathSegment,
  resolveTreeNavAction,
  resolveSessionActivity,
  sessionDiagnostics,
  terminalStatus,
  type BatchGroupView,
  type TreeRow,
  type TreeNavAction,
} from "./treeModel";

interface PendingCancel {
  batchId: string;
  /** Full batch id list from BatchSummary, not the upstream-filtered sessions. */
  sessionIds: string[];
}

const TREE_CSS = `
        .dsn-tree__activity--thought { color: var(--signal-cyan-text, #7DD3FC); font-style: italic; }
        .dsn-tree__chip--truncated { border-color: var(--signal-amber, #FBBF24); background: var(--signal-amber-tint, #33240B); color: var(--signal-amber, #FBBF24); font-weight: 600; }
        .dsn-tree__chip--continuing { border-color: var(--signal-cyan, #38BDF8); background: var(--signal-cyan-tint, #0C2538); color: var(--signal-cyan-text, #7DD3FC); font-weight: 600; }
        .dsn-tree__chip--thought { border-color: var(--signal-cyan-tint, #0C2538); color: var(--signal-cyan-text, #7DD3FC); }
        .dsn-tree__chip--summary { border-color: var(--border-subtle, #1F2A37); color: var(--text-secondary, #9FB0C4); }
        .dsn-tree__status-strip {
          display: flex;
          align-items: center;
          gap: 6px;
          flex: 0 0 auto;
          padding: 4px 10px;
          border-bottom: 1px solid var(--border-subtle, #1F2A37);
          background: var(--bg-surface, #111720);
        }
        .dsn-tree__status-strip .dsn-tree__count { margin-left: 0; color: var(--text-muted, #8A9DB2); font-family: var(--font-mono); font-size: 11px; font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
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

        }
        @media (max-width: 1023px) {
          .dsn-tree__batch-progress { display: none; }
          .dsn-tree__batch-cancel { padding: 0 4px; }
        }
        @media (prefers-reduced-motion: reduce) {
          .dsn-tree * { scroll-behavior: auto; }
        }
      `;

interface BatchRowProps {
  row: Extract<TreeRow, { kind: "batch" }>;
  isActivePath: boolean;
  isPathTrunk: boolean;
  pathTone: string;
  canCancel: boolean;
  onToggle: (batchId: string) => void;
  onCancel: (group: BatchGroupView) => void;
  onKeyDown: (
    event: ReactKeyboardEvent<HTMLDivElement>,
    group: BatchGroupView,
    collapsed: boolean,
  ) => void;
}

const BatchRow = memo(function BatchRow({
  row,
  isActivePath,
  isPathTrunk,
  pathTone,
  canCancel,
  onToggle,
  onCancel,
  onKeyDown,
}: BatchRowProps) {
  const { t } = useI18n();
  const group = row.group;
  const shortBatchId = formatShortBatchId(group.batchId);
  const cancelAria = t(
    group.activeCount === 1
      ? "tree.batch.cancelAria.one"
      : "tree.batch.cancelAria.other",
    { batch: shortBatchId, count: group.activeCount },
  );
  const toggleLabel = t(
    row.collapsed ? "tree.batch.expandAria" : "tree.batch.collapseAria",
    { batch: shortBatchId },
  );
  return (
    <div
      className={`dsn-tree__batch${isActivePath ? " is-active-path" : ""}`}
      style={{ top: row.offset, height: row.height }}
      role="treeitem"
      aria-level={2}
      aria-expanded={!row.collapsed}
      data-batch-id={group.batchId}
      data-path-tone={pathTone}
      data-path-trunk={isPathTrunk ? "true" : undefined}
      tabIndex={0}
      onClick={() => onToggle(group.batchId)}
      onKeyDown={(event) => onKeyDown(event, group, row.collapsed)}
    >
      <button
        type="button"
        className="dsn-tree__chevron"
        onClick={(event) => {
          event.stopPropagation();
          onToggle(group.batchId);
        }}
        aria-label={toggleLabel}
        title={toggleLabel}
      >
        {row.collapsed
          ? <ChevronRightIcon size={12} aria-hidden="true" />
          : <ChevronDownIcon size={12} aria-hidden="true" />}
      </button>
      <span className="dsn-tree__batch-icon"><BatchIcon size={12} aria-hidden="true" /></span>
      <span className="dsn-tree__batch-title">
        {t("tree.batch.title", { batch: shortBatchId })}
      </span>
      <span className="dsn-tree__batch-progress">
        {t("tree.batch.progress", { done: group.finished, total: group.total })}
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
      {canCancel && group.activeCount > 0 ? (
        <button
          type="button"
          className="dsn-tree__batch-cancel"
          onClick={(event) => {
            event.stopPropagation();
            onCancel(group);
          }}
          aria-label={cancelAria}
          title={cancelAria}
        >
          {t("action.cancelBatch")}
        </button>
      ) : null}
    </div>
  );
});

interface SessionRowProps {
  row: Extract<TreeRow, { kind: "session" }>;
  density: "compact" | "comfortable";
  isSelected: boolean;
  isChecked: boolean;
  isPathTrunk: boolean;
  pathTone: string;
  conflict: "shared" | "write_risk" | null;
  nowMs: number;
  maxContinuationRounds: number;
  onSelect: (sessionId: string) => void;
  onToggleSelected: (sessionId: string) => void;
  onStatusFilter?: (status: WorkerStatus | "all") => void;
  onConflictFilter?: () => void;
  onKeyDown: (
    event: ReactKeyboardEvent<HTMLDivElement>,
    session: WorkerSession,
  ) => void;
}

const SessionRow = memo(function SessionRow({
  row,
  density,
  isSelected,
  isChecked,
  isPathTrunk,
  pathTone,
  conflict,
  nowMs,
  maxContinuationRounds,
  onSelect,
  onToggleSelected,
  onStatusFilter,
  onConflictFilter,
  onKeyDown,
}: SessionRowProps) {
  const { t, locale } = useI18n();
  const statusFilter = onStatusFilter;
  const conflictFilter = onConflictFilter;
  const session = row.session;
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
  const elapsed = nowMs > 0
    ? Math.max(0, nowMs - session.started_at_ms)
    : 0;
  const duration = terminalStatus(session.status)
    ? session.duration_ms
    : Math.max(session.duration_ms, elapsed);
  const diagnostics = sessionDiagnostics(session, maxContinuationRounds);
  const activity = resolveSessionActivity(session, diagnostics);
  const activityText = activity.kind === "error"
    ? t("tree.errorSummary", { message: activity.text })
    : activity.kind === "tool"
      ? t("tree.toolLabel", { tool: activity.text })
      : activity.kind === "waiting"
        ? t("tree.waitingSlot")
        : activity.kind === "thought"
          ? `${t("session.thoughtPreview")}: ${activity.text}`
          : activity.kind === "exit"
            ? t("tree.exitReason", { reason: activity.text })
            : activity.text || "—";
  const pendingApprovals = session.status === "awaiting-approval"
    ? Math.max(1, session.pending_approval_count ?? 0)
    : session.pending_approval_count ?? 0;
  const isCompact = density === "compact";
  const displayId = session.label?.trim() || formatShortSessionId(session.session_id);
  const rowTitle = `${session.cwd} · ${
    diagnostics.errorSummary ||
    diagnostics.summaryText ||
    diagnostics.thoughtPreview ||
    diagnostics.promptText ||
    statusLabel
  }`;
  const stopReasonKey = session.stop_reason
    ? (`session.stopReason.${session.stop_reason}` as TranslationKey)
    : null;
  const stopReasonLabel = stopReasonKey ? t(stopReasonKey) : null;
  const truncatedTitle = diagnostics.autoContinueRound >= diagnostics.autoContinueMax
    ? t("session.autoContinueExhausted", { max: diagnostics.autoContinueMax })
    : t("session.truncated_incompleteHint", {
        reason: stopReasonLabel ?? t("errorBanner.codeUnknown"),
      });
  const autoContinueTitle = t("session.autoContinuingAria", {
    round: diagnostics.autoContinueRound,
    max: diagnostics.autoContinueMax,
  });
  return (
    <div
      className={`dsn-tree__leaf dsn-tree__leaf--${
        row.depth === 2 ? "batch" : "sync"
      } dsn-tree__leaf--${density}${
        isSelected ? " is-selected is-active-path" : ""
      }`}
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
      data-path-trunk={isPathTrunk ? "true" : undefined}
      tabIndex={0}
      onClick={() => onSelect(session.session_id)}
      onKeyDown={(event) => onKeyDown(event, session)}
    >
      <span
        className="dsn-tree__leaf-select"
        onClick={(event) => event.stopPropagation()}
      >
        <input
          type="checkbox"
          checked={isChecked}
          onChange={() => onToggleSelected(session.session_id)}
          aria-label={t("tree.selectAria", { id: sessionWorkerId(session) })}
        />
      </span>
      <div className="dsn-tree__card">
        <div className="dsn-tree__row1">
          <span
            className="dsn-tree__status-icon"
            style={{ color: workerStatusColor(session.status) }}
          >
            <WorkerStatusIcon
              status={session.status}
              size={isCompact ? 12 : 14}
              aria-hidden="true"
            />
          </span>
          <span className="dsn-tree__id" title={session.session_id}>{displayId}</span>
          {session.mode === "sync" ? (
            <span className="dsn-tree__badge dsn-tree__badge--sync">
              <SyncIcon size={9} aria-hidden="true" />
              {t("mode.sync")}
            </span>
          ) : null}
          {session.status === "queued" && typeof session.queue_rank === "number" ? (
            <span className="dsn-tree__badge dsn-tree__badge--queue">#Q{session.queue_rank}</span>
          ) : null}
          <span className="dsn-tree__row-spacer" aria-hidden="true" />
          {statusFilter ? (
            <button
              type="button"
              className="dsn-tree__status-badge"
              style={{ "--dsn-status-color": workerStatusColor(session.status) } as CSSProperties}
              onClick={(event) => {
                event.stopPropagation();
                statusFilter(session.status);
              }}
              aria-label={t("tree.filterStatusAria", { status: statusLabel })}
              title={t("tree.filterStatusAria", { status: statusLabel })}
            >
              {statusLabel}
            </button>
          ) : (
            <span
              className="dsn-tree__status-badge"
              style={{ "--dsn-status-color": workerStatusColor(session.status) } as CSSProperties}
            >
              {statusLabel}
            </span>
          )}
          <span className="dsn-tree__duration">{formatDuration(duration, locale)}</span>
        </div>
        <div className="dsn-tree__row2">
          <span className="dsn-tree__work" title={rowTitle}>
            <span className="dsn-tree__cwd">{lastPathSegment(session.cwd)}</span>
            <span aria-hidden="true">·</span>
            <span
              className={`dsn-tree__activity${activity.toneClass}`}
              title={diagnostics.errorDetail || activityText}
            >
              {activityText}
            </span>
          </span>
          {diagnostics.truncatedIncomplete ? (
            <span
              className="dsn-tree__chip dsn-tree__chip--truncated"
              title={truncatedTitle}
              aria-label={truncatedTitle}
              role="status"
            >
              {t("session.truncated_incomplete")}
            </span>
          ) : null}
          {diagnostics.autoContinueActive ? (
            <span
              className="dsn-tree__chip dsn-tree__chip--continuing"
              title={autoContinueTitle}
              aria-label={autoContinueTitle}
              role="status"
            >
              {t("session.autoContinuing", {
                round: diagnostics.autoContinueRound,
                max: diagnostics.autoContinueMax,
              })}
            </span>
          ) : null}
          {diagnostics.thoughtPreview && activity.kind !== "thought" ? (
            <span
              className="dsn-tree__chip dsn-tree__chip--thought"
              title={`${t("session.thoughtPreview")}: ${diagnostics.thoughtPreview}`}
            >
              {t("session.thoughtPreview")}
            </span>
          ) : null}
          {isSubagentTool(diagnostics.activeTool) ? (
            <span
              className="dsn-tree__chip dsn-tree__chip--subagent"
              title={t("tree.subagent.aria", { name: diagnostics.activeTool ?? "subagent" })}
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
            conflictFilter ? (
              <button
                type="button"
                className="dsn-tree__chip dsn-tree__chip--write"
                onClick={(event) => {
                  event.stopPropagation();
                  conflictFilter();
                }}
                title={t("conflict.writeAria", { cwd: session.cwd })}
                aria-label={t("conflict.writeAria", { cwd: session.cwd })}
              >
                <WriteConflictShieldIcon size={10} aria-hidden="true" />
                {t("conflict.writeRisk")}
              </button>
            ) : (
              <span
                className="dsn-tree__chip dsn-tree__chip--write"
                title={t("conflict.writeRisk")}
              >
                <WriteConflictShieldIcon size={10} aria-hidden="true" />
                {t("conflict.writeRisk")}
              </span>
            )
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
});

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
  const { t } = useI18n();
  const actions = useConsoleActions();
  const {
    toggleBatchCollapsed,
    setBatchCollapsed,
    expandAllBatches,
    collapseAllBatches,
    expandBatches,
    ensureSessionVisible,
  } = actions;
  const collapsedBatches = useConsoleSelector(
    (state) => state.collapsedBatches,
  );
  const storeSelectedSessionId = useConsoleSelector(
    (state) => state.selectedSessionId,
  );
  const maxContinuationRounds = useConsoleSelector(
    (state) => state.config?.max_continuation_rounds ?? AUTO_CONTINUE_MAX_ROUNDS,
  );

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

  // Single source of truth: sessions are already filtered by the App toolbar
  // and store filter; the tree never applies a second filter pass (P0-1).
  const filteredSessions = sessions;
  const storeFilter = useConsoleSelector((state) => state.filter);
  const filterActive =
    Boolean(conflictFilterActive) ||
    storeFilter.search.trim().length > 0 ||
    storeFilter.statuses.length > 0 ||
    storeFilter.conflictOnly ||
    storeFilter.mode !== "all" ||
    storeFilter.batchId !== null ||
    storeFilter.cwdPrefix.length > 0;
  const filterKey = [
    storeFilter.search,
    storeFilter.statuses.join(","),
    storeFilter.conflictOnly ? "1" : "0",
    storeFilter.mode,
    storeFilter.batchId ?? "",
    storeFilter.cwdPrefix,
    conflictFilterActive ? "1" : "0",
  ].join("\u0000");

  const conflictBySession = useMemo(
    () => buildConflictMap(conflicts),
    [conflicts],
  );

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
  const gatewayTone = metrics.gateway.status === "healthy"
    ? TOKENS.signalJade
    : metrics.gateway.status === "offline"
      ? TOKENS.signalRed
      : TOKENS.signalAmber;

  const anyActive = useMemo(() => hasActiveSessions(sessions), [sessions]);

  useEffect(() => {
    if (!anyActive) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [anyActive]);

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

  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const expandedFilterKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!filterActive) {
      expandedFilterKeyRef.current = null;
      return;
    }
    if (expandedFilterKeyRef.current === filterKey) return;
    expandedFilterKeyRef.current = filterKey;
    const batchIds = new Set<string>();
    for (const session of sessionsRef.current) {
      if (session.batch_id) batchIds.add(session.batch_id);
    }
    if (batchIds.size > 0) expandBatches([...batchIds]);
  }, [filterActive, filterKey, expandBatches]);

  const { rows, groups, totalHeight } = useMemo(
    () => buildTree({
      sessions: filteredSessions,
      batches,
      collapsedBatches,
      laneHeight,
      conflictBySession,
    }),
    [filteredSessions, batches, collapsedBatches, laneHeight, conflictBySession],
  );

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
    if (selectedOffset === null || row.offset > selectedOffset) return false;
    if (row.kind === "batch") {
      return selectedBatchId !== null && row.group.batchId === selectedBatchId;
    }
    return row.session.session_id === activeSelectedId;
  };

  useEffect(() => {
    if (selectedOffset === null) return;
    const element = listRef.current;
    if (!element) return;
    const viewBottom = element.scrollTop + element.clientHeight;
    if (
      selectedOffset < element.scrollTop ||
      selectedOffset + ROOT_HEIGHT + selectedRowHeight > viewBottom
    ) {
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

  const selectedSetRef = useRef(selectedSet);
  selectedSetRef.current = selectedSet;
  const selectedIdsPropRef = useRef(selectedSessionIds);
  selectedIdsPropRef.current = selectedSessionIds;
  const onSelectionChangeRef = useRef(onSelectionChange);
  onSelectionChangeRef.current = onSelectionChange;

  const toggleSelected = useCallback((sessionId: string) => {
    const next = new Set(selectedSetRef.current);
    if (next.has(sessionId)) next.delete(sessionId);
    else next.add(sessionId);
    if (selectedIdsPropRef.current === undefined) setInternalSelected(next);
    onSelectionChangeRef.current?.([...next]);
  }, []);

  const clearSelection = () => {
    if (selectedIdsPropRef.current === undefined) setInternalSelected(new Set());
    onSelectionChangeRef.current?.([]);
  };

  const toggleConflictFilter = useCallback(() => {
    onToggleConflictFilter?.();
  }, [onToggleConflictFilter]);

  const applyStatusFilter = useCallback((status: WorkerStatus | "all") => {
    onFilterStatus?.(status);
  }, [onFilterStatus]);

  const toggleAllBatches = useCallback(() => {
    if (batchIds.length === 0) return;
    if (allCollapsed) expandAllBatches();
    else collapseAllBatches(batchIds);
  }, [allCollapsed, batchIds, collapseAllBatches, expandAllBatches]);

  const openBatchCancel = useCallback((group: BatchGroupView) => {
    setDialogError(false);
    const terminalIds = new Set(
      group.sessions
        .filter((session) => terminalStatus(session.status))
        .map((session) => session.session_id),
    );
    const summary = batches?.find((batch) => batch.batch_id === group.batchId);
    const sessionIds = summary && summary.session_ids.length > 0
      ? summary.session_ids.filter((id) => !terminalIds.has(id))
      : group.sessions
        .filter((session) => !terminalStatus(session.status))
        .map((session) => session.session_id);
    setPendingCancel({
      batchId: group.batchId,
      sessionIds: [...new Set(sessionIds)],
    });
  }, [batches]);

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
      await onCancelBatch(target.batchId, target.sessionIds);
      setPendingCancel(null);
      clearSelection();
    } catch {
      setDialogError(true);
    } finally {
      setCancelling(false);
    }
  };

  const focusBatchRow = useCallback((batchId: string) => {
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
  }, [rows]);

  const isImeEvent = (event: ReactKeyboardEvent<HTMLElement>): boolean =>
    event.nativeEvent.isComposing ||
    event.keyCode === 229 ||
    event.key === "Process";

  const applyNavAction = (action: TreeNavAction): void => {
    switch (action.kind) {
      case "select":
        if (action.sessionId) onSelectSession(action.sessionId);
        break;
      case "collapse-batch":
        if (action.batchId) setBatchCollapsed(action.batchId, true);
        break;
      case "expand-batch":
        if (action.batchId) setBatchCollapsed(action.batchId, false);
        break;
      case "collapse-all":
        collapseAllBatches(action.batchIds ?? batchIds);
        break;
      case "expand-all":
        expandAllBatches();
        break;
    }
  };

  const navigableIds = useMemo(
    () => flattenNavigableSessionIds(rows),
    [rows],
  );

  const onRootKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === "Enter" || event.key === " ") {
      if (isImeEvent(event)) return;
      event.preventDefault();
      toggleAllBatches();
      return;
    }
    const action = resolveTreeNavAction({
      key: event.key,
      isImeComposing: isImeEvent(event),
      selectedSessionId: activeSelectedId,
      selectedBatchId,
      batchIds,
      navigableIds,
      selectedBatchCollapsed: selectedBatchId
        ? collapsedBatches[selectedBatchId] === true
        : false,
      allCollapsed,
    });
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    applyNavAction(action);
  };

  const onViewportKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isImeEvent(event)) return;
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    if (key === "j" || key === "k") {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      const action = resolveTreeNavAction({
        key,
        isImeComposing: false,
        selectedSessionId: activeSelectedId,
        selectedBatchId,
        batchIds,
        navigableIds,
        selectedBatchCollapsed: selectedBatchId
          ? collapsedBatches[selectedBatchId] === true
          : false,
        allCollapsed,
      });
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      applyNavAction(action);
      return;
    }
    if (event.target !== event.currentTarget) return;
    const action = resolveTreeNavAction({
      key,
      isImeComposing: false,
      selectedSessionId: activeSelectedId,
      selectedBatchId,
      batchIds,
      navigableIds,
      selectedBatchCollapsed: selectedBatchId
        ? collapsedBatches[selectedBatchId] === true
        : false,
      allCollapsed,
    });
    if (!action) return;
    event.preventDefault();
    applyNavAction(action);
  };

  const onBatchKeyDown = useCallback((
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
  }, [setBatchCollapsed, toggleBatchCollapsed]);

  const onLeafKeyDown = useCallback((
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
  }, [focusBatchRow, onSelectSession, setBatchCollapsed]);

  const rootMetrics = t("tree.root.metrics", {
    running: metrics.running,
    max: Math.max(1, metrics.max_concurrency),
    queued: metrics.queued,
    rate: metrics.throughput_per_min.toFixed(1),
  });
  const rootToggleLabel = t(allCollapsed ? "tree.expandAll" : "tree.collapseAll");

  return (
    <section
      className={`dsn-tree${className ? ` ${className}` : ""}`}
      data-density={density}
      aria-label={t("tree.aria")}
    >
      <style>{TREE_CSS}</style>

      <div className="dsn-tree__status-strip">
        <span className="dsn-tree__count">
          {t("tree.workersSummary", {
            total: filteredSessions.length,
            running: filteredSessions.filter(
              (session) =>
                session.status === "thinking" ||
                session.status === "tool-running" ||
                session.status === "awaiting-approval",
            ).length,
            queued: filteredSessions.filter(
              (session) => session.status === "queued",
            ).length,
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
        onKeyDown={onViewportKeyDown}
      >
        <div
          className={`dsn-tree__root${activeSelectedId ? " is-active-path" : ""}`}
          style={{ "--dsn-path-tone": pathColor } as CSSProperties}
          role="treeitem"
          aria-level={1}
          aria-expanded={batchIds.length > 0 ? !allCollapsed : undefined}
          tabIndex={0}
          onClick={toggleAllBatches}
          onKeyDown={onRootKeyDown}
        >
          <span className="dsn-tree__root-icon"><AgentIcon size={18} aria-hidden="true" /></span>
          <div className="dsn-tree__root-body">
            <div className="dsn-tree__root-line">
              <span
                className="dsn-tree__root-dot"
                aria-hidden="true"
                style={{ "--dsn-root-tone": gatewayTone } as CSSProperties}
              />
              <span className="dsn-tree__root-title">{t("tree.root.title")}</span>
              <span
                className="dsn-tree__root-bridge"
                title={t("tree.root.bridge")}
              >
                {t("tree.root.bridge")}
              </span>
            </div>
            <div className="dsn-tree__root-metrics">{rootMetrics}</div>
          </div>
          {batchIds.length > 0 ? (
            <button
              type="button"
              className="dsn-tree__root-toggle"
              onClick={(event) => {
                event.stopPropagation();
                toggleAllBatches();
              }}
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
              return (
                <BatchRow
                  key={row.key}
                  row={row}
                  isActivePath={selectedBatchId === row.group.batchId}
                  isPathTrunk={isOnSelectedPath(row)}
                  pathTone={pathTone}
                  canCancel={Boolean(onCancelBatch)}
                  onToggle={toggleBatchCollapsed}
                  onCancel={openBatchCancel}
                  onKeyDown={onBatchKeyDown}
                />
              );
            }
            const session = row.session;
            return (
              <SessionRow
                key={row.key}
                row={row}
                density={density}
                isSelected={activeSelectedId === session.session_id}
                isChecked={selectedSet.has(session.session_id)}
                isPathTrunk={isOnSelectedPath(row)}
                pathTone={pathTone}
                conflict={session.conflict ??
                  conflictBySession.get(session.session_id) ??
                  null}
                nowMs={terminalStatus(session.status) ? 0 : nowMs}
                maxContinuationRounds={maxContinuationRounds}
                onSelect={onSelectSession}
                onToggleSelected={toggleSelected}
                onStatusFilter={onFilterStatus ? applyStatusFilter : undefined}
                onConflictFilter={
                  onToggleConflictFilter ? toggleConflictFilter : undefined
                }
                onKeyDown={onLeafKeyDown}
              />
            );
          })}
          {rows.length === 0 ? (
            <div className="dsn-tree__empty">
              <span className="dsn-tree__empty-icon">
                <WorkersIcon size={28} aria-hidden="true" />
              </span>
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
              count: pendingCancel?.sessionIds.length ?? 0,
            })}
          </p>
          <ul
            className="dsn-tree__dialog-list"
            aria-label={t("stream.batchDialogAffectedAria")}
          >
            {(pendingCancel?.sessionIds ?? []).map((sessionId) => (
              <li key={sessionId}>{sessionId}</li>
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
                count: pendingCancel?.sessionIds.length ?? 0,
              })}
            </button>
          </div>
        </div>
      </dialog>
    </section>
  );
}