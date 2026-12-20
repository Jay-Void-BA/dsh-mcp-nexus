import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type UIEvent,
} from "react";
import {
  AgentIcon,
  ApproveIcon,
  ArrowDownCircleIcon,
  AwaitingApprovalIcon,
  BatchIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  CloseIcon,
  CodeIcon,
  CopyIcon,
  CopiedIcon,
  ErrorIcon,
  InfoIcon,
  LockIcon,
  MemoryIcon,
  RejectIcon,
  ShieldIcon,
  SpinnerIcon,
  ThinkingIcon,
  ToolRunningIcon,
  WorkerStatusIcon,
} from "./Icons";
import {
  formatClock,
  formatCompactTokens,
  formatDuration,
  formatNumber as formatIntNumber,
  formatShortSessionId,
  normalizeToolStatus,
  useI18n,
  type TranslationKey,
} from "../i18n";
import {
  SESSION_EVENT_KIND_KEYS,
  TOKENS,
  WORKER_STATUS_META,
  sessionContextUsed,
  sessionWorkerId,
  workerStatusColor,
  type ApprovalDecision,
  type ApprovalRequest,
  type Density,
  type SessionEvent,
  type TokenUsage,
  type WorkerSession,
} from "./types";
import {
  buildErrorDiagnosis,
  buildErrorDiagnosticText,
  buildSessionBadges,
  buildStreamEvents,
  buildToolPreview,
  clamp,
  estimateHeight,
  eventBaseKey,
  eventText,
  findFirstLayoutItem,
  findLastLayoutItem,
  formatBytes,
  formatJson,
  selectSessionPreviews,
  toolText,
  truncateErrorMessage,
} from "./streamModel";

const STREAM_CSS = `
        .dsn-stream { display: flex; flex-direction: column; height: 100%; min-height: 0; background: var(--bg-surface, #111720); color: var(--text-primary, #E6EDF5); font-family: var(--font-sans); position: relative; }
        .dsn-stream * { box-sizing: border-box; }
        .dsn-stream__header { flex: 0 0 auto; display: flex; align-items: flex-start; gap: var(--space-3, 12px); padding: var(--space-2, 8px) var(--space-3, 12px); border-bottom: 1px solid var(--border-default, #2D3B4E); background: var(--bg-surface, #111720); }
        .dsn-stream__head-main { min-width: 0; flex: 1 1 auto; display: flex; flex-direction: column; gap: 3px; }
        .dsn-stream__head-line { display: flex; align-items: center; gap: 7px; min-width: 0; flex-wrap: wrap; }
        .dsn-stream__worker { font-family: var(--font-mono); font-size: var(--text-base, 0.875rem); font-weight: 700; color: var(--text-primary, #E6EDF5); }
        .dsn-stream__copy { display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; padding: 0; border: 1px solid transparent; border-radius: var(--radius-xs, 2px); background: transparent; color: var(--text-muted, #8A9DB2); cursor: pointer; flex: 0 0 auto; }
        .dsn-stream__copy:hover { border-color: var(--border-subtle, #1F2A37); background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
        .dsn-stream__copy:focus-visible { outline: var(--focus-ring-width, 2px) solid var(--focus-ring, #38BDF8); outline-offset: 1px; }
        .dsn-stream__status { display: inline-flex; align-items: center; gap: 4px; color: var(--dsn-status-color, #9FB0C4); font-size: var(--text-xs, 0.75rem); font-weight: 600; }
        .dsn-stream__tag { display: inline-flex; align-items: center; gap: 3px; padding: 0 4px; border: 1px solid var(--border-subtle, #1F2A37); border-radius: var(--radius-xs, 2px); color: var(--text-muted, #8A9DB2); font-size: 11px; line-height: 16px; }
        .dsn-stream__tag--batch { color: var(--signal-cyan-text, #7DD3FC); border-color: var(--signal-cyan-tint, #0C2538); background: var(--signal-cyan-tint, #0C2538); }
        .dsn-stream__head-meta-item { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .dsn-stream__head-meta-item:last-child { flex: 0 1 auto; }
        .dsn-stream__head-meta-sep { color: var(--border-control, #5A718F); }
        .dsn-stream__head-meta { display: flex; align-items: center; gap: 0; color: var(--text-muted, #8A9DB2); font-family: var(--font-mono); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .dsn-stream__head-actions { display: flex; align-items: center; gap: 6px; flex: 0 0 auto; }
        .dsn-stream__action {
          display: inline-flex; align-items: center; justify-content: center; gap: 4px;
          min-height: 26px; padding: 0 8px;
          border: 1px solid var(--border-control, #5A718F);
          border-radius: var(--radius-sm, 4px);
          background: transparent; color: var(--text-secondary, #9FB0C4);
          font: inherit; font-size: var(--text-xs, 0.75rem); cursor: pointer; white-space: nowrap; flex-shrink: 0;
          transition: background var(--dur-fast, 140ms) ease, border-color var(--dur-fast, 140ms) ease, color var(--dur-fast, 140ms) ease;
        }
        .dsn-stream__action:hover { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
        .dsn-stream__action--danger { border-color: var(--signal-red, #F87171); color: var(--signal-red-text, #FCA5A5); }
        .dsn-stream__action--danger:hover { background: var(--signal-red-tint, #3B1219); color: var(--signal-red-text, #FCA5A5); }
        .dsn-stream__action--confirm { background: var(--action-danger-bg, #B91C1C); border-color: var(--action-danger-bg, #B91C1C); color: var(--text-primary, #FFFFFF); min-width: 138px; white-space: nowrap; font-variant-numeric: tabular-nums; font-feature-settings: "tnum" 1; flex-shrink: 0; }
        html[lang="zh-CN"] .dsn-stream__action--confirm { min-width: 118px; }
        .dsn-stream__action:disabled { opacity: 0.58; cursor: not-allowed; }
        .dsn-stream__action:focus-visible, .dsn-stream__raw-button:focus-visible, .dsn-stream__thought-toggle:focus-visible, .dsn-stream__expand:focus-visible, .dsn-stream__tail-pill:focus-visible, .dsn-stream__tool-error-copy:focus-visible { outline: var(--focus-ring-width, 2px) solid var(--focus-ring, #38BDF8); outline-offset: var(--focus-ring-offset, 2px); }
        .dsn-stream__context { width: 154px; display: flex; flex-direction: column; gap: 3px; flex: 0 0 auto; }
        .dsn-stream__context-bar { height: 4px; border-radius: 1px; background: var(--bg-surface-inset, #080C10); overflow: hidden; }
        .dsn-stream__context-fill { height: 100%; border-radius: 1px; background: var(--dsn-context-tone, #38BDF8); }
        .dsn-stream__context-text { color: var(--text-muted, #8A9DB2); font-family: var(--font-mono); font-size: 11px; font-variant-numeric: tabular-nums; white-space: nowrap; }
        .dsn-stream__scroll { position: relative; flex: 1 1 auto; min-height: 0; overflow: auto; overscroll-behavior: contain; scrollbar-color: var(--border-control, #5A718F) transparent; scrollbar-width: thin; }
        .dsn-stream__scroll:focus-visible { outline: var(--focus-ring-width, 2px) solid var(--focus-ring, #38BDF8); outline-offset: -2px; }
        .dsn-stream__approval-banner {
          position: sticky; top: 0; z-index: var(--z-sticky, 10);
          display: flex; align-items: flex-start; gap: 10px;
          padding: 8px var(--space-3, 12px);
          background: var(--signal-amber-tint, #33240B);
          border-bottom: 1px solid var(--signal-amber, #FBBF24);
          border-left: 3px solid var(--signal-amber, #FBBF24);
          color: var(--text-primary, #E6EDF5);
        }
        .dsn-stream__approval-icon { color: var(--signal-amber, #FBBF24); flex: 0 0 auto; padding-top: 1px; }
        .dsn-stream__approval-body { min-width: 0; flex: 1 1 auto; display: flex; flex-direction: column; gap: 2px; }
        .dsn-stream__approval-title { display: flex; align-items: center; gap: 6px; font-size: var(--text-sm, 0.8125rem); font-weight: 600; color: var(--signal-amber, #FBBF24); }
        .dsn-stream__approval-meta { color: var(--text-secondary, #9FB0C4); font-family: var(--font-mono); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .dsn-stream__approval-locked { display: inline-flex; align-items: center; gap: 3px; color: var(--signal-amber, #FBBF24); font-size: 12px; line-height: 1.4; }
        .dsn-stream__approval-actions { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; flex: 0 0 auto; }
        .dsn-stream__approval-button { min-height: 25px; padding: 0 7px; font-size: 11px; display: inline-flex; align-items: center; gap: 3px; white-space: nowrap; flex-shrink: 0; }
        .dsn-stream__approval-button--allow { background: var(--action-approve-bg, #047857); border-color: var(--action-approve-bg, #047857); color: var(--text-primary, #FFFFFF); }
        .dsn-stream__approval-button--allow:hover { background: var(--action-approve-hover, #059669); }
        .dsn-stream__approval-button--reject { border-color: var(--signal-red, #F87171); color: var(--signal-red-text, #FCA5A5); }
        .dsn-stream__spacer { position: relative; width: 100%; }
        .dsn-stream__event { position: absolute; left: 0; right: 0; padding: 7px var(--space-3, 12px) 8px; border-bottom: 1px solid var(--border-subtle, #1F2A37); background: var(--bg-surface, #111720); overflow: hidden; }
        .dsn-stream__event:hover { background: color-mix(in srgb, var(--bg-surface, #111720) 92%, var(--bg-hover, #1D2836)); }
        .dsn-stream__event-head { display: flex; align-items: center; gap: 7px; min-width: 0; margin-bottom: 4px; }
        .dsn-stream__event-label { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; font-weight: 600; color: var(--text-secondary, #9FB0C4); white-space: nowrap; }
        .dsn-stream__event-seq { color: var(--text-muted, #8A9DB2); font-family: var(--font-mono); font-size: 11px; font-variant-numeric: tabular-nums; white-space: nowrap; }
        .dsn-stream__event-spacer { flex: 1 1 auto; }
        .dsn-stream__raw-button { display: inline-flex; align-items: center; gap: 3px; min-height: 19px; padding: 0 5px; border: 1px solid var(--border-subtle, #1F2A37); border-radius: var(--radius-xs, 2px); background: transparent; color: var(--text-muted, #8A9DB2); font: inherit; font-family: var(--font-mono); font-size: 11px; cursor: pointer; }
        .dsn-stream__raw-button:hover, .dsn-stream__raw-button[aria-expanded="true"] { border-color: var(--border-control, #5A718F); color: var(--text-primary, #E6EDF5); background: var(--bg-surface-inset, #080C10); }
        .dsn-stream__raw { margin-top: 6px; border: 1px solid var(--border-default, #2D3B4E); border-radius: var(--radius-sm, 4px); background: var(--bg-surface-inset, #080C10); overflow: hidden; }
        .dsn-stream__raw-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 3px 6px; border-bottom: 1px solid var(--border-subtle, #1F2A37); color: var(--text-muted, #8A9DB2); font-size: 11px; font-family: var(--font-mono); }
        .dsn-stream__raw-copy { display: inline-flex; align-items: center; gap: 3px; border: 0; background: transparent; color: var(--text-muted, #8A9DB2); font: inherit; font-size: 11px; cursor: pointer; padding: 1px 3px; border-radius: var(--radius-xs, 2px); }
        .dsn-stream__raw-copy:hover { color: var(--text-primary, #E6EDF5); background: var(--bg-hover, #1D2836); }
        .dsn-stream__raw pre { margin: 0; padding: 7px; max-height: 210px; overflow: auto; color: var(--text-secondary, #9FB0C4); font-family: var(--font-mono); font-size: 11px; line-height: 1.45; white-space: pre-wrap; overflow-wrap: anywhere; }
        .dsn-stream__thought-toggle { display: flex; align-items: center; gap: 6px; max-width: 100%; min-height: 24px; padding: 0; border: 0; background: transparent; color: var(--text-secondary, #9FB0C4); font: inherit; font-size: var(--text-xs, 0.75rem); cursor: pointer; text-align: left; }
        .dsn-stream__thought-toggle:hover { color: var(--text-primary, #E6EDF5); }
        .dsn-stream__thought-summary { color: var(--text-muted, #8A9DB2); font-family: var(--font-mono); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .dsn-stream__thought-body { margin-top: 5px; padding: 6px 8px; border-left: 2px solid var(--signal-cyan-tint, #0C2538); background: var(--bg-surface-inset, #080C10); color: var(--text-secondary, #9FB0C4); font-family: var(--font-mono); font-size: 11px; line-height: 1.48; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 360px; overflow: auto; }
        .dsn-stream__message { max-width: var(--measure-prose, 72ch); color: var(--text-primary, #E6EDF5); font-size: var(--stream-font-size, 0.875rem); line-height: var(--leading-normal, 1.55); white-space: pre-wrap; overflow-wrap: anywhere; }
        .dsn-stream__prompt { max-width: var(--measure-prose, 72ch); padding: 5px 8px; border-left: 2px solid var(--signal-cyan, #38BDF8); background: var(--bg-surface-inset, #080C10); color: var(--text-secondary, #9FB0C4); font-family: var(--font-mono); font-size: 11px; line-height: 1.48; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 260px; overflow: auto; }
        .dsn-stream__tool-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-bottom: 4px; }
        .dsn-stream__tool-name { color: var(--signal-teal, #2DD4BF); font-family: var(--font-mono); font-size: var(--text-xs, 0.75rem); font-weight: 600; }
        .dsn-stream__tool-status { display: inline-flex; align-items: center; gap: 3px; font-size: 11px; color: var(--dsn-tool-tone, #9FB0C4); }
        .dsn-stream__tool-duration { color: var(--text-muted, #8A9DB2); font-family: var(--font-mono); font-size: 11px; }
        .dsn-stream__tool-error-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 2px; }
        .dsn-stream__tool-error-label { color: var(--signal-red-text, #FCA5A5); font-family: var(--font-mono); font-size: 11px; font-weight: 600; }
        .dsn-stream__tool-error-copy { display: inline-flex; align-items: center; gap: 3px; min-height: 20px; padding: 0 5px; border: 1px solid var(--signal-red, #F87171); border-radius: var(--radius-xs, 2px); background: transparent; color: var(--signal-red-text, #FCA5A5); font: inherit; font-size: 11px; cursor: pointer; }
        .dsn-stream__tool-error-copy:hover { background: var(--bg-hover, #1D2836); }
        .dsn-stream__tool-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 4px; }
        .dsn-stream__tool-stats { color: var(--text-muted, #8A9DB2); font-family: var(--font-mono); font-size: 11px; }
        .dsn-stream__expand { display: inline-flex; align-items: center; gap: 3px; min-height: 20px; padding: 0 5px; border: 1px solid var(--border-subtle, #1F2A37); border-radius: var(--radius-xs, 2px); background: transparent; color: var(--text-muted, #8A9DB2); font: inherit; font-size: 11px; cursor: pointer; }
        .dsn-stream__expand:hover { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
        .dsn-stream__code { margin: 0; padding: 6px 7px; background: var(--bg-surface-inset, #080C10); border: 1px solid var(--border-subtle, #1F2A37); border-radius: var(--radius-sm, 4px); color: var(--text-secondary, #9FB0C4); font-family: var(--font-mono); font-size: 11px; line-height: 1.45; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 340px; overflow: auto; }
        .dsn-stream__omission { color: var(--signal-amber, #FBBF24); }
        .dsn-stream__usage { display: flex; flex-direction: column; gap: 4px; }
        .dsn-stream__usage-line { display: flex; align-items: center; gap: 6px; color: var(--text-muted, #8A9DB2); font-family: var(--font-mono); font-size: 11px; }
        .dsn-stream__usage-bar { height: 3px; border-radius: 1px; background: var(--bg-surface-inset, #080C10); overflow: hidden; max-width: var(--measure-prose, 72ch); }
        .dsn-stream__usage-fill { height: 100%; background: var(--dsn-usage-tone, #38BDF8); }
        .dsn-stream__audit { display: flex; align-items: center; gap: 5px; color: var(--text-secondary, #9FB0C4); font-size: var(--text-xs, 0.75rem); }
        .dsn-stream__audit--cancelled { color: var(--text-muted, #8A9DB2); }
        .dsn-stream__divider { display: flex; align-items: center; gap: 9px; color: var(--text-muted, #8A9DB2); font-family: var(--font-mono); font-size: 11px; }
        .dsn-stream__divider::before, .dsn-stream__divider::after { content: ""; height: 1px; flex: 1 1 auto; background: var(--border-subtle, #1F2A37); }
        .dsn-stream__divider--warning { color: var(--signal-amber, #FBBF24); }
        .dsn-stream__divider--success { color: var(--signal-jade, #34D399); }
        .dsn-stream__empty { padding: 32px 16px; text-align: center; color: var(--text-muted, #8A9DB2); font-size: var(--text-sm, 0.8125rem); }
        .dsn-stream__tail-pill {
          position: absolute; right: 16px; bottom: 15px; z-index: var(--z-popover, 40);
          display: inline-flex; align-items: center; gap: 6px;
          min-height: 30px; padding: 0 10px;
          border: 1px solid var(--signal-cyan, #38BDF8);
          border-radius: 15px;
          background: var(--bg-surface-elevated, #17202C);
          color: var(--signal-cyan-text, #7DD3FC);
          box-shadow: var(--shadow-popover, 0 8px 24px rgba(0, 0, 0, 0.48));
          font: inherit; font-size: var(--text-xs, 0.75rem); font-weight: 600; cursor: pointer;
        }
        .dsn-stream__tail-pill:hover { background: var(--bg-hover, #1D2836); }
        .dsn-stream__sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
        .dsn-stream__spinner { animation: dsn-stream-spin 0.9s linear infinite; }
        @keyframes dsn-stream-spin { to { transform: rotate(360deg); } }
        .dsn-batch-dialog {
          width: min(560px, calc(100vw - 32px));
          max-height: min(620px, calc(100vh - 32px));
          padding: 0; border: 1px solid var(--border-control, #5A718F);
          border-radius: var(--radius-md, 6px);
          background: var(--bg-surface-elevated, #17202C);
          color: var(--text-primary, #E6EDF5);
          box-shadow: var(--shadow-popover, 0 8px 24px rgba(0, 0, 0, 0.48));
          font-family: var(--font-sans);
        }
        .dsn-batch-dialog::backdrop { background: var(--bg-backdrop, rgba(8, 12, 16, 0.72)); }
        .dsn-batch-dialog__head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; padding: 12px 14px; border-bottom: 1px solid var(--border-default, #2D3B4E); }
        .dsn-batch-dialog__title { margin: 0; font-size: var(--text-md, 1rem); font-weight: 600; }
        .dsn-batch-dialog__subtitle { margin: 4px 0 0; color: var(--text-muted, #8A9DB2); font-size: var(--text-xs, 0.75rem); line-height: 1.5; }
        .dsn-batch-dialog__close { display: inline-flex; justify-content: center; align-items: center; width: 28px; height: 28px; padding: 0; border: 1px solid transparent; border-radius: var(--radius-sm, 4px); background: transparent; color: var(--text-muted, #8A9DB2); cursor: pointer; }
        .dsn-batch-dialog__close:hover { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
        .dsn-batch-dialog__list { margin: 0; padding: 6px 14px; list-style: none; max-height: 320px; overflow: auto; }
        .dsn-batch-dialog__item { display: grid; grid-template-columns: 86px minmax(0, 1fr) 112px; gap: 8px; align-items: center; padding: 5px 0; border-bottom: 1px solid var(--border-subtle, #1F2A37); font-family: var(--font-mono); font-size: 11px; }
        .dsn-batch-dialog__item:last-child { border-bottom: 0; }
        .dsn-batch-dialog__worker { color: var(--text-primary, #E6EDF5); font-weight: 600; }
        .dsn-batch-dialog__cwd { color: var(--text-muted, #8A9DB2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .dsn-batch-dialog__status { display: inline-flex; align-items: center; gap: 4px; color: var(--text-secondary, #9FB0C4); font-family: var(--font-sans); }
        .dsn-batch-dialog__foot { display: flex; align-items: center; justify-content: flex-end; gap: 8px; padding: 10px 14px; border-top: 1px solid var(--border-default, #2D3B4E); }
        .dsn-batch-dialog__error { padding: 0 14px 6px; color: var(--signal-red-text, #FCA5A5); font-size: var(--text-xs, 0.75rem); }
        .dsn-batch-dialog__button { display: inline-flex; align-items: center; gap: 4px; min-height: 28px; padding: 0 10px; border: 1px solid var(--border-control, #5A718F); border-radius: var(--radius-sm, 4px); background: transparent; color: var(--text-secondary, #9FB0C4); font: inherit; font-size: var(--text-xs, 0.75rem); cursor: pointer; }
        .dsn-batch-dialog__button:hover { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
        .dsn-batch-dialog__button--danger { background: var(--action-danger-bg, #B91C1C); border-color: var(--action-danger-bg, #B91C1C); color: var(--text-primary, #FFFFFF); }
        .dsn-batch-dialog__button--danger:hover { background: var(--action-danger-hover, #DC2626); }
        .dsn-batch-dialog__button:disabled { opacity: 0.58; cursor: not-allowed; }
        .dsn-batch-dialog__button:focus-visible, .dsn-batch-dialog__close:focus-visible { outline: var(--focus-ring-width, 2px) solid var(--focus-ring, #38BDF8); outline-offset: 2px; }
        @media (max-width: 1023px) {
          .dsn-stream__context { display: none; }
          .dsn-stream__head-meta { max-width: 360px; }
        }
        .dsn-stream__status-strip {
          flex: 0 0 auto; display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
          padding: 5px var(--space-3, 12px);
          border-bottom: 1px solid var(--border-subtle, #1F2A37);
          background: var(--signal-amber-tint, #33240B);
          color: var(--text-primary, #E6EDF5);
          font-size: var(--text-xs, 0.75rem);
        }
        .dsn-stream__badge {
          display: inline-flex; align-items: center; gap: 3px;
          padding: 1px 6px; border-radius: var(--radius-xs, 2px);
          border: 1px solid var(--border-control, #5A718F);
          font-weight: 600; white-space: nowrap;
        }
        .dsn-stream__badge--continue {
          color: var(--signal-cyan-text, #7DD3FC);
          border-color: var(--signal-cyan, #38BDF8);
        }
        .dsn-stream__badge--truncated {
          color: var(--signal-amber, #FBBF24);
          border-color: var(--signal-amber, #FBBF24);
        }
        .dsn-stream__badge--stop {
          color: var(--text-secondary, #9FB0C4);
        }
        .dsn-stream__badge-hint {
          color: var(--text-secondary, #9FB0C4);
          min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        }
        .dsn-stream__previews {
          flex: 0 0 auto; display: flex; flex-direction: column; gap: 3px;
          padding: 5px var(--space-3, 12px);
          border-bottom: 1px solid var(--border-subtle, #1F2A37);
          background: var(--bg-surface-inset, #080C10);
          font-family: var(--font-mono); font-size: 11px;
        }
        .dsn-stream__preview {
          display: flex; align-items: baseline; gap: 6px; min-width: 0;
        }
        .dsn-stream__preview-label {
          flex: 0 0 auto; font-weight: 600;
          color: var(--text-muted, #8A9DB2);
        }
        .dsn-stream__preview-text {
          min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
          color: var(--text-secondary, #9FB0C4);
        }
        .dsn-stream__preview--thought .dsn-stream__preview-text {
          font-style: italic;
        }
        .dsn-stream__preview--output .dsn-stream__preview-text {
          color: var(--text-primary, #E6EDF5);
        }
        .dsn-error-banner-expand {
          display: inline-flex; align-items: center; gap: 3px;
          align-self: flex-start; margin-top: 4px; padding: 0 5px; min-height: 20px;
          border: 1px solid var(--border-subtle, #1F2A37);
          border-radius: var(--radius-xs, 2px);
          background: transparent; color: var(--text-muted, #8A9DB2);
          font: inherit; font-size: 11px; cursor: pointer;
        }
        .dsn-error-banner-expand:hover { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
        .dsn-error-banner-expand:focus-visible { outline: var(--focus-ring-width, 2px) solid var(--focus-ring, #38BDF8); outline-offset: 2px; }
        .dsn-stream__load-older { display: flex; justify-content: center; padding: 8px var(--space-3, 12px); border-bottom: 1px solid var(--border-subtle, #1F2A37); background: var(--bg-surface-inset, #080C10); }
        .dsn-stream__load-older-btn { display: inline-flex; align-items: center; gap: 6px; min-height: 26px; padding: 0 12px; border: 1px solid var(--border-control, #5A718F); border-radius: var(--radius-sm, 4px); background: transparent; color: var(--text-secondary, #9FB0C4); font: inherit; font-size: var(--text-xs, 0.75rem); cursor: pointer; }
        .dsn-stream__load-older-btn:hover:not(:disabled) { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
        .dsn-stream__load-older-btn:disabled { opacity: 0.6; cursor: not-allowed; }
        @media (prefers-reduced-motion: reduce) {
          .dsn-stream__spinner { animation: none !important; }
          .dsn-stream__action, .dsn-stream__tail-pill { transition: none !important; }
        }
`;

export interface SessionDetailStreamProps {
  session?: WorkerSession | null;
  events: readonly SessionEvent[];
  pendingApproval?: ApprovalRequest | null;
  density?: Density;
  readOnly?: boolean;
  hasMoreEvents?: boolean;
  loadingOlderEvents?: boolean;
  onLoadOlderEvents?: () => void | Promise<void>;
  maxContinuationRounds?: number;
  onCancelSession?: (sessionId: string) => void | Promise<void>;
  batchSessions?: readonly WorkerSession[];
  onCancelBatch?: (batchId: string, sessionIds: string[]) => void | Promise<void>;
  onOpenApprovals?: (requestId?: string) => void;
  onResolveApproval?: (requestId: string, decision: "allow_once" | "reject_once") => void | Promise<void>;
  /** Session ids whose cancel request is in flight; their approvals stay locked. */
  cancellingSessionIds?: readonly string[];
  jumpToSeq?: number | null;
  onJumpComplete?: () => void;
  className?: string;
  emptyMessage?: string;
}

export interface BatchCancelDialogProps {
  open: boolean;
  batchId: string;
  sessions: readonly WorkerSession[];
  onClose: () => void;
  onConfirm: (batchId: string, sessionIds: string[]) => void | Promise<void>;
}

interface DisplayItem {
  key: string;
  event: SessionEvent;
  measureKey: string;
}

interface LayoutItem extends DisplayItem {
  offset: number;
  height: number;
  measured: boolean;
}

const STREAM_OVERSCAN = 8;
/** Distance from the bottom within which the tail lock keeps following. */
const TAIL_LOCK_THRESHOLD_PX = 24;
/** Two-step cancel confirmation window; the label ticks down every second. */
const CANCEL_CONFIRM_SECONDS = 3;
const SESSION_COPY_KEY = "__dsn_session_id__";

/** Esc must yield to text entry; IME confirmation also arrives as Escape. */
function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select";
}

type NormalizedToolStatus = ReturnType<typeof normalizeToolStatus>;

const TOOL_STATUS_KEYS: Record<NormalizedToolStatus, TranslationKey> = {
  completed: "tool.status.completed",
  failed: "tool.status.failed",
  running: "tool.status.running",
  pending: "tool.status.pending",
};

const DECISION_KEYS: Record<ApprovalDecision, TranslationKey> = {
  allow_once: "stream.approvalAllowedOnce",
  reject_once: "stream.approvalRejectedOnce",
  policy_allow: "stream.approvalAllowedByPolicy",
  expired_cancelled: "stream.approvalExpiredCancelled",
};

/** Bug 4 / line-232 landmine: tone comes from the normalized enum, never a label. */
function toolStatusTone(status: string | null | undefined): string {
  switch (normalizeToolStatus(status)) {
    case "completed":
      return TOKENS.signalJade;
    case "failed":
      return TOKENS.signalRed;
    case "running":
      return TOKENS.signalTeal;
    default:
      return TOKENS.textMuted;
  }
}

interface ToolEventBodyProps {
  itemKey: string;
  event: SessionEvent;
  expanded: boolean;
  onToggle: (key: string) => void;
}

const ToolEventBody = memo(function ToolEventBody({
  itemKey,
  event,
  expanded,
  onToggle,
}: ToolEventBodyProps) {
  const { t, locale } = useI18n();
  const [copiedFailed, setCopiedFailed] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const text = useMemo(() => toolText(event), [event]);
  const normalized = normalizeToolStatus(event.tool_status);
  const terminal = normalized === "completed" || normalized === "failed";
  const failed = normalized === "failed";
  // Failed tool calls render the full raw output; skip the truncated preview.
  const preview = useMemo(
    () => (failed ? null : buildToolPreview(text, locale, t)),
    [failed, text, locale, t],
  );
  const display = preview && preview.truncated && !expanded
    ? `${preview.head}\n\n${preview.omission}\n\n${preview.tail}`
    : text;
  const emptyCopy = terminal ? t("tool.noOutput") : t("stream.noArgs");

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const copyFailedOutput = async () => {
    if (!text) return;
    const ok = await copyText(text);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    if (!ok) {
      setCopiedFailed(false);
      setCopyFailed(true);
      copyTimerRef.current = window.setTimeout(() => setCopyFailed(false), 1_800);
      return;
    }
    setCopyFailed(false);
    setCopiedFailed(true);
    copyTimerRef.current = window.setTimeout(() => setCopiedFailed(false), 1_800);
  };

  return (
    <div>
      <div className="dsn-stream__tool-head">
        <span className="dsn-stream__tool-name">{event.tool_name ?? t("stream.toolUpdate")}</span>
        <span className="dsn-stream__tool-status" style={{ "--dsn-tool-tone": toolStatusTone(event.tool_status) } as CSSProperties}>
          <ToolRunningIcon size={10} aria-hidden="true" />
          {t(TOOL_STATUS_KEYS[normalized])}
        </span>
        {typeof event.duration_ms === "number" ? <span className="dsn-stream__tool-duration">{formatDuration(event.duration_ms, locale)}</span> : null}
      </div>
      {failed ? (
        text.length > 0 ? (
          <div className="dsn-tool-error">
            <div className="dsn-stream__tool-error-head">
              <span className="dsn-stream__tool-error-label">{t("stream.toolFailedError")}</span>
              <button
                type="button"
                className="dsn-stream__tool-error-copy"
                onClick={() => { void copyFailedOutput(); }}
                title={copyFailed ? t("action.copyFailed") : copiedFailed ? t("action.copied") : t("action.copy")}
                aria-label={copyFailed ? t("action.copyFailed") : copiedFailed ? t("action.copied") : t("action.copy")}
              >
                {copiedFailed ? <CopiedIcon size={10} aria-hidden="true" /> : <CopyIcon size={10} aria-hidden="true" />}
                {copyFailed ? t("action.copyFailed") : copiedFailed ? t("action.copied") : t("action.copy")}
              </button>
            </div>
            <pre className="dsn-tool-error-raw" aria-label={t("stream.toolFailedError")}>
              {text}
            </pre>
            <span className="dsn-stream__sr-only" role="status" aria-live="polite">
              {copyFailed ? t("action.copyFailed") : copiedFailed ? t("action.copied") : ""}
            </span>
          </div>
        ) : (
          <div className="dsn-stream__tool-stats">{emptyCopy}</div>
        )
      ) : text.length > 0 ? (
        <pre className="dsn-stream__code" aria-label={t("stream.argumentsAndResultAria", { tool: event.tool_name ?? t("stream.toolUpdate") })}>
          {display}
        </pre>
      ) : (
        <div className="dsn-stream__tool-stats">{emptyCopy}</div>
      )}
      {!failed && preview && preview.truncated ? (
        <div className="dsn-stream__tool-toolbar">
          <span className="dsn-stream__tool-stats">
            {t("stream.previewSummary", {
              lines: formatIntNumber(preview.totalLines, locale),
              bytes: formatBytes(preview.totalBytes),
            })}
          </span>
          <button
            type="button"
            className="dsn-stream__expand"
            aria-expanded={expanded}
            onClick={() => onToggle(itemKey)}
          >
            {expanded ? <ChevronUpIcon size={10} aria-hidden="true" /> : <ChevronDownIcon size={10} aria-hidden="true" />}
            {expanded ? t("action.collapseOutput") : t("action.showFullOutput", { bytes: formatBytes(preview.totalBytes) })}
          </button>
        </div>
      ) : null}
    </div>
  );
});

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the legacy copy path.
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

function contextTone(percentUsed: number): string {
  if (percentUsed >= 95) return TOKENS.signalRed;
  if (percentUsed >= 85) return TOKENS.signalAmber;
  return TOKENS.signalCyan;
}

function usageTone(usage: TokenUsage, session: WorkerSession | null | undefined): string {
  const used = usage.context_tokens ?? (session ? sessionContextUsed(session) : 0);
  const limit = usage.context_limit ?? session?.context_limit ?? 0;
  return contextTone(limit > 0 ? (used / limit) * 100 : 0);
}

export function SessionDetailStream({
  session,
  events,
  pendingApproval,
  density = "comfortable",
  readOnly = false,
  hasMoreEvents = false,
  loadingOlderEvents = false,
  onLoadOlderEvents,
  maxContinuationRounds,
  onCancelSession,
  batchSessions,
  onCancelBatch,
  onOpenApprovals,
  onResolveApproval,
  cancellingSessionIds = [],
  jumpToSeq = null,
  onJumpComplete,
  className,
  emptyMessage,
}: SessionDetailStreamProps) {
  const { t, locale, resolve } = useI18n();
  const stderrPanelId = useId();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const scrollRaf = useRef<number | null>(null);
  const heightsRef = useRef<Map<string, number>>(new Map());
  const previousCountRef = useRef(0);
  const tailLockedRef = useRef(true);
  const copyTimerRef = useRef<number | null>(null);
  const errorCopyTimerRef = useRef<number | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(480);
  const [measureVersion, setMeasureVersion] = useState(0);
  const [tailLocked, setTailLocked] = useState(true);
  const [unreadCount, setUnreadCount] = useState(0);
  const [expandedThoughts, setExpandedThoughts] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedTools, setExpandedTools] = useState<ReadonlySet<string>>(() => new Set());
  const [rawOpen, setRawOpen] = useState<ReadonlySet<string>>(() => new Set());
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [errorCopied, setErrorCopied] = useState(false);
  const [errorCopyFailed, setErrorCopyFailed] = useState(false);
  const [stderrExpanded, setStderrExpanded] = useState(false);
  const [errorMessageExpanded, setErrorMessageExpanded] = useState(false);
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [cancelSeconds, setCancelSeconds] = useState(CANCEL_CONFIRM_SECONDS);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [batchDialogOpen, setBatchDialogOpen] = useState(false);
  const [approvalBusy, setApprovalBusy] = useState<"allow_once" | "reject_once" | null>(null);

  const cancellingIds = useMemo(() => new Set(cancellingSessionIds), [cancellingSessionIds]);
  const approvalLocked = pendingApproval ? cancellingIds.has(pendingApproval.session_id) : false;

  // Bug 5: all-zero usage frames are pure noise and never become timeline rows.
  const mergedEvents = useMemo(() => buildStreamEvents(events), [events]);
  const latestLifecycleEvent = useMemo<SessionEvent | null>(() => {
    for (let index = mergedEvents.length - 1; index >= 0; index -= 1) {
      const candidate = mergedEvents[index];
      if (candidate && candidate.kind === "session_lifecycle") return candidate;
    }
    return null;
  }, [mergedEvents]);
  const latestErrorLifecycleEvent =
    latestLifecycleEvent?.status === "error" ? latestLifecycleEvent : null;
  const items = useMemo<DisplayItem[]>(
    () =>
      mergedEvents.map((event) => {
        const key = eventBaseKey(event);
        const thoughtOpen = expandedThoughts.has(key);
        const toolOpen = expandedTools.has(key);
        const isRawOpen = rawOpen.has(key);
        return {
          key,
          event,
          measureKey: `${key}|thought:${thoughtOpen ? 1 : 0}|tool:${toolOpen ? 1 : 0}|raw:${isRawOpen ? 1 : 0}`,
        };
      }),
    [mergedEvents, expandedThoughts, expandedTools, rawOpen],
  );

  const layout = useMemo<LayoutItem[]>(() => {
    let offset = 0;
    return items.map((item) => {
      const key = eventBaseKey(item.event);
      const estimated = estimateHeight(
        item.event,
        expandedThoughts.has(key),
        expandedTools.has(key),
        rawOpen.has(key),
      );
      const measuredHeight = heightsRef.current.get(item.measureKey);
      const height = measuredHeight ?? estimated;
      const entry: LayoutItem = { ...item, offset, height, measured: measuredHeight !== undefined };
      offset += height;
      return entry;
    });
  }, [items, expandedThoughts, expandedTools, rawOpen, measureVersion]);

  const totalHeight = layout.length > 0 ? layout[layout.length - 1]!.offset + layout[layout.length - 1]!.height : 0;
  const overscanPx = 520;
  const firstVisible = useMemo(
    () => findFirstLayoutItem(layout, Math.max(0, scrollTop - overscanPx)),
    [layout, scrollTop],
  );
  const lastVisible = useMemo(
    () => findLastLayoutItem(layout, scrollTop + viewportHeight + overscanPx),
    [layout, scrollTop, viewportHeight],
  );
  const visibleItems = layout.slice(
    Math.max(0, firstVisible - STREAM_OVERSCAN),
    Math.min(layout.length, lastVisible + STREAM_OVERSCAN + 1),
  );

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const update = () => setViewportHeight(Math.max(160, element.clientHeight));
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    return () => {
      if (scrollRaf.current !== null) cancelAnimationFrame(scrollRaf.current);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      if (errorCopyTimerRef.current !== null) window.clearTimeout(errorCopyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    setErrorCopied(false);
    setErrorCopyFailed(false);
    setStderrExpanded(false);
    setErrorMessageExpanded(false);
    // P2-6: never carry expansion keys from the previous session.
    setExpandedThoughts(new Set());
    setExpandedTools(new Set());
    setRawOpen(new Set());
    setCopiedKey(null);
    heightsRef.current.clear();
    setConfirmingCancel(false);
    setCancelSeconds(CANCEL_CONFIRM_SECONDS);
    setCancelBusy(false);
    setTailLocked(true);
    setUnreadCount(0);
    previousCountRef.current = 0;
    tailLockedRef.current = true;
  }, [session?.session_id]);

  useLayoutEffect(() => {
    if (!tailLocked) return;
    const element = scrollRef.current;
    if (!element) return;
    // P1-5: follow only while the tail lock is genuinely engaged. The ref is
    // updated synchronously by handleScroll so a user scroll-up wins over a
    // same-frame layout effect.
    if (!tailLockedRef.current) return;
    element.scrollTop = element.scrollHeight;
    setScrollTop(element.scrollTop);
  }, [tailLocked, totalHeight, items.length]);

  useEffect(() => {
    const previous = previousCountRef.current;
    const next = items.length;
    if (next > previous && !tailLocked) {
      setUnreadCount((count) => count + (next - previous));
    }
    previousCountRef.current = next;
  }, [items.length, tailLocked]);

  const lastHandledJumpRef = useRef<number | null>(null);
  const pendingJumpRef = useRef(false);
  useEffect(() => {
    if (jumpToSeq === null || jumpToSeq === undefined) {
      pendingJumpRef.current = false;
      lastHandledJumpRef.current = null;
      return;
    }
    // P1-5: respond once per nonce, but retry while the target has not loaded.
    if (
      lastHandledJumpRef.current === jumpToSeq &&
      !pendingJumpRef.current
    ) {
      return;
    }
    const index = items.findIndex((item) => item.event.seq_id >= jumpToSeq);
    const element = scrollRef.current;
    const target = index >= 0 ? layout[index] : undefined;
    if (element && target) {
      tailLockedRef.current = false;
      setTailLocked(false);
      element.scrollTop = Math.max(0, target.offset - 8);
      setScrollTop(element.scrollTop);
      lastHandledJumpRef.current = jumpToSeq;
      pendingJumpRef.current = false;
      onJumpComplete?.();
    } else {
      pendingJumpRef.current = true;
    }
  }, [jumpToSeq, items, layout, onJumpComplete]);

  useEffect(() => {
    if (!confirmingCancel) return;
    setCancelSeconds(CANCEL_CONFIRM_SECONDS);
    const interval = window.setInterval(() => {
      setCancelSeconds((seconds) => Math.max(0, seconds - 1));
    }, 1_000);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.key === "Process") return;
      if (isEditableTarget(document.activeElement)) return;
      if (event.key === "Escape") setConfirmingCancel(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [confirmingCancel]);

  useEffect(() => {
    if (confirmingCancel && cancelSeconds === 0) setConfirmingCancel(false);
  }, [cancelSeconds, confirmingCancel]);

  const visibleKeySignature = visibleItems.map((item) => item.measureKey).join("|");
  const measureObserverRef = useRef<ResizeObserver | null>(null);
  const observedMeasureNodesRef = useRef<Set<HTMLElement>>(new Set());
  useEffect(() => {
    return () => {
      measureObserverRef.current?.disconnect();
      measureObserverRef.current = null;
      observedMeasureNodesRef.current.clear();
    };
  }, []);
  useEffect(() => {
    const root = scrollRef.current;
    if (!root || typeof ResizeObserver === "undefined") return;
    const nodes = Array.from(
      root.querySelectorAll<HTMLElement>("[data-measure-key]"),
    );
    if (nodes.length === 0) return;
    let observer = measureObserverRef.current;
    if (!observer) {
      observer = new ResizeObserver((entries) => {
        let changed = false;
        for (const entry of entries) {
          const node = entry.target as HTMLElement;
          const key = node.dataset.measureKey;
          if (!key) continue;
          const height = node.offsetHeight;
          const previous = heightsRef.current.get(key);
          if (previous === undefined || Math.abs(previous - height) > 1) {
            heightsRef.current.set(key, height);
            changed = true;
          }
        }
        if (changed) setMeasureVersion((version) => version + 1);
      });
      measureObserverRef.current = observer;
    }
    const observed = observedMeasureNodesRef.current;
    const nextNodes = new Set(nodes);
    for (const node of observed) {
      if (!nextNodes.has(node)) {
        observer.unobserve(node);
        observed.delete(node);
      }
    }
    for (const node of nextNodes) {
      if (!observed.has(node)) {
        observer.observe(node);
        observed.add(node);
      }
    }
  }, [visibleKeySignature]);

  const handleScroll = (event: UIEvent<HTMLDivElement>) => {
    const element = event.currentTarget;
    const distance =
      element.scrollHeight - element.scrollTop - element.clientHeight;
    // Update the ref synchronously so a same-frame layout effect cannot
    // override a user scroll-up before the rAF state flush.
    tailLockedRef.current = distance <= TAIL_LOCK_THRESHOLD_PX;
    if (scrollRaf.current !== null) return;
    scrollRaf.current = requestAnimationFrame(() => {
      scrollRaf.current = null;
      setScrollTop(element.scrollTop);
      if (tailLockedRef.current) {
        setTailLocked(true);
        setUnreadCount(0);
      } else {
        setTailLocked(false);
      }
    });
  };

  const resumeTail = () => {
    tailLockedRef.current = true;
    setTailLocked(true);
    setUnreadCount(0);
    const element = scrollRef.current;
    if (element) {
      element.scrollTop = element.scrollHeight;
      setScrollTop(element.scrollTop);
    }
  };

  const toggleSetValue = useCallback(
    (
      setter: (
        updater: (current: ReadonlySet<string>) => ReadonlySet<string>,
      ) => void,
      key: string,
    ) => {
      setter((current) => {
        const next = new Set(current);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });
    },
    [],
  );

  const toggleTool = useCallback(
    (key: string) => toggleSetValue(setExpandedTools, key),
    [toggleSetValue],
  );

  const copyEventRaw = async (key: string, event: SessionEvent) => {
    const ok = await copyText(formatJson(event.raw ?? event));
    if (!ok) return;
    setCopiedKey(key);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopiedKey(null), 1_800);
  };

  const copySessionId = async () => {
    if (!session) return;
    const ok = await copyText(session.session_id);
    if (!ok) return;
    setCopiedKey(SESSION_COPY_KEY);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopiedKey(null), 1_800);
  };

  const handleCancelSession = async () => {
    if (!session || !onCancelSession) return;
    if (!confirmingCancel) {
      setConfirmingCancel(true);
      return;
    }
    setCancelBusy(true);
    try {
      await onCancelSession(session.session_id);
      setConfirmingCancel(false);
    } finally {
      setCancelBusy(false);
    }
  };

  const handleBannerApproval = async (decision: "allow_once" | "reject_once") => {
    if (!pendingApproval || !onResolveApproval || approvalBusy || approvalLocked) return;
    setApprovalBusy(decision);
    try {
      await onResolveApproval(pendingApproval.request_id, decision);
    } finally {
      setApprovalBusy(null);
    }
  };

  const contextUsed = session ? sessionContextUsed(session) : 0;
  const contextLimit = session?.context_limit ?? 0;
  const contextPercent = contextLimit > 0 ? clamp((contextUsed / contextLimit) * 100, 0, 100) : 0;
  const showContextTrack = contextLimit > 0 || contextUsed > 0;
  const sessionStatus = session?.status;
  const sessionStatusMeta = sessionStatus ? WORKER_STATUS_META[sessionStatus] : undefined;
  const batchSessionsForDialog = batchSessions ?? (session ? [session] : []);
  // Bug 7: short id as title, full id only in the copy button / title attribute.
  const sessionTitle = session
    ? session.label ?? formatShortSessionId(session.session_id)
    : "";
  const hasCustomLabel = Boolean(session?.label && session.label !== session.session_id);
  const providerModel = session
    ? session.provider && session.model
      ? session.provider === session.model
        ? session.model
        : `${session.provider}/${session.model}`
      : session.provider || session.model
    : "";
  const metaItems: Array<{ key: string; value: string; title?: string }> = [];
  if (session) {
    metaItems.push({ key: "cwd", value: session.cwd, title: session.cwd });
    if (providerModel) metaItems.push({ key: "provider", value: providerModel, title: providerModel });
    if (hasCustomLabel) {
      metaItems.push({
        key: "shortId",
        value: formatShortSessionId(session.session_id),
        title: session.session_id,
      });
    }
  }
  const sessionCopyLabel = copiedKey === SESSION_COPY_KEY ? t("action.copiedId") : t("action.copyId");
  // P0-2: error banner only reads error_message / error_code / stderr_tail;
  // last_summary is assistant output and never an error fallback.
  const errorDiagnosis = useMemo(
    () =>
      buildErrorDiagnosis({
        session,
        latestErrorLifecycleEvent,
        unknownMessage: t("errorBanner.unknown"),
      }),
    [session, latestErrorLifecycleEvent, t],
  );
  const showErrorBanner = errorDiagnosis.showBanner;
  const resolvedErrorCode = errorDiagnosis.code;
  const resolvedErrorMessage = errorDiagnosis.message ?? t("errorBanner.unknown");
  const resolvedStderrTail = errorDiagnosis.stderrTail;
  const stderrLineCount = errorDiagnosis.stderrLineCount;
  const errorMessageText = errorMessageExpanded
    ? { text: resolvedErrorMessage, truncated: false }
    : truncateErrorMessage(resolvedErrorMessage);
  const badges = useMemo(
    () => buildSessionBadges(session, maxContinuationRounds),
    [session, maxContinuationRounds],
  );
  const previews = useMemo(() => selectSessionPreviews(session), [session]);
  const buildErrorDiagnostic = () =>
    buildErrorDiagnosticText(errorDiagnosis, {
      codeUnknown: t("errorBanner.codeUnknown"),
      stderrHeader: t("errorBanner.stderrHeader"),
    });
  const copyErrorDiagnostic = async () => {
    const ok = await copyText(buildErrorDiagnostic());
    if (errorCopyTimerRef.current !== null) window.clearTimeout(errorCopyTimerRef.current);
    if (!ok) {
      setErrorCopied(false);
      setErrorCopyFailed(true);
      errorCopyTimerRef.current = window.setTimeout(() => setErrorCopyFailed(false), 1_800);
      return;
    }
    setErrorCopyFailed(false);
    setErrorCopied(true);
    errorCopyTimerRef.current = window.setTimeout(() => setErrorCopied(false), 1_800);
  };

  return (
    <section
      className={`dsn-stream${className ? ` ${className}` : ""}`}
      aria-label={session ? t("stream.aria", { id: sessionWorkerId(session) }) : t("stream.ariaGeneric")}
      data-density={density}
    >
      <style>{STREAM_CSS}</style>

      {session ? (
        <header className="dsn-stream__header">
          <div className="dsn-stream__head-main">
            <div className="dsn-stream__head-line">
              <span className="dsn-stream__worker" title={session.session_id}>{sessionTitle}</span>
              <button
                type="button"
                className="dsn-stream__copy"
                onClick={() => { void copySessionId(); }}
                aria-label={sessionCopyLabel}
                title={sessionCopyLabel}
              >
                {copiedKey === SESSION_COPY_KEY ? <CopiedIcon size={11} aria-hidden="true" /> : <CopyIcon size={11} aria-hidden="true" />}
                <span className="dsn-stream__sr-only" role="status" aria-live="polite">
                  {copiedKey === SESSION_COPY_KEY ? t("action.copiedId") : ""}
                </span>
              </button>
              {sessionStatus && sessionStatusMeta ? (
                <span className="dsn-stream__status" style={{ "--dsn-status-color": workerStatusColor(sessionStatus) } as CSSProperties}>
                  <WorkerStatusIcon status={sessionStatus} size={14} aria-hidden="true" />
                  {t(`status.${sessionStatus}`)}
                </span>
              ) : null}
              {session.mode === "batch" ? (
                <span className="dsn-stream__tag dsn-stream__tag--batch">
                  <BatchIcon size={10} aria-hidden="true" />
                  {session.batch_id ?? t("mode.batch")}
                </span>
              ) : (
                <span className="dsn-stream__tag">{t("mode.sync")}</span>
              )}
              {session.worktree_branch ? <span className="dsn-stream__tag">wt:{session.worktree_branch}</span> : null}
            </div>
            <div className="dsn-stream__head-meta">
              {metaItems.map((item, index) => (
                <span key={item.key} className="dsn-stream__head-meta-item">
                  {index > 0 ? <span className="dsn-stream__head-meta-sep" aria-hidden="true"> · </span> : null}
                  <span title={item.title}>{item.value}</span>
                </span>
              ))}
            </div>
          </div>
          {showContextTrack ? (
            <div className="dsn-stream__context" aria-label={t("stream.contextAria")}>
              <div
                className="dsn-stream__context-bar"
                role="img"
                aria-label={
                  contextLimit > 0
                    ? t("stream.contextWindowAria", {
                        used: formatIntNumber(contextUsed, locale),
                        limit: formatIntNumber(contextLimit, locale),
                        percent: contextPercent.toFixed(1),
                      })
                    : t("stream.contextUnavailable")
                }
              >
                <span className="dsn-stream__context-fill" style={{ width: `${contextPercent}%`, "--dsn-context-tone": contextTone(contextPercent) } as CSSProperties} />
              </div>
              <span className="dsn-stream__context-text">
                {contextLimit > 0
                  ? t("stream.contextText", {
                      used: formatCompactTokens(contextUsed),
                      limit: formatCompactTokens(contextLimit),
                      percent: contextPercent.toFixed(1),
                    })
                  : t("stream.contextUnavailable")}
              </span>
            </div>
          ) : null}
          {!readOnly ? (
            <div className="dsn-stream__head-actions">
              {session.batch_id && onCancelBatch ? (
                <button type="button" className="dsn-stream__action" onClick={() => setBatchDialogOpen(true)}>
                  <BatchIcon size={12} aria-hidden="true" />
                  {t("action.cancelBatch")}
                </button>
              ) : null}
              {onCancelSession ? (
                <button
                  type="button"
                  className={`dsn-stream__action${confirmingCancel ? " dsn-stream__action--confirm" : " dsn-stream__action--danger"}`}
                  onClick={() => { void handleCancelSession(); }}
                  disabled={cancelBusy}
                  aria-label={confirmingCancel ? t("stream.confirmCancelAria") : t("stream.cancelThisSession")}
                  title={confirmingCancel ? t("stream.cancelEscapeAria") : t("stream.cancelThisSession")}
                >
                  {cancelBusy ? <SpinnerIcon size={12} className="dsn-stream__spinner" aria-hidden="true" /> : <CloseIcon size={12} aria-hidden="true" />}
                  {cancelBusy
                    ? t("action.cancelling")
                    : confirmingCancel
                      ? t("action.confirmCancelCountdown", { sec: cancelSeconds })
                      : t("action.cancel")}
                </button>
              ) : null}
            </div>
          ) : null}
        </header>
      ) : null}

      {session &&
      (badges.truncatedIncomplete ||
        badges.autoContinueActive ||
        badges.continuationRounds > 0) ? (
        <div
          className="dsn-stream__status-strip"
          role="status"
          aria-live="polite"
        >
          {badges.autoContinueActive ? (
            <span
              className="dsn-stream__badge dsn-stream__badge--continue"
              role="note"
              aria-label={t("session.autoContinuingAria", {
                round: badges.continuationRounds,
                max: badges.maxContinuationRounds,
              })}
            >
              <SpinnerIcon size={11} className="dsn-stream__spinner" aria-hidden="true" />
              {t("session.autoContinuing", {
                round: badges.continuationRounds,
                max: badges.maxContinuationRounds,
              })}
            </span>
          ) : null}
          {badges.truncatedIncomplete ? (
            <span className="dsn-stream__badge dsn-stream__badge--truncated" role="note">
              <InfoIcon size={11} aria-hidden="true" />
              {t("session.truncated_incomplete")}
            </span>
          ) : null}
          {badges.stopReasonKey ? (
            <span className="dsn-stream__badge dsn-stream__badge--stop">
              {t("session.stopReason")} · {t(badges.stopReasonKey)}
            </span>
          ) : null}
          {badges.continuationExhausted ? (
            <span className="dsn-stream__badge dsn-stream__badge--truncated">
              {t("session.autoContinueExhausted", {
                max: badges.maxContinuationRounds,
              })}
            </span>
          ) : null}
          {badges.truncatedIncomplete && badges.stopReasonKey ? (
            <span className="dsn-stream__badge-hint">
              {t("session.truncated_incompleteHint", {
                reason: t(badges.stopReasonKey),
              })}
            </span>
          ) : null}
        </div>
      ) : null}

      {session && (previews.thoughtPreview || previews.lastOutput) ? (
        <div className="dsn-stream__previews">
          {previews.thoughtPreview ? (
            <div className="dsn-stream__preview dsn-stream__preview--thought">
              <span className="dsn-stream__preview-label">
                {t("session.thoughtPreview")}
              </span>
              <span className="dsn-stream__preview-text" title={previews.thoughtPreview}>
                {previews.thoughtPreview}
              </span>
            </div>
          ) : null}
          {previews.lastOutput ? (
            <div className="dsn-stream__preview dsn-stream__preview--output">
              <span className="dsn-stream__preview-label">
                {t("session.lastOutput")}
              </span>
              <span className="dsn-stream__preview-text" title={previews.lastOutput}>
                {previews.lastOutput}
              </span>
            </div>
          ) : null}
        </div>
      ) : null}

      {showErrorBanner ? (
        <div
          className="dsn-error-banner"
          role="alert"
          aria-label={t("errorBanner.title")}
        >
          <div className="dsn-error-banner-header">
            <span className="dsn-error-banner-icon">
              <ErrorIcon size={15} aria-hidden="true" />
            </span>
            <span className="dsn-error-banner-title">{t("errorBanner.title")}</span>
            {resolvedErrorCode ? (
              <code className="dsn-error-banner-code" title={resolvedErrorCode}>
                {resolvedErrorCode}
              </code>
            ) : null}
            <span className="dsn-error-banner-spacer" />
            <button
              type="button"
              className="dsn-error-banner-copy"
              onClick={() => { void copyErrorDiagnostic(); }}
              title={errorCopyFailed ? t("errorBanner.copyFailed") : errorCopied ? t("errorBanner.copied") : t("errorBanner.copy")}
              aria-label={errorCopyFailed ? t("errorBanner.copyFailed") : errorCopied ? t("errorBanner.copied") : t("errorBanner.copy")}
            >
              {errorCopied ? <CopiedIcon size={11} aria-hidden="true" /> : <CopyIcon size={11} aria-hidden="true" />}
              {errorCopyFailed ? t("errorBanner.copyFailed") : errorCopied ? t("errorBanner.copied") : t("errorBanner.copy")}
            </button>
          </div>
          <pre className="dsn-error-banner-pre">{errorMessageText.text}</pre>
          {errorMessageText.truncated || errorDiagnosis.messageTruncated ? (
            <button
              type="button"
              className="dsn-error-banner-expand"
              aria-expanded={errorMessageExpanded}
              onClick={() => setErrorMessageExpanded((open) => !open)}
            >
              {errorMessageExpanded
                ? <ChevronUpIcon size={11} aria-hidden="true" />
                : <ChevronDownIcon size={11} aria-hidden="true" />}
              {errorMessageExpanded
                ? t("action.collapseDetails")
                : t("action.expandDetails")}
            </button>
          ) : null}
          {resolvedStderrTail ? (
            <div className="dsn-error-banner-stderr-section">
              <button
                type="button"
                className="dsn-error-banner-stderr-toggle"
                aria-expanded={stderrExpanded}
                aria-controls={stderrExpanded ? stderrPanelId : undefined}
                onClick={() => setStderrExpanded((open) => !open)}
              >
                {stderrExpanded
                  ? <ChevronDownIcon size={11} aria-hidden="true" />
                  : <ChevronRightIcon size={11} aria-hidden="true" />}
                {t("errorBanner.stderrToggle", { lines: stderrLineCount })}
              </button>
              {stderrExpanded ? (
                <pre className="dsn-error-banner-stderr" id={stderrPanelId}>{resolvedStderrTail}</pre>
              ) : null}
            </div>
          ) : null}
          <span className="dsn-stream__sr-only" role="status" aria-live="polite">
            {errorCopyFailed
              ? t("errorBanner.copyFailed")
              : errorCopied
                ? t("errorBanner.copied")
                : ""}
          </span>
        </div>
      ) : null}

      <div
        className="dsn-stream__scroll"
        ref={scrollRef}
        onScroll={handleScroll}
        role="log"
        aria-live="off"
        aria-label={t("stream.eventLogAria")}
        tabIndex={0}
      >
        {pendingApproval ? (
          <div
            className="dsn-stream__approval-banner"
            role="region"
            aria-label={
              approvalLocked
                ? t("stream.pendingApprovalRegionLocked")
                : t("stream.pendingApprovalRegion")
            }
          >
            <span className="dsn-stream__approval-icon"><AwaitingApprovalIcon size={17} aria-hidden="true" /></span>
            <div className="dsn-stream__approval-body">
              <span className="dsn-stream__approval-title">
                {t("stream.pendingApprovalTitle", { tool: pendingApproval.tool_name })}
              </span>
              <span className="dsn-stream__approval-meta" title={pendingApproval.summary ?? pendingApproval.args_summary ?? ""}>
                {pendingApproval.summary ?? pendingApproval.args_summary ?? t("stream.pendingApprovalSummaryFallback")}
                {" · "}
                {pendingApproval.cwd}
                {pendingApproval.workspace_conflict ? ` · ${t("stream.sharedWriteRisk")}` : ""}
              </span>
              {approvalLocked ? (
                <span className="dsn-stream__approval-locked" role="note">
                  <LockIcon size={10} aria-hidden="true" />
                  {t("approval.locked")}
                </span>
              ) : null}
            </div>
            <span className="dsn-stream__approval-actions">
              {!readOnly && onResolveApproval ? (
                <>
                  <button
                    type="button"
                    className="dsn-stream__action dsn-stream__approval-button dsn-stream__approval-button--allow"
                    onClick={() => { void handleBannerApproval("allow_once"); }}
                    disabled={approvalBusy !== null || approvalLocked}
                    aria-label={approvalLocked ? t("stream.allowDisabledAria") : undefined}
                  >
                    {approvalBusy === "allow_once" ? <SpinnerIcon size={11} className="dsn-stream__spinner" aria-hidden="true" /> : <ApproveIcon size={11} aria-hidden="true" />}
                    {t("approval.allowOnce")}
                  </button>
                  <button
                    type="button"
                    className="dsn-stream__action dsn-stream__approval-button dsn-stream__approval-button--reject"
                    onClick={() => { void handleBannerApproval("reject_once"); }}
                    disabled={approvalBusy !== null || approvalLocked}
                    aria-label={approvalLocked ? t("stream.rejectDisabledAria") : undefined}
                  >
                    {approvalBusy === "reject_once" ? <SpinnerIcon size={11} className="dsn-stream__spinner" aria-hidden="true" /> : <RejectIcon size={11} aria-hidden="true" />}
                    {t("approval.rejectOnce")}
                  </button>
                </>
              ) : null}
              {onOpenApprovals ? (
                <button type="button" className="dsn-stream__action dsn-stream__approval-button" onClick={() => onOpenApprovals(pendingApproval.request_id)}>
                  {t("stream.openQueue")}
                </button>
              ) : null}
            </span>
          </div>
        ) : null}

        {hasMoreEvents && onLoadOlderEvents ? (
          <div className="dsn-stream__load-older">
            <button
              type="button"
              className="dsn-stream__load-older-btn"
              disabled={loadingOlderEvents}
              onClick={() => { void onLoadOlderEvents(); }}
            >
              {loadingOlderEvents ? <SpinnerIcon size={11} className="dsn-stream__spinner" aria-hidden="true" /> : null}
              {loadingOlderEvents ? t("stream.loadingOlder") : t("stream.loadOlder")}
            </button>
          </div>
        ) : null}

        <div className="dsn-stream__spacer" style={{ height: Math.max(totalHeight, viewportHeight) }}>
          {visibleItems.map((item, itemIndex) => {
            const event = item.event;
            const key = item.key;
            const rawIsOpen = rawOpen.has(key);
            const rawId = `dsn-raw-${itemIndex}-${key.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
            const eventLabel = t(SESSION_EVENT_KIND_KEYS[event.kind]);
            const isThought = event.kind === "agent_thought_chunk";
            const isTool = event.kind === "tool_call" || event.kind === "tool_call_update";
            const isThoughtOpen = isThought && expandedThoughts.has(key);
            const isToolOpen = isTool && expandedTools.has(key);
            const eventUsage = event.usage ?? {};
            return (
              <div
                key={key}
                className="dsn-stream__event"
                style={{ top: item.offset }}
                data-measure-key={item.measureKey}
                data-event-seq={event.seq_id}
              >
                <div className="dsn-stream__event-head">
                  <span className="dsn-stream__event-label">
                    {event.kind === "user_prompt" ? <ChevronRightIcon size={11} aria-hidden="true" /> : null}
                    {isThought ? <ThinkingIcon size={12} aria-hidden="true" /> : null}
                    {event.kind === "agent_message_chunk" ? <AgentIcon size={12} aria-hidden="true" /> : null}
                    {isTool ? <ToolRunningIcon size={12} aria-hidden="true" /> : null}
                    {event.kind === "usage_update" ? <MemoryIcon size={12} aria-hidden="true" /> : null}
                    {event.kind === "permission_resolved" || event.kind === "permission_audit" ? <ShieldIcon size={12} aria-hidden="true" /> : null}
                    {event.kind === "session_lifecycle" && event.status ? <WorkerStatusIcon status={event.status} size={12} aria-hidden="true" /> : null}
                    {event.kind === "system_divider" ? <InfoIcon size={12} aria-hidden="true" /> : null}
                    {eventLabel}
                  </span>
                  <span className="dsn-stream__event-seq">
                    {t("stream.eventSeq", {
                      seq: formatIntNumber(event.seq_id, locale),
                      time: formatClock(event.ts_ms, locale),
                    })}
                  </span>
                  <span className="dsn-stream__event-spacer" />
                  <button
                    type="button"
                    className="dsn-stream__raw-button"
                    aria-expanded={rawIsOpen}
                    aria-controls={rawId}
                    onClick={() => toggleSetValue(setRawOpen, key)}
                    title={t("stream.toggleRawAria")}
                  >
                    <CodeIcon size={10} aria-hidden="true" />
                    {t("stream.raw")}
                  </button>
                </div>

                {event.kind === "user_prompt" ? (
                  <div className="dsn-stream__prompt">{eventText(event)}</div>
                ) : null}

                {event.kind === "agent_thought_chunk" ? (
                  <div>
                    <button
                      type="button"
                      className="dsn-stream__thought-toggle"
                      aria-expanded={isThoughtOpen}
                      onClick={() => toggleSetValue(setExpandedThoughts, key)}
                    >
                      {isThoughtOpen ? <ChevronDownIcon size={12} aria-hidden="true" /> : <ChevronRightIcon size={12} aria-hidden="true" />}
                      <span>{t("stream.thinking")}</span>
                      <span className="dsn-stream__thought-summary">
                        {isThoughtOpen
                          ? `${t("stream.chars", { count: formatIntNumber(eventText(event).length, locale) })} · ${formatDuration(event.duration_ms, locale)}`
                          : `${t("stream.chars", { count: formatIntNumber(event.char_count ?? eventText(event).length, locale) })} · ${formatDuration(event.duration_ms, locale)} · ${(event.summary ?? eventText(event)).slice(0, 96)}${eventText(event).length > 96 ? "..." : ""}`}
                      </span>
                    </button>
                    {isThoughtOpen ? <div className="dsn-stream__thought-body">{eventText(event)}</div> : null}
                  </div>
                ) : null}

                {event.kind === "agent_message_chunk" ? (
                  <div className="dsn-stream__message">{eventText(event)}</div>
                ) : null}

                {event.kind === "tool_call" || event.kind === "tool_call_update" ? (
                  <ToolEventBody
                    itemKey={key}
                    event={event}
                    expanded={isToolOpen}
                    onToggle={toggleTool}
                  />
                ) : null}

                {event.kind === "usage_update" ? (
                  <div className="dsn-stream__usage">
                    <div className="dsn-stream__usage-line">
                      <MemoryIcon size={11} aria-hidden="true" />
                      <span>
                        {[
                          (eventUsage.context_limit ?? 0) > 0
                            ? t("stream.contextText", {
                                used: formatCompactTokens(eventUsage.context_tokens ?? 0),
                                limit: formatCompactTokens(eventUsage.context_limit ?? 0),
                                percent: clamp(((eventUsage.context_tokens ?? 0) / (eventUsage.context_limit || 1)) * 100, 0, 100).toFixed(1),
                              })
                            : (eventUsage.context_tokens ?? 0) > 0
                              ? t("history.ctxTokens", { count: formatCompactTokens(eventUsage.context_tokens ?? 0) })
                              : null,
                          (eventUsage.output_tokens ?? 0) > 0
                            ? t("stream.outputTokens", {
                                count: formatIntNumber(
                                  eventUsage.output_tokens ?? 0,
                                  locale,
                                ),
                              })
                            : null,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </div>
                    {(eventUsage.context_limit ?? 0) > 0 ? (
                      <div className="dsn-stream__usage-bar" role="img" aria-label={t("stream.contextUsageAria")}>
                        <span
                          className="dsn-stream__usage-fill"
                          style={{
                            width: `${clamp(((eventUsage.context_tokens ?? 0) / (eventUsage.context_limit || 1)) * 100, 0, 100)}%`,
                            "--dsn-usage-tone": usageTone(eventUsage, session),
                          } as CSSProperties}
                        />
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {event.kind === "permission_audit" || event.kind === "permission_resolved" ? (
                  <div className={`dsn-stream__audit${event.decision === "expired_cancelled" ? " dsn-stream__audit--cancelled" : ""}`}>
                    {event.decision === "expired_cancelled" ? <InfoIcon size={12} aria-hidden="true" /> : event.decision === "reject_once" ? <RejectIcon size={12} aria-hidden="true" /> : event.decision ? <ApproveIcon size={12} aria-hidden="true" /> : <ShieldIcon size={12} aria-hidden="true" />}
                    <span>
                      {event.decision
                        ? `${t(DECISION_KEYS[event.decision])}${event.resolved_by ? ` · ${t("stream.resolvedBy", { name: event.resolved_by })}` : ""}`
                        : eventText(event) || t("stream.permissionDecisionRecorded")}
                    </span>
                  </div>
                ) : null}

                {event.kind === "session_lifecycle" && event.status ? (
                  <div className="dsn-stream__audit">
                    <WorkerStatusIcon status={event.status} size={12} aria-hidden="true" />
                    <span>{t("stream.sessionStatus", { status: t(`status.${event.status}`) })}{event.reason ? ` · ${event.reason}` : ""}</span>
                  </div>
                ) : null}

                {event.kind === "system_divider" ? (
                  <div className={`dsn-stream__divider${event.tone === "warning" ? " dsn-stream__divider--warning" : event.tone === "success" ? " dsn-stream__divider--success" : ""}`}>
                    {resolve(event.i18nRef, event.text ?? "")}
                  </div>
                ) : null}

                {rawIsOpen ? (
                  <div className="dsn-stream__raw" id={rawId}>
                    <div className="dsn-stream__raw-head">
                      <span>{t("stream.rawPayload", { kind: event.kind })}</span>
                      <button type="button" className="dsn-stream__raw-copy" onClick={() => { void copyEventRaw(key, event); }}>
                        {copiedKey === key ? <CopiedIcon size={10} aria-hidden="true" /> : <CopyIcon size={10} aria-hidden="true" />}
                        {copiedKey === key ? t("action.copiedJson") : t("action.copyJson")}
                      </button>
                    </div>
                    <pre>{formatJson(event.raw ?? event)}</pre>
                  </div>
                ) : null}
              </div>
            );
          })}
          {layout.length === 0 ? (
            <div className="dsn-stream__empty">{emptyMessage ?? t("stream.emptySession")}</div>
          ) : null}
        </div>

      </div>

      {!tailLocked ? (
        <button type="button" className="dsn-stream__tail-pill" onClick={resumeTail}>
          <ArrowDownCircleIcon size={14} aria-hidden="true" />
          {unreadCount > 0
            ? t("stream.resumeTailCount", { count: unreadCount })
            : t("stream.resumeTail")}
        </button>
      ) : null}

      <BatchCancelDialog
        open={batchDialogOpen}
        batchId={session?.batch_id ?? ""}
        sessions={batchSessionsForDialog}
        onClose={() => setBatchDialogOpen(false)}
        onConfirm={async (batchId, sessionIds) => {
          await onCancelBatch?.(batchId, sessionIds);
          setBatchDialogOpen(false);
        }}
      />
    </section>
  );
}

const BATCH_DIALOG_CSS = `
  .dsn-batch-dialog {
    width: min(560px, calc(100vw - 32px));
    max-height: min(620px, calc(100vh - 32px));
    padding: 0; border: 1px solid var(--border-control, #5A718F);
    border-radius: var(--radius-md, 6px);
    background: var(--bg-surface-elevated, #17202C);
    color: var(--text-primary, #E6EDF5);
    box-shadow: var(--shadow-popover, 0 8px 24px rgba(0, 0, 0, 0.48));
    font-family: var(--font-sans);
  }
  .dsn-batch-dialog::backdrop { background: var(--bg-backdrop, rgba(8, 12, 16, 0.72)); }
  .dsn-batch-dialog__head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; padding: 12px 14px; border-bottom: 1px solid var(--border-default, #2D3B4E); }
  .dsn-batch-dialog__title { margin: 0; font-size: var(--text-md, 1rem); font-weight: 600; }
  .dsn-batch-dialog__subtitle { margin: 4px 0 0; color: var(--text-muted, #8A9DB2); font-size: var(--text-xs, 0.75rem); line-height: 1.5; }
  .dsn-batch-dialog__close { display: inline-flex; justify-content: center; align-items: center; width: 28px; height: 28px; padding: 0; border: 1px solid transparent; border-radius: var(--radius-sm, 4px); background: transparent; color: var(--text-muted, #8A9DB2); cursor: pointer; }
  .dsn-batch-dialog__close:hover { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
  .dsn-batch-dialog__list { margin: 0; padding: 6px 14px; list-style: none; max-height: 320px; overflow: auto; }
  .dsn-batch-dialog__item { display: grid; grid-template-columns: 86px minmax(0, 1fr) 112px; gap: 8px; align-items: center; padding: 5px 0; border-bottom: 1px solid var(--border-subtle, #1F2A37); font-family: var(--font-mono); font-size: 11px; }
  .dsn-batch-dialog__item:last-child { border-bottom: 0; }
  .dsn-batch-dialog__worker { color: var(--text-primary, #E6EDF5); font-weight: 600; }
  .dsn-batch-dialog__cwd { color: var(--text-muted, #8A9DB2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .dsn-batch-dialog__status { display: inline-flex; align-items: center; gap: 4px; color: var(--text-secondary, #9FB0C4); font-family: var(--font-sans); }
  .dsn-batch-dialog__foot { display: flex; align-items: center; justify-content: flex-end; gap: 8px; padding: 10px 14px; border-top: 1px solid var(--border-default, #2D3B4E); }
  .dsn-batch-dialog__error { padding: 0 14px 6px; color: var(--signal-red-text, #FCA5A5); font-size: var(--text-xs, 0.75rem); }
  .dsn-batch-dialog__button { display: inline-flex; align-items: center; gap: 4px; min-height: 28px; padding: 0 10px; border: 1px solid var(--border-control, #5A718F); border-radius: var(--radius-sm, 4px); background: transparent; color: var(--text-secondary, #9FB0C4); font: inherit; font-size: var(--text-xs, 0.75rem); cursor: pointer; }
  .dsn-batch-dialog__button:hover { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
  .dsn-batch-dialog__button--danger { background: var(--action-danger-bg, #B91C1C); border-color: var(--action-danger-bg, #B91C1C); color: var(--text-primary, #FFFFFF); }
  .dsn-batch-dialog__button--danger:hover { background: var(--action-danger-hover, #DC2626); }
  .dsn-batch-dialog__button:disabled { opacity: 0.58; cursor: not-allowed; }
  .dsn-batch-dialog__button:focus-visible, .dsn-batch-dialog__close:focus-visible { outline: var(--focus-ring-width, 2px) solid var(--focus-ring, #38BDF8); outline-offset: 2px; }
`;

export function BatchCancelDialog({
  open,
  batchId,
  sessions,
  onClose,
  onConfirm,
}: BatchCancelDialogProps) {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const titleId = useId();
  const [busy, setBusy] = useState(false);
  const [errorKey, setErrorKey] = useState<TranslationKey | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) {
        dialog.showModal();
        window.requestAnimationFrame(() => closeButtonRef.current?.focus());
      }
      setErrorKey(null);
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  const confirm = async () => {
    if (busy || sessions.length === 0) return;
    setBusy(true);
    setErrorKey(null);
    try {
      await onConfirm(
        batchId,
        sessions.map((item) => item.session_id),
      );
      onClose();
    } catch {
      setErrorKey("errors.batchCancelDialog");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <style>{BATCH_DIALOG_CSS}</style>
      <dialog
        ref={dialogRef}
        className="dsn-batch-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div className="dsn-batch-dialog__head">
        <div>
          <h2 className="dsn-batch-dialog__title" id={titleId}>
            {t("stream.batchDialogTitle", { batch: batchId || "—" })}
          </h2>
          <p className="dsn-batch-dialog__subtitle">
            {t("stream.batchDialogSubtitle", { count: sessions.length })}
          </p>
        </div>
        <button ref={closeButtonRef} type="button" className="dsn-batch-dialog__close" onClick={onClose} aria-label={t("stream.batchDialogCloseAria")}>
          <CloseIcon size={15} aria-hidden="true" />
        </button>
      </div>
      <ul className="dsn-batch-dialog__list" aria-label={t("stream.batchDialogAffectedAria")}>
        {sessions.map((item) => (
          <li className="dsn-batch-dialog__item" key={item.session_id}>
            <span className="dsn-batch-dialog__worker">{sessionWorkerId(item)}</span>
            <span className="dsn-batch-dialog__cwd" title={item.cwd}>{item.cwd}</span>
            <span className="dsn-batch-dialog__status">
              <WorkerStatusIcon status={item.status} size={11} aria-hidden="true" />
              {t(`status.${item.status}`)}
            </span>
          </li>
        ))}
      </ul>
      {errorKey ? <div className="dsn-batch-dialog__error" role="alert">{t(errorKey)}</div> : null}
      <div className="dsn-batch-dialog__foot">
        <button type="button" className="dsn-batch-dialog__button" onClick={onClose} disabled={busy}>{t("stream.batchDialogKeep")}</button>
        <button type="button" className="dsn-batch-dialog__button dsn-batch-dialog__button--danger" onClick={() => { void confirm(); }} disabled={busy || sessions.length === 0}>
          {busy ? <SpinnerIcon size={12} className="dsn-stream__spinner" aria-hidden="true" /> : null}
          {busy ? t("action.cancelling") : t("stream.batchDialogCancelCount", { count: sessions.length })}
        </button>
      </div>
      </dialog>
    </>
  );
}
