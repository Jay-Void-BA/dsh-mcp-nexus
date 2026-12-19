import { useEffect, useId, useState, type CSSProperties } from "react";
import {
  AwaitingApprovalIcon,
  ConnectionStatusIcon,
  FocusIcon,
  HistoryIcon,
  LiveIcon,
  LogoIcon,
  MinusIcon,
  PlusIcon,
  ReconnectIcon,
  SpinnerIcon,
  WarningIcon,
} from "./Icons";
import {
  clampConcurrency,
  type AppMode,
  type ConnectionInfo,
  type ConnectionPhase,
  type ConnectionStatus,
  type Density,
} from "./types";

export interface TopBarProps {
  mode: AppMode;
  onModeChange: (mode: AppMode) => void;
  pendingApprovalCount: number;
  onOpenApprovals: () => void;
  maxConcurrency: number;
  runningCount: number;
  onMaxConcurrencyChange: (value: number) => void | Promise<void>;
  density: Density;
  onDensityChange: (density: Density) => void;
  focusMode: boolean;
  onFocusModeChange: (focus: boolean) => void;
  connection: ConnectionStatus | ConnectionPhase;
  connectionInfo?: ConnectionInfo;
  onReconnect?: () => void;
  gatewayLabel?: string;
  className?: string;
}

const CONNECTION_META: Record<
  ConnectionPhase,
  { label: string; tone: string; fallback: string }
> = {
  connected: { label: "Connected", tone: "--signal-jade", fallback: "#34D399" },
  reconnecting: { label: "Reconnecting", tone: "--signal-amber", fallback: "#FBBF24" },
  catching_up: { label: "Catching up", tone: "--signal-cyan", fallback: "#38BDF8" },
  disconnected: { label: "Disconnected", tone: "--signal-red", fallback: "#F87171" },
};

function connectionPhaseOf(status: ConnectionStatus | ConnectionPhase): ConnectionPhase {
  if (status === "connected" || status === "reconnecting" || status === "catching_up" || status === "disconnected") {
    return status;
  }
  if (status === "resyncing" || status === "hydrating") return "catching_up";
  return "disconnected";
}

function formatSeq(value: number | undefined): string {
  return typeof value === "number" && Number.isFinite(value)
    ? `#${value.toLocaleString("en-US")}`
    : "#—";
}

function formatAge(ms: number | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
  if (ms < 1_000) return `${Math.round(ms)} ms ago`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)} s ago`;
  return `${Math.round(ms / 60_000)} min ago`;
}

export function TopBar({
  mode,
  onModeChange,
  pendingApprovalCount,
  onOpenApprovals,
  maxConcurrency,
  runningCount,
  onMaxConcurrencyChange,
  density,
  onDensityChange,
  focusMode,
  onFocusModeChange,
  connection,
  connectionInfo,
  onReconnect,
  gatewayLabel = "DSH MCP Nexus",
  className,
}: TopBarProps) {
  const concurrencyInputId = useId();
  const [draftConcurrency, setDraftConcurrency] = useState(String(maxConcurrency));
  const [savingConcurrency, setSavingConcurrency] = useState(false);

  useEffect(() => {
    setDraftConcurrency(String(maxConcurrency));
  }, [maxConcurrency]);

  const isDraining = maxConcurrency < runningCount;
  const connectionPhase = connectionPhaseOf(connection);
  const statusMeta = CONNECTION_META[connectionPhase];
  const info = connectionInfo ?? {};
  const approvalLabel = `${pendingApprovalCount} permission request${pendingApprovalCount === 1 ? "" : "s"} awaiting approval`;

  const applyConcurrency = async (nextValue: number) => {
    const next = clampConcurrency(nextValue);
    setDraftConcurrency(String(next));
    if (next === maxConcurrency) return;
    setSavingConcurrency(true);
    try {
      await onMaxConcurrencyChange(next);
    } catch {
      setDraftConcurrency(String(maxConcurrency));
    } finally {
      setSavingConcurrency(false);
    }
  };

  const commitDraft = () => {
    const parsed = Number(draftConcurrency);
    const next = clampConcurrency(parsed);
    setDraftConcurrency(String(next));
    if (next !== maxConcurrency) {
      void applyConcurrency(next);
    }
  };

  const catchUpPercent = (() => {
    const from = info.catch_up_from_seq;
    const to = info.catch_up_to_seq;
    const latest = info.latest_seq;
    if (typeof from !== "number" || typeof to !== "number" || to <= from) return undefined;
    const at = typeof latest === "number" ? latest : from;
    return Math.max(0, Math.min(100, Math.round(((at - from) / (to - from)) * 100)));
  })();

  const connectionDetail =
    connectionPhase === "catching_up"
      ? [
          catchUpPercent !== undefined ? `${catchUpPercent}% replayed` : "Replaying frames",
          formatSeq(info.latest_seq ?? info.last_event_id),
        ]
          .filter(Boolean)
          .join(" · ")
      : connectionPhase === "reconnecting"
        ? [
            typeof info.retry_in_ms === "number"
              ? `Retry in ${Math.max(0, Math.ceil(info.retry_in_ms / 1_000))}s`
              : "Reconnecting",
            formatSeq(info.last_event_id),
          ]
            .filter(Boolean)
            .join(" · ")
        : connectionPhase === "disconnected"
          ? info.gap_exceeded
            ? `Gap exceeded · snapshot required · ${formatSeq(info.last_event_id)}`
            : `Offline · ${formatSeq(info.last_event_id)}`
          : [formatSeq(info.latest_seq ?? info.last_event_id), formatAge(info.last_event_age_ms)]
              .filter(Boolean)
              .join(" · ");

  return (
    <header
      className={`dsn-topbar${className ? ` ${className}` : ""}`}
      aria-label="Global console controls"
      data-density={density}
    >
      <style>{`
        .dsn-topbar {
          display: flex;
          align-items: center;
          gap: var(--space-3, 12px);
          box-sizing: border-box;
          height: var(--header-height, 48px);
          min-height: var(--header-height, 48px);
          padding: 0 var(--space-3, 12px);
          background: var(--bg-surface, #111720);
          border-bottom: 1px solid var(--border-default, #2D3B4E);
          color: var(--text-primary, #E6EDF5);
          font-family: var(--font-sans, "IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans CJK SC", sans-serif);
          font-size: var(--text-sm, 0.8125rem);
          white-space: nowrap;
          overflow: hidden;
        }
        .dsn-topbar * { box-sizing: border-box; }
        .dsn-topbar button, .dsn-topbar input { font: inherit; }
        .dsn-topbar button {
          min-height: 28px;
          border: 1px solid transparent;
          border-radius: var(--radius-sm, 4px);
          background: transparent;
          color: var(--text-secondary, #9FB0C4);
          cursor: pointer;
          transition: background var(--dur-fast, 140ms) ease, color var(--dur-fast, 140ms) ease, border-color var(--dur-fast, 140ms) ease;
        }
        .dsn-topbar button:hover { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
        .dsn-topbar button:focus-visible, .dsn-topbar input:focus-visible {
          outline: var(--focus-ring-width, 2px) solid var(--focus-ring, #38BDF8);
          outline-offset: var(--focus-ring-offset, 2px);
        }
        .dsn-topbar__brand {
          display: inline-flex;
          align-items: center;
          gap: var(--space-2, 8px);
          flex: 0 0 auto;
          color: var(--signal-cyan, #38BDF8);
        }
        .dsn-topbar__brand-text {
          color: var(--text-primary, #E6EDF5);
          font-weight: 600;
          letter-spacing: 0.01em;
        }
        .dsn-topbar__group {
          display: inline-flex;
          align-items: center;
          gap: var(--space-1, 4px);
          padding: 2px;
          border: 1px solid var(--border-subtle, #1F2A37);
          border-radius: var(--radius-sm, 4px);
          background: var(--bg-surface-inset, #080C10);
          flex: 0 0 auto;
        }
        .dsn-topbar__mode-button {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          padding: 0 var(--space-2, 8px);
        }
        .dsn-topbar__mode-button[aria-pressed="true"] {
          background: var(--bg-surface-elevated, #17202C);
          color: var(--text-primary, #E6EDF5);
          border-color: var(--border-control, #5A718F);
          box-shadow: inset 0 -1px 0 var(--signal-cyan, #38BDF8);
        }
        .dsn-topbar__mode-button[aria-pressed="true"] svg { color: var(--signal-cyan, #38BDF8); }
        .dsn-topbar__spacer { flex: 1 1 auto; min-width: 8px; }
        .dsn-topbar__approval {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          padding: 0 var(--space-2, 8px) 0 6px;
          border: 1px solid var(--border-default, #2D3B4E) !important;
          color: var(--text-secondary, #9FB0C4);
          flex: 0 0 auto;
        }
        .dsn-topbar__approval.is-alert {
          border-color: var(--signal-amber, #FBBF24) !important;
          background: var(--signal-amber-tint, #33240B);
          color: var(--signal-amber, #FBBF24);
          animation: dsn-approval-pulse 2.4s ease-in-out infinite;
        }
        .dsn-topbar__approval-count {
          min-width: 20px;
          padding: 1px 5px;
          border-radius: var(--radius-xs, 2px);
          background: var(--signal-amber, #FBBF24);
          color: var(--text-inverse, #080C10);
          font-family: var(--font-mono, ui-monospace, monospace);
          font-size: var(--text-xs, 0.75rem);
          font-weight: 700;
          line-height: 1.3;
          text-align: center;
          font-variant-numeric: tabular-nums;
        }
        .dsn-topbar__approval.is-alert .dsn-topbar__approval-count { color: var(--text-inverse, #080C10); }
        .dsn-topbar__concurrency {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          flex: 0 0 auto;
        }
        .dsn-topbar__label {
          color: var(--text-muted, #8A9DB2);
          font-size: var(--text-xs, 0.75rem);
        }
        .dsn-topbar__stepper {
          display: inline-flex;
          align-items: center;
          border: 1px solid var(--border-control, #5A718F);
          border-radius: var(--radius-sm, 4px);
          background: var(--bg-surface-inset, #080C10);
          overflow: hidden;
        }
        .dsn-topbar__stepper button {
          width: 26px;
          min-height: 26px;
          border: 0;
          border-radius: 0;
          display: inline-flex;
          align-items: center;
          justify-content: center;
        }
        .dsn-topbar__stepper input {
          width: 34px;
          height: 26px;
          border: 0;
          border-left: 1px solid var(--border-subtle, #1F2A37);
          border-right: 1px solid var(--border-subtle, #1F2A37);
          background: transparent;
          color: var(--text-primary, #E6EDF5);
          text-align: center;
          font-family: var(--font-mono, ui-monospace, monospace);
          font-variant-numeric: tabular-nums;
          -moz-appearance: textfield;
          appearance: textfield;
        }
        .dsn-topbar__stepper input::-webkit-outer-spin-button,
        .dsn-topbar__stepper input::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
        .dsn-topbar__draining {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          padding: 2px 6px;
          border: 1px solid var(--signal-amber, #FBBF24);
          border-radius: var(--radius-xs, 2px);
          background: var(--signal-amber-tint, #33240B);
          color: var(--signal-amber, #FBBF24);
          font-size: var(--text-xs, 0.75rem);
          font-variant-numeric: tabular-nums;
        }
        .dsn-topbar__density { display: inline-flex; gap: 2px; flex: 0 0 auto; }
        .dsn-topbar__density button { padding: 0 7px; font-size: var(--text-xs, 0.75rem); }
        .dsn-topbar__density button[aria-pressed="true"] {
          background: var(--bg-surface-elevated, #17202C);
          border-color: var(--border-control, #5A718F);
          color: var(--text-primary, #E6EDF5);
        }
        .dsn-topbar__focus[aria-pressed="true"] {
          background: var(--signal-cyan-tint, #0C2538);
          border-color: var(--signal-cyan, #38BDF8);
          color: var(--signal-cyan-text, #7DD3FC);
        }
        .dsn-topbar__focus { display: inline-flex; align-items: center; gap: 5px; padding: 0 7px; flex: 0 0 auto; }
        .dsn-topbar__connection {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          min-width: 0;
          flex: 0 1 auto;
          padding-left: var(--space-2, 8px);
          border-left: 1px solid var(--border-subtle, #1F2A37);
          color: var(--text-secondary, #9FB0C4);
        }
        .dsn-topbar__connection-icon { color: var(--dsn-connection-color, #34D399); display: inline-flex; flex: 0 0 auto; }
        .dsn-topbar__connection-label { color: var(--dsn-connection-color, #34D399); font-weight: 600; }
        .dsn-topbar__connection-detail {
          color: var(--text-muted, #8A9DB2);
          font-family: var(--font-mono, ui-monospace, monospace);
          font-size: var(--text-xs, 0.75rem);
          overflow: hidden;
          text-overflow: ellipsis;
          max-width: 260px;
        }
        .dsn-topbar__reconnect { display: inline-flex; align-items: center; gap: 4px; padding: 0 6px; font-size: var(--text-xs, 0.75rem); }
        .dsn-kbd {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          min-width: 17px;
          height: 17px;
          padding: 0 3px;
          border: 1px solid var(--border-control, #5A718F);
          border-radius: var(--radius-xs, 2px);
          color: var(--text-muted, #8A9DB2);
          font-family: var(--font-mono, ui-monospace, monospace);
          font-size: 10px;
          line-height: 1;
          background: var(--bg-surface-inset, #080C10);
        }
        .dsn-sr-only {
          position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
          overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
        }
        .dsn-spin { animation: dsn-topbar-spin 0.9s linear infinite; }
        @keyframes dsn-topbar-spin { to { transform: rotate(360deg); } }
        @keyframes dsn-approval-pulse {
          0%, 100% { box-shadow: 0 0 0 0 rgba(251, 191, 36, 0); }
          50% { box-shadow: 0 0 0 3px rgba(251, 191, 36, 0.16); }
        }
        @media (max-width: 1279px) {
          .dsn-topbar__brand-text { display: none; }
          .dsn-topbar__label { display: none; }
          .dsn-topbar__connection-detail { max-width: 180px; }
        }
        @media (max-width: 1023px) {
          .dsn-topbar { gap: var(--space-2, 8px); }
          .dsn-topbar__mode-label, .dsn-topbar__density, .dsn-topbar__focus .dsn-kbd { display: none; }
          .dsn-topbar__connection-detail { max-width: 110px; }
        }
        @media (prefers-reduced-motion: reduce) {
          .dsn-topbar__approval.is-alert, .dsn-spin { animation: none !important; }
        }
      `}</style>

      <div className="dsn-topbar__brand">
        <LogoIcon size={20} aria-hidden="true" />
        <span className="dsn-topbar__brand-text">{gatewayLabel}</span>
      </div>

      <div className="dsn-topbar__group" role="group" aria-label="Primary view">
        <button
          type="button"
          className="dsn-topbar__mode-button"
          aria-pressed={mode === "live"}
          onClick={() => onModeChange("live")}
          title="Live Operations"
        >
          <LiveIcon size={14} aria-hidden="true" />
          <span>Live Operations</span>
        </button>
        <button
          type="button"
          className="dsn-topbar__mode-button"
          aria-pressed={mode === "history"}
          onClick={() => onModeChange("history")}
          title="History & Replay"
        >
          <HistoryIcon size={14} aria-hidden="true" />
          <span className="dsn-topbar__mode-label">History &amp; Replay</span>
        </button>
      </div>

      <button
        type="button"
        className={`dsn-topbar__approval${pendingApprovalCount > 0 ? " is-alert" : ""}`}
        onClick={onOpenApprovals}
        aria-label={`${approvalLabel}. Open approval queue. Shortcut A`}
      >
        <AwaitingApprovalIcon size={15} aria-hidden="true" />
        <span className="dsn-topbar__approval-count" aria-hidden="true">{pendingApprovalCount}</span>
        <span>Approvals</span>
        <kbd className="dsn-kbd" aria-hidden="true">A</kbd>
        <span className="dsn-sr-only" role="status" aria-atomic="true">
          {approvalLabel}
        </span>
      </button>

      <div className="dsn-topbar__concurrency">
        <label className="dsn-topbar__label" htmlFor={concurrencyInputId}>Max concurrency</label>
        <div className="dsn-topbar__stepper">
          <button
            type="button"
            aria-label="Decrease max concurrency"
            onClick={() => { void applyConcurrency(maxConcurrency - 1); }}
            disabled={maxConcurrency <= 1 || savingConcurrency}
          >
            <MinusIcon size={12} aria-hidden="true" />
          </button>
          <input
            id={concurrencyInputId}
            type="number"
            min={1}
            max={32}
            step={1}
            inputMode="numeric"
            aria-label="Max concurrency, 1 to 32"
            value={draftConcurrency}
            onChange={(event) => setDraftConcurrency(event.target.value)}
            onBlur={commitDraft}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                commitDraft();
                event.currentTarget.blur();
              } else if (event.key === "Escape") {
                setDraftConcurrency(String(maxConcurrency));
                event.currentTarget.blur();
              }
            }}
            disabled={savingConcurrency}
          />
          <button
            type="button"
            aria-label="Increase max concurrency"
            onClick={() => { void applyConcurrency(maxConcurrency + 1); }}
            disabled={maxConcurrency >= 32 || savingConcurrency}
          >
            <PlusIcon size={12} aria-hidden="true" />
          </button>
        </div>
        {savingConcurrency ? <SpinnerIcon size={13} className="dsn-spin" aria-label="Saving concurrency" /> : null}
        {isDraining ? (
          <span
            className="dsn-topbar__draining"
            role="status"
            aria-atomic="true"
            title={`Target max ${maxConcurrency}; ${runningCount} workers are draining naturally`}
          >
            <WarningIcon size={12} aria-hidden="true" />
            Draining · {runningCount} running / {maxConcurrency} target
          </span>
        ) : null}
      </div>

      <div className="dsn-topbar__density" role="group" aria-label="Information density">
        <button
          type="button"
          aria-pressed={density === "compact"}
          onClick={() => onDensityChange("compact")}
          title="Compact density"
        >
          Compact
        </button>
        <button
          type="button"
          aria-pressed={density === "comfortable"}
          onClick={() => onDensityChange("comfortable")}
          title="Comfortable density"
        >
          Comfortable
        </button>
      </div>

      <button
        type="button"
        className="dsn-topbar__focus"
        aria-pressed={focusMode}
        onClick={() => onFocusModeChange(!focusMode)}
        title="Focus mode: hide health strip and topology bar (F)"
      >
        <FocusIcon size={14} aria-hidden="true" />
        <span>Focus</span>
        <kbd className="dsn-kbd" aria-hidden="true">F</kbd>
      </button>

      <div className="dsn-topbar__spacer" aria-hidden="true" />

      <div
        className="dsn-topbar__connection"
        style={{ "--dsn-connection-color": `var(${statusMeta.tone}, ${statusMeta.fallback})` } as CSSProperties}
        role="status"
        aria-live="polite"
        aria-atomic="true"
      >
        <span className="dsn-topbar__connection-icon" aria-hidden="true">
          <ConnectionStatusIcon status={connectionPhase} size={15} />
        </span>
        <span className="dsn-topbar__connection-label">{statusMeta.label}</span>
        <span className="dsn-topbar__connection-detail" title={connectionDetail}>
          {connectionDetail}
        </span>
        {connectionPhase === "disconnected" && onReconnect ? (
          <button type="button" className="dsn-topbar__reconnect" onClick={onReconnect}>
            <ReconnectIcon size={12} aria-hidden="true" />
            Reconnect
          </button>
        ) : null}
      </div>
    </header>
  );
}
