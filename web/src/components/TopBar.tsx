import { memo, useCallback, useEffect, useId, useState, type CSSProperties } from "react";
import {
  AwaitingApprovalIcon,
  CloseIcon,
  ConnectionStatusIcon,
  FocusIcon,
  HistoryIcon,
  LiveIcon,
  LockIcon,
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
  type AuthState,
  type ConnectionInfo,
  type ConnectionPhase,
  type ConnectionStatus,
  type Density,
} from "./types";
import {
  formatNumber,
  formatRelativeTime,
  useI18n,
  type TranslationKey,
} from "../i18n";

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
  /** Frozen P0-7 auth contract: unauthorized + sessionStorage token presence. */
  auth?: AuthState;
  /** Opens the TokenAuthModal (also used when a token is already stored). */
  onOpenTokenAuth?: () => void;
  /** Clears the sessionStorage token without opening the modal. */
  onClearToken?: () => void;
  className?: string;
}

const CONNECTION_META: Record<
  ConnectionPhase,
  { key: TranslationKey; tone: string; fallback: string }
> = {
  connected: {
    key: "conn.connected",
    tone: "--signal-jade",
    fallback: "#34D399",
  },
  reconnecting: {
    key: "conn.reconnecting",
    tone: "--signal-amber",
    fallback: "#FBBF24",
  },
  catching_up: {
    key: "conn.catchingUp",
    tone: "--signal-cyan",
    fallback: "#38BDF8",
  },
  disconnected: {
    key: "conn.disconnected",
    tone: "--signal-red",
    fallback: "#F87171",
  },
};

function connectionPhaseOf(status: ConnectionStatus | ConnectionPhase): ConnectionPhase {
  if (status === "connected" || status === "reconnecting" || status === "catching_up" || status === "disconnected") {
    return status;
  }
  if (status === "resyncing" || status === "hydrating") return "catching_up";
  return "disconnected";
}

function formatSeq(value: number | undefined, locale: "en" | "zh-CN"): string {
  return typeof value === "number" && Number.isFinite(value)
    ? `#${formatNumber(value, locale)}`
    : "#—";
}

function TopBarComponent({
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
  gatewayLabel,
  auth,
  onOpenTokenAuth,
  onClearToken,
  className,
}: TopBarProps) {
  const { t, locale, setLocale } = useI18n();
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
  const approvalAria = t(
    pendingApprovalCount === 1
      ? "topbar.approvalsAria.one"
      : "topbar.approvalsAria.other",
    { count: pendingApprovalCount },
  );
  const drainingLabel = t("topbar.drainingShort", {
    running: runningCount,
    max: maxConcurrency,
  });
  const drainingTooltip = t("topbar.drainingTooltip", {
    max: maxConcurrency,
    running: runningCount,
  });

  const applyConcurrency = useCallback(async (nextValue: number) => {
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
  }, [maxConcurrency, onMaxConcurrencyChange]);

  const commitDraft = useCallback(() => {
    const parsed = Number(draftConcurrency);
    const next = clampConcurrency(parsed);
    setDraftConcurrency(String(next));
    if (next !== maxConcurrency) {
      void applyConcurrency(next);
    }
  }, [applyConcurrency, draftConcurrency, maxConcurrency]);

  const tokenState = !auth
    ? "hidden"
    : auth.unauthorized
      ? "unauthorized"
      : auth.tokenPresent
        ? "stored"
        : "none";
  const tokenAria = auth?.unauthorized ? t("auth.unauthorizedTitle") : t("auth.title");
  const tokenTitle = auth?.unauthorized
    ? t("banner.authRequiredBody")
    : auth?.tokenPresent
      ? t("auth.tokenStored")
      : t("auth.title");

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
          catchUpPercent !== undefined
            ? t("conn.replayedPercent", { percent: catchUpPercent })
            : t("conn.replayingFrames"),
          formatSeq(info.latest_seq ?? info.last_event_id, locale),
        ]
          .filter(Boolean)
          .join(" · ")
      : connectionPhase === "reconnecting"
        ? [
            typeof info.retry_in_ms === "number"
              ? t("conn.retryIn", {
                  sec: Math.max(0, Math.ceil(info.retry_in_ms / 1_000)),
                })
              : t("conn.reconnecting"),
            formatSeq(info.last_event_id, locale),
          ]
            .filter(Boolean)
            .join(" · ")
        : connectionPhase === "disconnected"
          ? info.gap_exceeded
            ? t("conn.gapExceeded", {
                seq: formatSeq(info.last_event_id, locale),
              })
            : t("conn.offline", {
                seq: formatSeq(info.last_event_id, locale),
              })
          : [
              formatSeq(info.latest_seq ?? info.last_event_id, locale),
              typeof info.last_event_age_ms === "number" &&
              Number.isFinite(info.last_event_age_ms)
                ? formatRelativeTime(Math.max(0, info.last_event_age_ms), locale)
                : "",
            ]
              .filter(Boolean)
              .join(" · ");

  return (
    <header
      className={`dsn-topbar${className ? ` ${className}` : ""}`}
      aria-label={t("topbar.controlsAria")}
      data-density={density}
    >
      <style>{`
        .dsn-topbar {
          display: flex;
          align-items: center;
          gap: var(--space-3, 12px);
          box-sizing: border-box;
          flex: 0 0 var(--header-height, 48px);
          height: var(--header-height, 48px);
          min-height: var(--header-height, 48px);
          padding: 0 var(--space-3, 12px);
          background: var(--bg-surface, #111720);
          border-bottom: 1px solid var(--border-default, #2D3B4E);
          color: var(--text-primary, #E6EDF5);
          font-family: var(--font-sans);
          font-size: var(--text-sm, 0.8125rem);
          white-space: nowrap;
          flex-wrap: nowrap;
          min-width: 0;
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
          font-family: var(--font-mono);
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
          font-family: var(--font-mono);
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
          white-space: nowrap;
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
        .dsn-topbar__token-group { display: inline-flex; flex: 0 0 auto; align-items: center; gap: 2px; min-width: 0; }
        .dsn-topbar button.dsn-topbar__token {
          display: inline-flex;
          flex: 0 0 auto;
          align-items: center;
          gap: 5px;
          min-height: 26px;
          padding: 0 7px;
          border: 1px solid var(--border-subtle, #1F2A37);
          color: var(--text-secondary, #9FB0C4);
          white-space: nowrap;
        }
        .dsn-topbar__token[data-state="stored"] {
          border-color: var(--signal-jade, #34D399);
          background: var(--signal-jade-tint, #06281D);
          color: var(--signal-jade, #34D399);
        }
        .dsn-topbar__token[data-state="unauthorized"] {
          border-color: var(--signal-amber, #FBBF24);
          background: var(--signal-amber-tint, #33240B);
          color: var(--signal-amber, #FBBF24);
        }
        .dsn-topbar__token-text { font-size: 11px; font-weight: 600; letter-spacing: 0.01em; }
        .dsn-topbar button.dsn-topbar__token-clear {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: 26px;
          min-width: 26px;
          height: 26px;
          min-height: 26px;
          padding: 0;
          border: 1px solid var(--border-subtle, #1F2A37);
          color: var(--text-muted, #8A9DB2);
        }
        .dsn-topbar__token-clear:hover {
          border-color: var(--signal-red, #F87171);
          background: var(--signal-red-tint, #3B1219);
          color: var(--signal-red-text, #FCA5A5);
        }
        .dsn-topbar__locale { flex: 0 0 58px; width: 58px; gap: 0; padding: 1px; }
        .dsn-topbar button.dsn-topbar__locale-button {
          display: inline-flex;
          flex: 0 0 27px;
          align-items: center;
          justify-content: center;
          width: 27px;
          min-width: 27px;
          height: 26px;
          min-height: 26px;
          padding: 0;
          border: 0;
          border-radius: 0;
          font-family: var(--font-mono);
          font-size: 11px;
          font-weight: 600;
          line-height: 1;
          letter-spacing: 0;
          font-variant-numeric: tabular-nums;
        }
        .dsn-topbar button.dsn-topbar__locale-button + .dsn-topbar__locale-button {
          border-left: 1px solid var(--border-subtle, #1F2A37);
        }
        .dsn-topbar button.dsn-topbar__locale-button[aria-pressed="true"] {
          background: var(--bg-surface-elevated, #17202C);
          color: var(--signal-cyan-text, #7DD3FC);
          box-shadow: inset 0 -1px 0 var(--signal-cyan, #38BDF8);
        }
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
          font-family: var(--font-mono);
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
          font-family: var(--font-mono);
          font-size: 10px;
          line-height: 1;
          background: var(--bg-surface-inset, #080C10);
        }
        .dsn-spin { animation: dsn-topbar-spin 0.9s linear infinite; }
        @keyframes dsn-topbar-spin { to { transform: rotate(360deg); } }
        @keyframes dsn-approval-pulse {
          0%, 100% { box-shadow: 0 0 0 0 rgba(251, 191, 36, 0); }
          50% { box-shadow: 0 0 0 3px rgba(251, 191, 36, 0.16); }
        }
        /* 1280px must render the full command rail without squeezing the frozen
           58px EN | 中 switcher: shed brand copy, token copy and surplus seq
           detail before the locale control is ever allowed to shrink. */
        @media (max-width: 1480px) {
          .dsn-topbar__brand-text,
          .dsn-topbar__token-text { display: none; }
          .dsn-topbar__connection-detail { max-width: 150px; }
        }
        @media (max-width: 1380px) {
          .dsn-topbar__label { display: none; }
        }
        @media (max-width: 1279px) {
          .dsn-topbar__brand-text { display: none; }
          .dsn-topbar__connection-detail { max-width: 140px; }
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
        <span className="dsn-topbar__brand-text">{gatewayLabel ?? t("app.brand")}</span>
      </div>

      <div className="dsn-topbar__group" role="group" aria-label={t("nav.primaryAria")}>
        <button
          type="button"
          className="dsn-topbar__mode-button"
          aria-pressed={mode === "live"}
          aria-label={t("nav.live")}
          onClick={() => onModeChange("live")}
          title={t("nav.live")}
        >
          <LiveIcon size={14} aria-hidden="true" />
          <span className="dsn-topbar__mode-label">{t("nav.live")}</span>
        </button>
        <button
          type="button"
          className="dsn-topbar__mode-button"
          aria-pressed={mode === "history"}
          aria-label={t("nav.history")}
          onClick={() => onModeChange("history")}
          title={t("nav.history")}
        >
          <HistoryIcon size={14} aria-hidden="true" />
          <span className="dsn-topbar__mode-label">{t("nav.history")}</span>
        </button>
      </div>

      <button
        type="button"
        className={`dsn-topbar__approval${pendingApprovalCount > 0 ? " is-alert" : ""}`}
        onClick={onOpenApprovals}
        aria-label={approvalAria}
      >
        <AwaitingApprovalIcon size={15} aria-hidden="true" />
        <span className="dsn-topbar__approval-count" aria-hidden="true">{pendingApprovalCount}</span>
        <span>{t("topbar.approvals")}</span>
        <kbd className="dsn-kbd" aria-hidden="true">A</kbd>
      </button>

      <div className="dsn-topbar__concurrency">
        <label className="dsn-topbar__label" htmlFor={concurrencyInputId}>{t("topbar.maxConcurrency")}</label>
        <div className="dsn-topbar__stepper">
          <button
            type="button"
            aria-label={t("topbar.maxConcurrencyDecreaseAria")}
            title={t("topbar.maxConcurrencyDecreaseAria")}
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
            aria-label={t("topbar.maxConcurrencyInputAria")}
            title={t("topbar.maxConcurrencyInputAria")}
            value={draftConcurrency}
            onChange={(event) => setDraftConcurrency(event.target.value)}
            onBlur={commitDraft}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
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
            aria-label={t("topbar.maxConcurrencyIncreaseAria")}
            title={t("topbar.maxConcurrencyIncreaseAria")}
            onClick={() => { void applyConcurrency(maxConcurrency + 1); }}
            disabled={maxConcurrency >= 32 || savingConcurrency}
          >
            <PlusIcon size={12} aria-hidden="true" />
          </button>
        </div>
        {savingConcurrency ? <SpinnerIcon size={13} className="dsn-spin" aria-label={t("topbar.concurrencySaving")} /> : null}
        {isDraining ? (
          <span
            className="dsn-topbar__draining"
            role="status"
            aria-atomic="true"
            aria-label={drainingTooltip}
            title={drainingTooltip}
          >
            <WarningIcon size={12} aria-hidden="true" />
            {drainingLabel}
          </span>
        ) : null}
      </div>

      <div className="dsn-topbar__density" role="group" aria-label={t("topbar.density.aria")}>
        <button
          type="button"
          aria-pressed={density === "compact"}
          aria-label={t("topbar.density.compact")}
          onClick={() => onDensityChange("compact")}
          title={t("topbar.density.compactTitle")}
        >
          {t("topbar.density.compact")}
        </button>
        <button
          type="button"
          aria-pressed={density === "comfortable"}
          aria-label={t("topbar.density.comfortable")}
          onClick={() => onDensityChange("comfortable")}
          title={t("topbar.density.comfortableTitle")}
        >
          {t("topbar.density.comfortable")}
        </button>
      </div>

      <button
        type="button"
        className="dsn-topbar__focus"
        aria-pressed={focusMode}
        aria-label={t("topbar.focus")}
        onClick={() => onFocusModeChange(!focusMode)}
        title={t("topbar.focusTooltip")}
      >
        <FocusIcon size={14} aria-hidden="true" />
        <span>{t("topbar.focus")}</span>
        <kbd className="dsn-kbd" aria-hidden="true">F</kbd>
      </button>

      {auth ? (
        <div className="dsn-topbar__token-group" role="group" aria-label={t("auth.title")}>
          <button
            type="button"
            className="dsn-topbar__token"
            data-state={tokenState}
            aria-label={tokenAria}
            title={tokenTitle}
            onClick={onOpenTokenAuth}
            disabled={!onOpenTokenAuth}
          >
            <LockIcon size={14} aria-hidden="true" />
            <span className="dsn-topbar__token-text">
              {auth.tokenPresent ? t("auth.tokenLabel") : t("auth.requiredBanner")}
            </span>
          </button>
          {auth.tokenPresent && onClearToken ? (
            <button
              type="button"
              className="dsn-topbar__token-clear"
              aria-label={t("auth.clear")}
              title={t("auth.clear")}
              onClick={onClearToken}
            >
              <CloseIcon size={12} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      ) : null}

      <div
        className="dsn-topbar__group dsn-topbar__locale"
        role="group"
        aria-label={t("topbar.locale.aria")}
        data-locale={locale}
      >
        <button
          type="button"
          className="dsn-topbar__locale-button"
          aria-pressed={locale === "en"}
          aria-label={t("topbar.locale.switchToEn")}
          title={t("topbar.locale.switchToEn")}
          onClick={() => setLocale("en")}
        >
          {t("topbar.locale.en")}
        </button>
        <button
          type="button"
          className="dsn-topbar__locale-button"
          aria-pressed={locale === "zh-CN"}
          aria-label={t("topbar.locale.switchToZh")}
          title={t("topbar.locale.switchToZh")}
          onClick={() => setLocale("zh-CN")}
        >
          {t("topbar.locale.zh")}
        </button>
      </div>

      <div className="dsn-topbar__spacer" aria-hidden="true" />

      <div
        className="dsn-topbar__connection"
        style={{ "--dsn-connection-color": `var(${statusMeta.tone}, ${statusMeta.fallback})` } as CSSProperties}
      >
        <span className="dsn-topbar__connection-icon" aria-hidden="true">
          <ConnectionStatusIcon status={connectionPhase} size={15} />
        </span>
        {/* The live region announces the phase only; the seq detail ticks every second. */}
        <span
          className="dsn-topbar__connection-label"
          role="status"
          aria-live="polite"
          aria-atomic="true"
        >
          {t(statusMeta.key)}
        </span>
        <span
          className="dsn-topbar__connection-detail"
          aria-live="off"
          title={connectionDetail}
        >
          {connectionDetail}
        </span>
        {connectionPhase === "disconnected" && onReconnect ? (
          <button type="button" className="dsn-topbar__reconnect" onClick={onReconnect}>
            <ReconnectIcon size={12} aria-hidden="true" />
            {t("topbar.reconnect")}
          </button>
        ) : null}
      </div>
    </header>
  );
}

/** Memoised command rail: transport ticks do not re-render stable controls. */
export const TopBar = memo(TopBarComponent);
