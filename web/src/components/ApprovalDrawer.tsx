import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  ApproveIcon,
  AwaitingApprovalIcon,
  BatchIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ClockIcon,
  CloseIcon,
  EyeIcon,
  InfoIcon,
  LockIcon,
  ReadOnlyLockIcon,
  RejectIcon,
  ShieldIcon,
  SpinnerIcon,
  WarningIcon,
  WriteConflictShieldIcon,
} from "./Icons";
import { TOKENS, type ApprovalRequest } from "./types";

export interface ApprovalDrawerProps {
  open: boolean;
  approvals: readonly ApprovalRequest[];
  onClose: () => void;
  onResolve: (requestId: string, decision: "allow_once" | "reject_once") => void | Promise<void>;
  onDismiss: (requestId: string) => void;
  onInspect?: (requestId: string) => void;
  onRejectAll?: () => void | Promise<void>;
  /** Session ids whose cancel request is in flight; their approvals stay locked. */
  cancellingSessionIds?: readonly string[];
  className?: string;
}

function formatWait(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0s";
  if (ms < 60_000) return `${Math.floor(ms / 1_000)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1_000);
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

function stringifyArgs(args: unknown): string {
  if (args === undefined || args === null) return "";
  if (typeof args === "string") return args;
  try {
    return JSON.stringify(args, null, 2) ?? String(args);
  } catch {
    return String(args);
  }
}

function isExpired(request: ApprovalRequest): boolean {
  return request.status === "expired_cancelled" || request.decision === "expired_cancelled";
}

function requestTone(request: ApprovalRequest): string {
  if (isExpired(request)) return TOKENS.textMuted;
  if (request.workspace_conflict) return TOKENS.signalOrange;
  if (request.is_read_only || request.tool_risk === "read_only" || !request.is_mutating) return TOKENS.signalJade;
  if (request.tool_risk === "shell" || request.is_mutating) return TOKENS.signalAmber;
  return TOKENS.textSecondary;
}

function policyHint(request: ApprovalRequest): string {
  if (request.policy_hint) return request.policy_hint;
  if (request.is_read_only || request.tool_risk === "read_only" || !request.is_mutating) {
    return "Read-only policy hint · this tool cannot mutate the workspace, but this approval still covers one request only.";
  }
  if (request.tool_risk === "shell") {
    return "Shell request · review the exact command and cwd. Allow once grants one execution only.";
  }
  if (request.is_mutating || request.tool_risk === "mutating") {
    return "Mutating request · writes to the workspace. Review the cwd and parameters before allowing once.";
  }
  return "Ask policy · this request requires an explicit single-use decision.";
}

function decisionLabel(request: ApprovalRequest): string {
  if (isExpired(request)) return "Expired";
  if (request.status === "resolved" && request.decision) {
    if (request.decision === "allow_once") return "Allowed once";
    if (request.decision === "reject_once") return "Rejected once";
    if (request.decision === "policy_allow") return "Allowed by policy";
  }
  return "Pending";
}

export function ApprovalDrawer({
  open,
  approvals,
  onClose,
  onResolve,
  onDismiss,
  onInspect,
  onRejectAll,
  cancellingSessionIds = [],
  className,
}: ApprovalDrawerProps) {
  const drawerRef = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const rejectDialogRef = useRef<HTMLDialogElement | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busyAction, setBusyAction] = useState<{ requestId: string; decision: "allow_once" | "reject_once" } | null>(null);
  const [resolveError, setResolveError] = useState<{ requestId: string; message: string } | null>(null);
  const [expandedArgs, setExpandedArgs] = useState<ReadonlySet<string>>(() => new Set());
  const [rejectAllOpen, setRejectAllOpen] = useState(false);
  const [rejectAllBusy, setRejectAllBusy] = useState(false);
  const [rejectAllError, setRejectAllError] = useState<string | null>(null);

  const sorted = useMemo(() => {
    return [...approvals].sort((left, right) => {
      const leftExpired = isExpired(left);
      const rightExpired = isExpired(right);
      if (leftExpired !== rightExpired) return leftExpired ? 1 : -1;
      return left.created_at_ms - right.created_at_ms;
    });
  }, [approvals]);

  const cancellingIds = useMemo(() => new Set(cancellingSessionIds), [cancellingSessionIds]);
  const lockLabel = "Session is cancelling; approvals are locked";

  const pending = sorted.filter((request) => !isExpired(request) && request.status !== "resolved");
  const expired = sorted.filter((request) => isExpired(request));
  const pendingCount = pending.length;

  useEffect(() => {
    if (!open) return;
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const focusTimer = window.requestAnimationFrame(() => closeButtonRef.current?.focus());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        if (rejectAllOpen) return;
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== "Tab") return;
      const drawer = drawerRef.current;
      if (!drawer) return;
      const focusable = Array.from(
        drawer.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => element.offsetParent !== null);
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.cancelAnimationFrame(focusTimer);
      window.clearInterval(timer);
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      previousFocusRef.current?.focus();
    };
  }, [open, onClose, rejectAllOpen]);

  useEffect(() => {
    if (!open) {
      setBusyAction(null);
      setResolveError(null);
      setExpandedArgs(new Set());
      setRejectAllOpen(false);
      setRejectAllError(null);
    }
  }, [open]);

  useEffect(() => {
    const dialog = rejectDialogRef.current;
    if (!dialog) return;
    if (rejectAllOpen) {
      if (!dialog.open) dialog.showModal();
      setRejectAllError(null);
    } else if (dialog.open) {
      dialog.close();
    }
  }, [rejectAllOpen]);

  if (!open) return null;

  const handleResolve = async (request: ApprovalRequest, decision: "allow_once" | "reject_once") => {
    if (busyAction) return;
    if (cancellingIds.has(request.session_id)) return;
    setBusyAction({ requestId: request.request_id, decision });
    setResolveError(null);
    try {
      await onResolve(request.request_id, decision);
    } catch {
      setResolveError({
        requestId: request.request_id,
        message: "Could not resolve this approval. The queue was not changed; retry once.",
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleRejectAll = async () => {
    if (!onRejectAll || rejectAllBusy) return;
    setRejectAllBusy(true);
    setRejectAllError(null);
    try {
      await onRejectAll();
      setRejectAllOpen(false);
    } catch {
      setRejectAllError("Could not reject all pending approvals. Retry after checking the gateway connection.");
    } finally {
      setRejectAllBusy(false);
    }
  };

  const toggleArgs = (requestId: string) => {
    setExpandedArgs((current) => {
      const next = new Set(current);
      if (next.has(requestId)) next.delete(requestId);
      else next.add(requestId);
      return next;
    });
  };

  return (
    <div className={`dsn-approval-layer${className ? ` ${className}` : ""}`} onClick={onClose}>
      <style>{`
        .dsn-approval-layer {
          position: fixed; inset: 0; z-index: var(--z-drawer, 100);
          display: flex; justify-content: flex-end;
          background: var(--bg-backdrop, rgba(8, 12, 16, 0.72));
          font-family: var(--font-sans, "IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans CJK SC", sans-serif);
        }
        .dsn-approval-layer * { box-sizing: border-box; }
        .dsn-approval-drawer {
          width: min(420px, 100vw);
          height: 100%;
          display: flex; flex-direction: column;
          background: var(--bg-surface-elevated, #17202C);
          border-left: 1px solid var(--border-control, #5A718F);
          box-shadow: var(--shadow-drawer, -8px 0 32px rgba(0, 0, 0, 0.56));
          color: var(--text-primary, #E6EDF5);
          animation: dsn-approval-slide var(--dur-base, 220ms) var(--ease-out, cubic-bezier(0.16, 1, 0.3, 1));
        }
        .dsn-approval-drawer button, .dsn-approval-drawer input { font: inherit; }
        .dsn-approval-drawer button:focus-visible, .dsn-approval-drawer input:focus-visible {
          outline: var(--focus-ring-width, 2px) solid var(--focus-ring, #38BDF8);
          outline-offset: var(--focus-ring-offset, 2px);
        }
        .dsn-approval-head { flex: 0 0 auto; padding: 12px 14px 10px; border-bottom: 1px solid var(--border-default, #2D3B4E); }
        .dsn-approval-head-row { display: flex; align-items: flex-start; gap: 8px; }
        .dsn-approval-title-wrap { flex: 1 1 auto; min-width: 0; }
        .dsn-approval-title { display: flex; align-items: center; gap: 7px; margin: 0; font-size: var(--text-md, 1rem); font-weight: 600; }
        .dsn-approval-title-icon { color: var(--signal-amber, #FBBF24); display: inline-flex; }
        .dsn-approval-count { display: inline-flex; align-items: center; justify-content: center; min-width: 24px; height: 20px; padding: 0 6px; border-radius: var(--radius-xs, 2px); background: var(--signal-amber, #FBBF24); color: var(--text-inverse, #080C10); font-family: var(--font-mono, ui-monospace, monospace); font-size: 11px; font-weight: 700; font-variant-numeric: tabular-nums; }
        .dsn-approval-subtitle { margin: 4px 0 0; color: var(--text-muted, #8A9DB2); font-size: var(--text-xs, 0.75rem); line-height: 1.45; }
        .dsn-approval-close { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; padding: 0; border: 1px solid transparent; border-radius: var(--radius-sm, 4px); background: transparent; color: var(--text-muted, #8A9DB2); cursor: pointer; flex: 0 0 auto; }
        .dsn-approval-close:hover { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
        .dsn-approval-policy { display: flex; align-items: flex-start; gap: 6px; margin-top: 9px; padding: 6px 8px; border: 1px solid var(--border-subtle, #1F2A37); border-radius: var(--radius-sm, 4px); background: var(--bg-surface-inset, #080C10); color: var(--text-secondary, #9FB0C4); font-size: 10px; line-height: 1.45; }
        .dsn-approval-policy svg { flex: 0 0 auto; margin-top: 1px; color: var(--signal-jade, #34D399); }
        .dsn-approval-head-actions { display: flex; align-items: center; gap: 6px; margin-top: 8px; justify-content: flex-end; }
        .dsn-approval-reject-all { display: inline-flex; align-items: center; gap: 4px; min-height: 24px; padding: 0 7px; border: 1px solid var(--signal-red, #F87171); border-radius: var(--radius-sm, 4px); background: transparent; color: var(--signal-red-text, #FCA5A5); font-size: var(--text-xs, 0.75rem); cursor: pointer; }
        .dsn-approval-reject-all:hover { background: var(--signal-red-tint, #3B1219); }
        .dsn-approval-reject-all:disabled { opacity: 0.55; cursor: not-allowed; }
        .dsn-approval-list { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 10px 12px 16px; scrollbar-color: var(--border-control, #5A718F) transparent; scrollbar-width: thin; }
        .dsn-approval-section-title { display: flex; align-items: center; gap: 6px; margin: 2px 0 7px; color: var(--text-muted, #8A9DB2); font-size: 10px; text-transform: none; letter-spacing: 0.02em; }
        .dsn-approval-section-title::after { content: ""; height: 1px; flex: 1 1 auto; background: var(--border-subtle, #1F2A37); }
        .dsn-approval-card { margin-bottom: 9px; border: 1px solid var(--border-default, #2D3B4E); border-radius: var(--radius-md, 6px); background: var(--bg-surface, #111720); overflow: hidden; }
        .dsn-approval-card.is-expired { border-color: var(--border-subtle, #1F2A37); opacity: 0.82; background: var(--bg-surface-inset, #080C10); }
        .dsn-approval-card__head { display: flex; align-items: flex-start; gap: 7px; padding: 8px 9px 6px; border-bottom: 1px solid var(--border-subtle, #1F2A37); }
        .dsn-approval-card__icon { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; border: 1px solid var(--border-subtle, #1F2A37); border-radius: var(--radius-xs, 2px); background: var(--bg-surface-inset, #080C10); color: var(--dsn-request-tone, #FBBF24); flex: 0 0 auto; }
        .dsn-approval-card__main { min-width: 0; flex: 1 1 auto; }
        .dsn-approval-card__idline { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
        .dsn-approval-card__worker { color: var(--text-primary, #E6EDF5); font-family: var(--font-mono, ui-monospace, monospace); font-size: 11px; font-weight: 700; }
        .dsn-approval-card__tag { display: inline-flex; align-items: center; gap: 3px; padding: 0 4px; border: 1px solid var(--border-subtle, #1F2A37); border-radius: var(--radius-xs, 2px); color: var(--text-muted, #8A9DB2); font-size: 9px; line-height: 15px; }
        .dsn-approval-card__tool { margin-top: 2px; color: var(--signal-amber, #FBBF24); font-family: var(--font-mono, ui-monospace, monospace); font-size: var(--text-xs, 0.75rem); font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .dsn-approval-card__wait { display: inline-flex; align-items: center; gap: 3px; color: var(--text-muted, #8A9DB2); font-family: var(--font-mono, ui-monospace, monospace); font-size: 9px; white-space: nowrap; flex: 0 0 auto; }
        .dsn-approval-card__body { padding: 7px 9px 8px; display: flex; flex-direction: column; gap: 6px; }
        .dsn-approval-card__args { margin: 0; padding: 5px 6px; border: 1px solid var(--border-subtle, #1F2A37); border-radius: var(--radius-sm, 4px); background: var(--bg-surface-inset, #080C10); color: var(--text-secondary, #9FB0C4); font-family: var(--font-mono, ui-monospace, monospace); font-size: 10px; line-height: 1.45; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 62px; overflow: hidden; }
        .dsn-approval-card__args.is-expanded { max-height: 240px; overflow: auto; }
        .dsn-approval-card__args-empty { color: var(--text-muted, #8A9DB2); font-size: 10px; font-style: normal; }
        .dsn-approval-card__meta { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; color: var(--text-muted, #8A9DB2); font-family: var(--font-mono, ui-monospace, monospace); font-size: 9px; }
        .dsn-approval-card__cwd { color: var(--text-secondary, #9FB0C4); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
        .dsn-approval-card__conflict { display: inline-flex; align-items: center; gap: 3px; padding: 0 4px; border: 1px solid var(--signal-orange, #FB923C); border-radius: var(--radius-xs, 2px); color: var(--signal-orange, #FB923C); background: var(--signal-orange-tint, #361E0D); font-family: var(--font-sans, "IBM Plex Sans", sans-serif); font-size: 9px; }
        .dsn-approval-card__policy { display: flex; align-items: flex-start; gap: 4px; color: var(--text-muted, #8A9DB2); font-size: 9px; line-height: 1.4; }
        .dsn-approval-card__policy svg { flex: 0 0 auto; margin-top: 1px; color: var(--dsn-request-tone, #FBBF24); }
        .dsn-approval-card__actions { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; padding: 7px 9px; border-top: 1px solid var(--border-subtle, #1F2A37); background: var(--bg-surface, #111720); }
        .dsn-approval-button { display: inline-flex; align-items: center; justify-content: center; gap: 4px; min-height: 27px; padding: 0 8px; border: 1px solid var(--border-control, #5A718F); border-radius: var(--radius-sm, 4px); background: transparent; color: var(--text-secondary, #9FB0C4); font-size: var(--text-xs, 0.75rem); cursor: pointer; transition: background var(--dur-fast, 140ms) ease, border-color var(--dur-fast, 140ms) ease, color var(--dur-fast, 140ms) ease; }
        .dsn-approval-button:hover:not(:disabled) { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
        .dsn-approval-button--allow { background: var(--action-approve-bg, #047857); border-color: var(--action-approve-bg, #047857); color: var(--text-primary, #FFFFFF); }
        .dsn-approval-button--allow:hover:not(:disabled) { background: var(--action-approve-hover, #059669); }
        .dsn-approval-button--reject { border-color: var(--signal-red, #F87171); color: var(--signal-red-text, #FCA5A5); }
        .dsn-approval-button--reject:hover:not(:disabled) { background: var(--signal-red-tint, #3B1219); }
        .dsn-approval-button--ghost { border-color: transparent; color: var(--text-muted, #8A9DB2); }
        .dsn-approval-button--ghost:hover:not(:disabled) { border-color: var(--border-subtle, #1F2A37); }
        .dsn-approval-button:disabled { opacity: 0.46; cursor: not-allowed; }
        .dsn-approval-button--remove { margin-left: auto; color: var(--text-secondary, #9FB0C4); }
        .dsn-approval-card__expired-note { display: flex; align-items: flex-start; gap: 5px; color: var(--text-muted, #8A9DB2); font-size: 10px; line-height: 1.45; }
        .dsn-approval-card__error { margin: 0 9px 7px; color: var(--signal-red-text, #FCA5A5); font-size: 10px; line-height: 1.4; }
        .dsn-approval-card__locked { display: flex; align-items: center; gap: 4px; padding: 6px 9px 0; color: var(--signal-amber, #FBBF24); font-size: 10px; line-height: 1.4; }
        .dsn-approval-empty { padding: 34px 16px; text-align: center; color: var(--text-muted, #8A9DB2); font-size: var(--text-sm, 0.8125rem); }
        .dsn-approval-empty-icon { display: flex; justify-content: center; margin-bottom: 8px; color: var(--signal-jade, #34D399); }
        .dsn-approval-spin { animation: dsn-approval-spin 0.9s linear infinite; }
        .dsn-approval-footer { flex: 0 0 auto; padding: 8px 14px; border-top: 1px solid var(--border-default, #2D3B4E); color: var(--text-muted, #8A9DB2); font-size: 9px; line-height: 1.4; }
        .dsn-approval-reject-dialog { width: min(420px, calc(100vw - 32px)); padding: 0; border: 1px solid var(--border-control, #5A718F); border-radius: var(--radius-md, 6px); background: var(--bg-surface-elevated, #17202C); color: var(--text-primary, #E6EDF5); }
        .dsn-approval-reject-dialog::backdrop { background: var(--bg-backdrop, rgba(8, 12, 16, 0.72)); }
        .dsn-approval-reject-dialog__body { padding: 14px; }
        .dsn-approval-reject-dialog__title { margin: 0 0 6px; font-size: var(--text-md, 1rem); }
        .dsn-approval-reject-dialog__text { margin: 0; color: var(--text-secondary, #9FB0C4); font-size: var(--text-xs, 0.75rem); line-height: 1.5; }
        .dsn-approval-reject-dialog__actions { display: flex; justify-content: flex-end; gap: 7px; padding: 0 14px 14px; }
        @keyframes dsn-approval-slide { from { transform: translateX(24px); opacity: 0; } to { transform: translateX(0); opacity: 1; } }
        @keyframes dsn-approval-spin { to { transform: rotate(360deg); } }
        @media (max-width: 520px) { .dsn-approval-drawer { width: 100vw; } }
        @media (prefers-reduced-motion: reduce) {
          .dsn-approval-drawer { animation: none !important; }
          .dsn-approval-spin { animation: none !important; }
        }
      `}</style>

      <aside
        className="dsn-approval-drawer"
        ref={drawerRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="dsn-approval-head">
          <div className="dsn-approval-head-row">
            <div className="dsn-approval-title-wrap">
              <h2 className="dsn-approval-title" id={titleId}>
                <span className="dsn-approval-title-icon"><AwaitingApprovalIcon size={18} aria-hidden="true" /></span>
                Approval queue
                <span className="dsn-approval-count" aria-hidden="true">{pendingCount}</span>
              </h2>
              <p className="dsn-approval-subtitle">
                {pendingCount === 0 ? "No permission requests waiting." : `${pendingCount} request${pendingCount === 1 ? "" : "s"} awaiting a single-use decision.`}
              </p>
            </div>
            <button ref={closeButtonRef} type="button" className="dsn-approval-close" onClick={onClose} aria-label="Close approval queue">
              <CloseIcon size={16} aria-hidden="true" />
            </button>
          </div>
          <div className="dsn-approval-policy">
            <LockIcon size={12} aria-hidden="true" />
            <span>Least privilege · each decision applies to one request in one session. Bulk allow is intentionally unavailable.</span>
          </div>
          {onRejectAll ? (
            <div className="dsn-approval-head-actions">
              <button
                type="button"
                className="dsn-approval-reject-all"
                onClick={() => setRejectAllOpen(true)}
                disabled={pendingCount === 0 || rejectAllBusy}
              >
                <RejectIcon size={11} aria-hidden="true" />
                Reject all pending
              </button>
            </div>
          ) : null}
        </header>

        <div className="dsn-approval-list">
          {pendingCount === 0 && expired.length === 0 ? (
            <div className="dsn-approval-empty">
              <span className="dsn-approval-empty-icon"><ShieldIcon size={26} aria-hidden="true" /></span>
              Nothing needs review. Pending permission requests arrive here without interrupting the current view.
            </div>
          ) : null}

          {pending.length > 0 ? (
            <>
              <div className="dsn-approval-section-title">Pending queue · {pending.length}</div>
              {pending.map((request) => {
                const waitMs = Math.max(0, nowMs - request.created_at_ms);
                const argsText = request.args_summary ?? stringifyArgs(request.args);
                const isLong = argsText.length > 180 || argsText.split("\n").length > 4;
                const argsExpanded = expandedArgs.has(request.request_id);
                const readOnly = Boolean(request.is_read_only || request.tool_risk === "read_only" || !request.is_mutating);
                const isBusy = busyAction?.requestId === request.request_id;
                const busyDecision = isBusy ? busyAction?.decision : null;
                const approvalLocked = cancellingIds.has(request.session_id);
                return (
                  <article
                    key={request.request_id}
                    className="dsn-approval-card"
                    style={{ "--dsn-request-tone": requestTone(request) } as CSSProperties}
                    aria-label={`Approval request from ${request.worker_id ?? request.session_id} for ${request.tool_name}`}
                  >
                    <div className="dsn-approval-card__head">
                      <span className="dsn-approval-card__icon" aria-hidden="true">
                        {readOnly ? <ReadOnlyLockIcon size={14} /> : <AwaitingApprovalIcon size={14} />}
                      </span>
                      <div className="dsn-approval-card__main">
                        <div className="dsn-approval-card__idline">
                          <span className="dsn-approval-card__worker">{request.worker_id ?? request.session_id}</span>
                          {request.batch_id ? (
                            <span className="dsn-approval-card__tag"><BatchIcon size={9} aria-hidden="true" />{request.batch_id}</span>
                          ) : (
                            <span className="dsn-approval-card__tag">Sync</span>
                          )}
                        </div>
                        <div className="dsn-approval-card__tool">{request.tool_name}</div>
                      </div>
                      <span className="dsn-approval-card__wait" title="Waiting time">
                        <ClockIcon size={10} aria-hidden="true" />
                        {formatWait(waitMs)}
                      </span>
                    </div>
                    <div className="dsn-approval-card__body">
                      {argsText ? (
                        <>
                          <pre className={`dsn-approval-card__args${argsExpanded ? " is-expanded" : ""}`} aria-label="Tool arguments summary">{argsText}</pre>
                          {isLong ? (
                            <button type="button" className="dsn-approval-button dsn-approval-button--ghost" onClick={() => toggleArgs(request.request_id)} aria-expanded={argsExpanded}>
                              {argsExpanded ? <ChevronUpIcon size={10} aria-hidden="true" /> : <ChevronDownIcon size={10} aria-hidden="true" />}
                              {argsExpanded ? "Collapse arguments" : "Show full arguments"}
                            </button>
                          ) : null}
                        </>
                      ) : (
                        <span className="dsn-approval-card__args-empty">No parameter preview provided.</span>
                      )}
                      <div className="dsn-approval-card__meta">
                        <span className="dsn-approval-card__cwd" title={request.cwd}>cwd: {request.cwd}</span>
                        {request.workspace_conflict ? (
                          <span className="dsn-approval-card__conflict">
                            <WriteConflictShieldIcon size={10} aria-hidden="true" />
                            Write conflict
                          </span>
                        ) : null}
                      </div>
                      <div className="dsn-approval-card__policy">
                        {readOnly ? <ReadOnlyLockIcon size={11} aria-hidden="true" /> : request.workspace_conflict ? <WriteConflictShieldIcon size={11} aria-hidden="true" /> : <WarningIcon size={11} aria-hidden="true" />}
                        <span>{policyHint(request)}</span>
                      </div>
                    </div>
                    {resolveError?.requestId === request.request_id ? (
                      <div className="dsn-approval-card__error" role="alert">{resolveError.message}</div>
                    ) : null}
                    {approvalLocked ? (
                      <div className="dsn-approval-card__locked" role="note">
                        <LockIcon size={10} aria-hidden="true" />
                        <span>{lockLabel}</span>
                      </div>
                    ) : null}
                    <div className="dsn-approval-card__actions">
                      <button
                        type="button"
                        className="dsn-approval-button dsn-approval-button--allow"
                        onClick={() => { void handleResolve(request, "allow_once"); }}
                        disabled={busyAction !== null || approvalLocked}
                        aria-label={approvalLocked ? `${lockLabel} (allow once disabled)` : `Allow once for ${request.worker_id ?? request.session_id}`}
                      >
                        {busyDecision === "allow_once" ? <SpinnerIcon size={11} className="dsn-approval-spin" aria-hidden="true" /> : <ApproveIcon size={11} aria-hidden="true" />}
                        {busyDecision === "allow_once" ? "Allowing..." : "Allow once"}
                      </button>
                      <button
                        type="button"
                        className="dsn-approval-button dsn-approval-button--reject"
                        onClick={() => { void handleResolve(request, "reject_once"); }}
                        disabled={busyAction !== null || approvalLocked}
                        aria-label={approvalLocked ? `${lockLabel} (reject once disabled)` : `Reject once for ${request.worker_id ?? request.session_id}`}
                      >
                        {busyDecision === "reject_once" ? <SpinnerIcon size={11} className="dsn-approval-spin" aria-hidden="true" /> : <RejectIcon size={11} aria-hidden="true" />}
                        {busyDecision === "reject_once" ? "Rejecting..." : "Reject once"}
                      </button>
                      {onInspect ? (
                        <button type="button" className="dsn-approval-button dsn-approval-button--ghost" onClick={() => onInspect(request.request_id)}>
                          <EyeIcon size={11} aria-hidden="true" />
                          Inspect
                        </button>
                      ) : null}
                    </div>
                  </article>
                );
              })}
            </>
          ) : null}

          {expired.length > 0 ? (
            <>
              <div className="dsn-approval-section-title">Closed · {expired.length}</div>
              {expired.map((request) => (
                <article key={request.request_id} className="dsn-approval-card is-expired" aria-label="Expired approval request">
                  <div className="dsn-approval-card__head">
                    <span className="dsn-approval-card__icon" aria-hidden="true"><InfoIcon size={14} /></span>
                    <div className="dsn-approval-card__main">
                      <div className="dsn-approval-card__idline">
                        <span className="dsn-approval-card__worker">{request.worker_id ?? request.session_id}</span>
                        <span className="dsn-approval-card__tag">{decisionLabel(request)}</span>
                      </div>
                      <div className="dsn-approval-card__tool" style={{ color: TOKENS.textMuted }}>{request.tool_name}</div>
                    </div>
                  </div>
                  <div className="dsn-approval-card__body">
                    <div className="dsn-approval-card__expired-note">
                      <InfoIcon size={11} aria-hidden="true" />
                      <span>{request.close_reason ?? "Approval closed because the session was cancelled or the request timed out. No decision was sent."}</span>
                    </div>
                    <div className="dsn-approval-card__meta">
                      <span className="dsn-approval-card__cwd" title={request.cwd}>cwd: {request.cwd}</span>
                    </div>
                  </div>
                  <div className="dsn-approval-card__actions">
                    <button type="button" className="dsn-approval-button dsn-approval-button--allow" disabled aria-label="Allow once unavailable for expired request">Allow once</button>
                    <button type="button" className="dsn-approval-button dsn-approval-button--reject" disabled aria-label="Reject once unavailable for expired request">Reject once</button>
                    <button type="button" className="dsn-approval-button dsn-approval-button--remove" onClick={() => onDismiss(request.request_id)}>
                      <CloseIcon size={11} aria-hidden="true" />
                      Remove
                    </button>
                  </div>
                </article>
              ))}
            </>
          ) : null}
        </div>

        <footer className="dsn-approval-footer">
          Single-request approvals only. Cancel has priority: a cancelled session automatically expires its pending approvals without an error.
        </footer>
      </aside>

      <dialog
        ref={rejectDialogRef}
        className="dsn-approval-reject-dialog"
        aria-labelledby="dsn-reject-all-title"
        onCancel={(event) => {
          event.preventDefault();
          if (!rejectAllBusy) setRejectAllOpen(false);
        }}
        onClick={(event) => {
          event.stopPropagation();
          if (event.target === event.currentTarget && !rejectAllBusy) setRejectAllOpen(false);
        }}
      >
        <div className="dsn-approval-reject-dialog__body">
          <h2 className="dsn-approval-reject-dialog__title" id="dsn-reject-all-title">Reject all pending approvals?</h2>
          <p className="dsn-approval-reject-dialog__text">
            This sends reject-once for all {pendingCount} pending requests across every worker. It does not change the approval policy or allow any tool.
          </p>
          {rejectAllError ? <p className="dsn-approval-card__error" role="alert">{rejectAllError}</p> : null}
        </div>
        <div className="dsn-approval-reject-dialog__actions">
          <button type="button" className="dsn-approval-button" onClick={() => setRejectAllOpen(false)} disabled={rejectAllBusy}>Keep pending</button>
          <button type="button" className="dsn-approval-button dsn-approval-button--reject" onClick={() => { void handleRejectAll(); }} disabled={rejectAllBusy}>
            {rejectAllBusy ? <SpinnerIcon size={11} className="dsn-approval-spin" aria-hidden="true" /> : <RejectIcon size={11} aria-hidden="true" />}
            {rejectAllBusy ? "Rejecting..." : "Reject all pending"}
          </button>
        </div>
      </dialog>
    </div>
  );
}
