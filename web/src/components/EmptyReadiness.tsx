import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  AgentIcon,
  ArrowRightIcon,
  CheckCircleIcon,
  CopyIcon,
  CopiedIcon,
  DatabaseIcon,
  ErrorIcon,
  GatewayIcon,
  LockIcon,
  RefreshIcon,
  SlotsIcon,
  SpinnerIcon,
  UpstreamIcon,
  WarningIcon,
  WorkersIcon,
} from "./Icons";
import {
  type ConnectionStatus,
  type ReadinessItem,
  type ReadinessSnapshot,
  type ReadinessStatus,
} from "./types";
import type { ConnectionState } from "../types";
import {
  formatRelativeTime,
  useI18n,
  type TranslationKey,
} from "../i18n";

export interface EmptyReadinessProps {
  snapshot?: ReadinessSnapshot;
  connectionStatus?: ConnectionStatus;
  /** Live gateway link; drives the honest headline instead of a hard-coded "live". */
  connection?: ConnectionState;
  gatewayUrl?: string;
  upstreamUrl?: string;
  maxConcurrency?: number;
  running?: number;
  queued?: number;
  checkedAtMs?: number;
  mcpConfigSnippet?: string;
  healthCommand?: string;
  onRetry?: () => void;
  onReconnect?: () => void;
  /** Snapshot failure detail (store `snapshotError`); shows a retry hint. */
  snapshotError?: string | null;
  /** True while a snapshot retry is in flight; disables the retry action. */
  snapshotLoading?: boolean;
  /** Store `authRequired`: the gateway returned HTTP 401 (P0-7). */
  authRequired?: boolean;
  /** Opens the TokenAuthModal from the 401 guidance banner. */
  onOpenTokenAuth?: () => void;
  className?: string;
}

type ReadinessTranslator = (
  key: TranslationKey,
  params?: Record<string, string | number>,
) => string;

const STATUS_META: Record<
  ReadinessStatus,
  { key: TranslationKey; tone: string; fallback: string }
> = {
  checking: {
    key: "readiness.checking",
    tone: "--signal-cyan",
    fallback: "#38BDF8",
  },
  ready: {
    key: "readiness.ready",
    tone: "--signal-jade",
    fallback: "#34D399",
  },
  degraded: {
    key: "readiness.degraded",
    tone: "--signal-amber",
    fallback: "#FBBF24",
  },
  offline: {
    key: "readiness.offline",
    tone: "--signal-red",
    fallback: "#F87171",
  },
};

function statusTone(status: ReadinessStatus): string {
  const meta = STATUS_META[status];
  return `var(${meta.tone}, ${meta.fallback})`;
}

function statusIcon(status: ReadinessStatus) {
  if (status === "ready") return <CheckCircleIcon size={15} aria-hidden="true" />;
  if (status === "degraded") return <WarningIcon size={15} aria-hidden="true" />;
  if (status === "offline") return <ErrorIcon size={15} aria-hidden="true" />;
  return <SpinnerIcon size={15} className="dsn-empty__spin" aria-hidden="true" />;
}

function itemIcon(id: ReadinessItem["id"]) {
  if (id === "gateway") return <GatewayIcon size={16} aria-hidden="true" />;
  if (id === "slots") return <SlotsIcon size={16} aria-hidden="true" />;
  if (id === "upstream") return <UpstreamIcon size={16} aria-hidden="true" />;
  return <DatabaseIcon size={16} aria-hidden="true" />;
}

function normalizeBaseUrl(value: string | undefined): string {
  if (!value) return "$GATEWAY_URL";
  const trimmed = value.replace(/\/$/, "");
  if (/^https?:\/\//.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the legacy path.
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

interface BuildReadinessInput {
  snapshot: ReadinessSnapshot;
  connectionStatus?: ConnectionStatus;
  gatewayUrl: string;
  upstreamUrl: string;
  maxConcurrency: number;
  running: number;
  queued: number;
  t: ReadinessTranslator;
}

function buildReadiness({
  snapshot,
  connectionStatus,
  gatewayUrl,
  upstreamUrl,
  maxConcurrency,
  running,
  queued,
  t,
}: BuildReadinessInput): ReadinessItem[] {
  const gatewayStatus: ReadinessStatus =
    snapshot.gateway?.status ??
    (connectionStatus === "connected"
      ? "ready"
      : connectionStatus === "resyncing" || connectionStatus === "hydrating"
        ? "checking"
        : connectionStatus === "reconnecting"
          ? "degraded"
          : connectionStatus === "offline_manual"
            ? "offline"
            : "checking");
  const slotsTotal = snapshot.slots?.total ?? maxConcurrency;
  const slotsUsed = snapshot.slots?.used ?? running;
  const slotsQueued = snapshot.slots?.queued ?? queued;
  const slotsStatus: ReadinessStatus =
    snapshot.slots?.status ?? (slotsTotal > 0 ? "ready" : "offline");
  const upstreamLatency = snapshot.upstream?.latency_ms;
  const upstreamErrorRate = snapshot.upstream?.error_rate_1m;
  const upstreamStatus: ReadinessStatus =
    snapshot.upstream?.status ??
    (upstreamLatency === undefined
      ? "checking"
      : (upstreamErrorRate ?? 0) > 0.05 || upstreamLatency > 2_000
        ? "degraded"
        : "ready");
  const walStatus: ReadinessStatus = snapshot.wal?.status ?? "checking";

  return [
    {
      id: "gateway",
      label: t("empty.check.gateway"),
      status: gatewayStatus,
      summary:
        snapshot.gateway?.detail ??
        (gatewayStatus === "ready"
          ? t("empty.gateway.ready", { url: gatewayUrl })
          : gatewayStatus === "offline"
            ? t("empty.gateway.unreachable", { url: gatewayUrl })
            : t("empty.gateway.checking", { url: gatewayUrl })),
      detail: typeof snapshot.gateway?.latency_ms === "number" ? `${snapshot.gateway.latency_ms} ms` : undefined,
    },
    {
      id: "slots",
      label: t("empty.check.slots"),
      status: slotsStatus,
      summary:
        snapshot.slots?.detail ??
        t("empty.slots.summary", {
          total: slotsTotal,
          used: slotsUsed,
          queued: slotsQueued,
        }),
      detail: slotsQueued > 0
        ? t("empty.slots.waiting", { count: slotsQueued })
        : t("empty.slots.idle"),
    },
    {
      id: "upstream",
      label: t("empty.check.upstream"),
      status: upstreamStatus,
      summary:
        snapshot.upstream?.detail ??
        (upstreamLatency !== undefined
          ? t("empty.upstream.summary", {
              url: upstreamUrl,
              status: t(STATUS_META[upstreamStatus].key),
              latency: upstreamLatency,
            })
          : t("empty.upstream.awaitProbe", { url: upstreamUrl })),
      detail:
        upstreamErrorRate !== undefined
          ? t("empty.upstream.errorRate", {
              rate: (upstreamErrorRate * 100).toFixed(1),
            })
          : undefined,
    },
    {
      id: "wal",
      label: t("empty.check.wal"),
      status: walStatus,
      summary:
        snapshot.wal?.detail ??
        (walStatus === "ready"
          ? t("empty.wal.ok")
          : walStatus === "degraded"
            ? t("empty.wal.lagging")
            : walStatus === "offline"
              ? t("empty.wal.unavailable")
              : t("empty.wal.checking")),
      detail: typeof snapshot.wal?.lag_frames === "number"
        ? t("empty.wal.behind", { count: snapshot.wal.lag_frames })
        : undefined,
    },
  ];
}

function EmptyReadinessComponent({
  snapshot = {},
  connectionStatus,
  connection,
  gatewayUrl,
  upstreamUrl = "127.0.0.1:8787",
  maxConcurrency = 8,
  running = 0,
  queued = 0,
  checkedAtMs,
  mcpConfigSnippet,
  healthCommand,
  onRetry,
  onReconnect,
  snapshotError,
  snapshotLoading = false,
  authRequired = false,
  onOpenTokenAuth,
  className,
}: EmptyReadinessProps) {
  const { t, locale } = useI18n();
  const [activeTab, setActiveTab] = useState<"health" | "mcp">("health");
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    // 5s ticker keeps "Checked N s ago" honest even while snapshots refresh.
    const timer = window.setInterval(() => setNowMs(Date.now()), 5_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    return () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    };
  }, []);

  useEffect(() => {
    if (!mcpConfigSnippet) setActiveTab("health");
  }, [mcpConfigSnippet]);

  const gatewayLabel = gatewayUrl ?? "127.0.0.1:<port>";
  const checks = useMemo(
    () =>
      buildReadiness({
        snapshot,
        connectionStatus,
        gatewayUrl: gatewayLabel,
        upstreamUrl,
        maxConcurrency,
        running,
        queued,
        t,
      }),
    [
      snapshot,
      connectionStatus,
      gatewayLabel,
      upstreamUrl,
      maxConcurrency,
      running,
      queued,
      t,
    ],
  );
  const baseUrl = normalizeBaseUrl(gatewayUrl);
  const command = healthCommand ?? `curl -fsS ${baseUrl}/api/snapshot`;
  const snippet = mcpConfigSnippet;
  const activeSnippet = activeTab === "mcp" && snippet ? snippet : command;

  const copySnippet = useCallback(async () => {
    const ok = await copyText(activeSnippet);
    if (!ok) return;
    setCopied(true);
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopied(false), 1_800);
  }, [activeSnippet]);

  const checkedLabel =
    checkedAtMs !== undefined
      ? t("empty.checked", {
          ago: formatRelativeTime(Math.max(0, nowMs - checkedAtMs), locale),
        })
      : t("empty.liveChecks");

  const linkDown = connection !== undefined && connection !== "connected";
  const headline = linkDown
    ? connection === "offline_manual"
      ? t("empty.headline.offline")
      : connection === "resyncing" || connection === "reconnecting"
        ? t("empty.headline.reconnecting")
        : t("empty.headline.connecting")
    : t("empty.headline.ready");
  const headlineDetail = linkDown
    ? t("empty.headline.detailDown")
    : t("empty.headline.detailReady");
  const chainLabel = [
    t("tree.root.title"),
    t("tree.root.bridge"),
    t("tree.emptyWorkers"),
  ].join(" → ");

  return (
    <section
      className={`dsn-empty${className ? ` ${className}` : ""}`}
      aria-label={t("empty.aria")}
    >
      <style>{`
        .dsn-empty { display: flex; align-items: center; justify-content: center; min-height: 100%; padding: var(--space-6, 24px); box-sizing: border-box; background: var(--bg-canvas, #0B0F14); color: var(--text-primary, #E6EDF5); font-family: var(--font-sans); }
        .dsn-empty * { box-sizing: border-box; }
        .dsn-empty__panel { width: min(820px, 100%); display: flex; flex-direction: column; gap: var(--space-4, 16px); }
        .dsn-empty__chain { display: grid; grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr) auto minmax(0, 1fr); align-items: center; gap: var(--space-2, 8px); padding: 10px 12px; border: 1px solid var(--border-default, #2D3B4E); border-radius: var(--radius-md, 6px); background: linear-gradient(180deg, var(--bg-surface, #111720), var(--bg-surface-inset, #080C10)); }
        .dsn-empty__chain-node { display: flex; align-items: center; gap: 8px; min-width: 0; }
        .dsn-empty__chain-icon { display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px; flex: 0 0 auto; border: 1px solid var(--border-subtle, #1F2A37); border-radius: var(--radius-xs, 2px); background: var(--bg-surface-elevated, #17202C); color: var(--signal-cyan, #38BDF8); }
        .dsn-empty__chain-node--pending .dsn-empty__chain-icon { color: var(--signal-amber, #FBBF24); border-color: var(--signal-amber, #FBBF24); background: var(--signal-amber-tint, #33240B); }
        .dsn-empty__chain-body { min-width: 0; display: flex; flex-direction: column; gap: 1px; }
        .dsn-empty__chain-name { color: var(--text-secondary, #9FB0C4); font-size: var(--text-xs, 0.75rem); font-weight: 600; line-height: 1.35; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .dsn-empty__chain-sub { color: var(--text-muted, #8A9DB2); font-size: var(--text-xs, 0.75rem); line-height: 1.35; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .dsn-empty__chain-arrow { color: var(--border-control, #5A718F); flex: 0 0 auto; }
        .dsn-empty__intro { display: flex; align-items: flex-start; gap: var(--space-3, 12px); padding: 12px 14px; border: 1px solid var(--border-default, #2D3B4E); border-radius: var(--radius-md, 6px); background: var(--bg-surface, #111720); }
        .dsn-empty__intro-icon { display: inline-flex; align-items: center; justify-content: center; width: 34px; height: 34px; flex: 0 0 auto; border: 1px solid var(--border-subtle, #1F2A37); border-radius: var(--radius-sm, 4px); background: var(--bg-surface-inset, #080C10); color: var(--signal-cyan, #38BDF8); }
        .dsn-empty__intro-body { min-width: 0; flex: 1 1 auto; }
        .dsn-empty__title { margin: 0; font-size: var(--text-md, 1rem); line-height: 1.35; font-weight: 600; }
        .dsn-empty__subtitle { margin: 3px 0 0; color: var(--text-muted, #8A9DB2); font-size: var(--text-xs, 0.75rem); line-height: 1.6; }
        .dsn-empty__banner {
          display: flex;
          align-items: flex-start;
          gap: 8px;
          padding: 8px 10px;
          border: 1px solid var(--dsn-banner-tone, var(--signal-amber, #FBBF24));
          border-left-width: 3px;
          border-radius: var(--radius-sm, 4px);
          background: var(--dsn-banner-bg, var(--signal-amber-tint, #33240B));
          color: var(--dsn-banner-fg, var(--signal-amber, #FBBF24));
        }
        .dsn-empty__banner[data-tone="auth"] {
          --dsn-banner-tone: var(--signal-amber, #FBBF24);
          --dsn-banner-bg: var(--signal-amber-tint, #33240B);
          --dsn-banner-fg: var(--signal-amber, #FBBF24);
        }
        .dsn-empty__banner[data-tone="error"] {
          --dsn-banner-tone: var(--signal-red, #F87171);
          --dsn-banner-bg: var(--signal-red-tint, #3B1219);
          --dsn-banner-fg: var(--signal-red-text, #FCA5A5);
        }
        .dsn-empty__banner-icon {
          display: inline-flex;
          flex: 0 0 auto;
          align-items: center;
          color: var(--dsn-banner-fg, var(--signal-amber, #FBBF24));
        }
        .dsn-empty__banner-body {
          display: flex;
          flex: 1 1 auto;
          flex-direction: column;
          gap: 1px;
          min-width: 0;
        }
        .dsn-empty__banner-title {
          color: var(--dsn-banner-fg, var(--signal-amber, #FBBF24));
          font-size: var(--text-xs, 0.75rem);
          font-weight: 700;
          line-height: 1.35;
        }
        .dsn-empty__banner-text {
          color: var(--text-secondary, #9FB0C4);
          font-size: 11px;
          line-height: 1.5;
          overflow-wrap: anywhere;
        }
        .dsn-empty__banner-action {
          display: inline-flex;
          flex: 0 0 auto;
          align-items: center;
          gap: 4px;
          min-height: 26px;
          padding: 0 8px;
          border: 1px solid var(--dsn-banner-tone, var(--signal-amber, #FBBF24));
          border-radius: var(--radius-xs, 2px);
          background: transparent;
          color: var(--dsn-banner-fg, var(--signal-amber, #FBBF24));
          font: inherit;
          font-size: 11px;
          font-weight: 600;
          white-space: nowrap;
          cursor: pointer;
        }
        .dsn-empty__banner-action:hover { background: var(--bg-hover, #1D2836); }
        .dsn-empty__banner-action:disabled { cursor: not-allowed; opacity: 0.6; }
        .dsn-empty__banner-action:focus-visible {
          outline: var(--focus-ring-width, 2px) solid var(--focus-ring, #38BDF8);
          outline-offset: 1px;
        }
        .dsn-empty__check-meta { display: flex; align-items: center; gap: 8px; flex: 0 0 auto; color: var(--text-muted, #8A9DB2); font-size: 11px; font-family: var(--font-mono); }
        .dsn-empty__retry { display: inline-flex; align-items: center; gap: 4px; min-height: 26px; padding: 0 8px; border: 1px solid var(--border-subtle, #1F2A37); border-radius: var(--radius-xs, 2px); background: transparent; color: var(--text-muted, #8A9DB2); font: inherit; font-size: 11px; cursor: pointer; }
        .dsn-empty__retry:hover { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
        .dsn-empty__checks { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 7px; }
        .dsn-empty__check { display: flex; flex-direction: column; gap: 5px; min-width: 0; min-height: 108px; padding: 9px 10px; border: 1px solid var(--border-default, #2D3B4E); border-top: 2px solid var(--dsn-check-tone, #38BDF8); border-radius: var(--radius-sm, 4px); background: var(--bg-surface, #111720); }
        .dsn-empty__check-head { display: flex; align-items: center; gap: 5px; color: var(--text-secondary, #9FB0C4); font-size: var(--text-xs, 0.75rem); font-weight: 600; }
        .dsn-empty__check-icon { color: var(--text-muted, #8A9DB2); display: inline-flex; }
        .dsn-empty__check-status { margin-left: auto; display: inline-flex; align-items: center; gap: 3px; color: var(--dsn-check-tone, #38BDF8); font-family: var(--font-mono); font-size: 11px; font-weight: 600; white-space: nowrap; }
        .dsn-empty__check-summary { color: var(--text-secondary, #9FB0C4); font-family: var(--font-mono); font-size: var(--text-xs, 0.75rem); line-height: 1.5; overflow-wrap: anywhere; }
        .dsn-empty__check-detail { color: var(--text-muted, #8A9DB2); font-family: var(--font-mono); font-size: var(--text-xs, 0.75rem); line-height: 1.45; }
        .dsn-empty__copy-card { border: 1px solid var(--border-default, #2D3B4E); border-radius: var(--radius-md, 6px); background: var(--bg-surface, #111720); overflow: hidden; }
        .dsn-empty__copy-head { display: flex; align-items: center; gap: 8px; padding: 8px 10px 0; }
        .dsn-empty__copy-title { color: var(--text-secondary, #9FB0C4); font-size: var(--text-xs, 0.75rem); font-weight: 600; }
        .dsn-empty__tabs { display: flex; gap: 2px; margin-left: auto; }
        .dsn-empty__tab { min-height: 24px; padding: 0 8px; border: 1px solid transparent; border-radius: var(--radius-xs, 2px); background: transparent; color: var(--text-muted, #8A9DB2); font: inherit; font-size: 11px; cursor: pointer; }
        .dsn-empty__tab:hover { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
        .dsn-empty__tab[aria-selected="true"] { color: var(--signal-cyan-text, #7DD3FC); border-color: var(--border-control, #5A718F); background: var(--signal-cyan-tint, #0C2538); }
        .dsn-empty__code-wrap { position: relative; margin: 7px 10px 10px; border: 1px solid var(--border-subtle, #1F2A37); border-radius: var(--radius-sm, 4px); background: var(--bg-surface-inset, #080C10); }
        .dsn-empty__code { margin: 0; padding: 8px 88px 8px 8px; color: var(--text-secondary, #9FB0C4); font-family: var(--font-mono); font-size: var(--text-xs, 0.75rem); line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; }
        .dsn-empty__copy { position: absolute; top: 5px; right: 5px; display: inline-flex; align-items: center; gap: 3px; min-height: 24px; padding: 0 7px; border: 1px solid var(--border-subtle, #1F2A37); border-radius: var(--radius-xs, 2px); background: var(--bg-surface, #111720); color: var(--text-muted, #8A9DB2); font: inherit; font-size: 11px; cursor: pointer; }
        .dsn-empty__copy:hover { border-color: var(--border-control, #5A718F); color: var(--text-primary, #E6EDF5); }
        .dsn-empty__note { padding: 0 10px 10px; color: var(--text-muted, #8A9DB2); font-size: var(--text-xs, 0.75rem); line-height: 1.6; }
        .dsn-empty__spin { animation: dsn-empty-spin 0.9s linear infinite; }
        .dsn-empty__retry:focus-visible, .dsn-empty__tab:focus-visible, .dsn-empty__copy:focus-visible { outline: var(--focus-ring-width, 2px) solid var(--focus-ring, #38BDF8); outline-offset: var(--focus-ring-offset, 2px); }
        @keyframes dsn-empty-spin { to { transform: rotate(360deg); } }
        @media (max-width: 767px) {
          .dsn-empty { padding: var(--space-3, 12px); }
          .dsn-empty__chain { grid-template-columns: minmax(0, 1fr); }
          .dsn-empty__chain-arrow { transform: rotate(90deg); justify-self: center; }
          .dsn-empty__checks { grid-template-columns: repeat(2, minmax(0, 1fr)); }
          .dsn-empty__intro { flex-wrap: wrap; }
          .dsn-empty__banner { flex-wrap: wrap; }
          .dsn-empty__banner-action { margin-left: auto; }
          .dsn-empty__check-meta { width: 100%; justify-content: flex-end; }
        }
        @media (max-width: 420px) { .dsn-empty__checks { grid-template-columns: minmax(0, 1fr); } }
        @media (prefers-reduced-motion: reduce) { .dsn-empty__spin { animation: none !important; } }
      `}</style>

      <div className="dsn-empty__panel">
        <div className="dsn-empty__chain" role="img" aria-label={chainLabel}>
          <div className="dsn-empty__chain-node">
            <span className="dsn-empty__chain-icon"><AgentIcon size={17} aria-hidden="true" /></span>
            <span className="dsn-empty__chain-body">
              <span className="dsn-empty__chain-name">{t("tree.root.title")}</span>
              <span className="dsn-empty__chain-sub">{t("empty.check.gateway")}</span>
            </span>
          </div>
          <ArrowRightIcon size={14} className="dsn-empty__chain-arrow" aria-hidden="true" />
          <div className="dsn-empty__chain-node">
            <span className="dsn-empty__chain-icon"><GatewayIcon size={17} aria-hidden="true" /></span>
            <span className="dsn-empty__chain-body">
              <span className="dsn-empty__chain-name">{t("tree.root.bridge")}</span>
              <span className="dsn-empty__chain-sub">{t("empty.check.upstream")}</span>
            </span>
          </div>
          <ArrowRightIcon size={14} className="dsn-empty__chain-arrow" aria-hidden="true" />
          <div className="dsn-empty__chain-node dsn-empty__chain-node--pending">
            <span className="dsn-empty__chain-icon"><WorkersIcon size={17} aria-hidden="true" /></span>
            <span className="dsn-empty__chain-body">
              <span className="dsn-empty__chain-name">DSH</span>
              <span className="dsn-empty__chain-sub" title={t("tree.emptyWorkers")}>{t("tree.emptyWorkers")}</span>
            </span>
          </div>
        </div>

        <div className="dsn-empty__intro">
          <span className="dsn-empty__intro-icon"><GatewayIcon size={20} aria-hidden="true" /></span>
          <div className="dsn-empty__intro-body">
            <h1 className="dsn-empty__title">{headline}</h1>
            <p className="dsn-empty__subtitle">{headlineDetail}</p>
          </div>
          <div className="dsn-empty__check-meta">
            <span>{checkedLabel}</span>
            {linkDown && onReconnect ? (
              <button
                type="button"
                className="dsn-empty__retry"
                onClick={onReconnect}
                title={t("empty.reconnect")}
              >
                <RefreshIcon size={10} aria-hidden="true" />
                {t("empty.reconnect")}
              </button>
            ) : null}
            {onRetry ? (
              <button
                type="button"
                className="dsn-empty__retry"
                onClick={onRetry}
                title={t("empty.recheck")}
              >
                <RefreshIcon size={10} aria-hidden="true" />
                {t("empty.recheck")}
              </button>
            ) : null}
          </div>
        </div>

        {authRequired ? (
          <div className="dsn-empty__banner" data-tone="auth" role="alert">
            <span className="dsn-empty__banner-icon">
              <LockIcon size={15} aria-hidden="true" />
            </span>
            <div className="dsn-empty__banner-body">
              <strong className="dsn-empty__banner-title">{t("banner.authRequiredTitle")}</strong>
              <span className="dsn-empty__banner-text">{t("banner.authRequiredBody")}</span>
            </div>
            {onOpenTokenAuth ? (
              <button
                type="button"
                className="dsn-empty__banner-action"
                onClick={onOpenTokenAuth}
                title={t("auth.sessionOnlyNote")}
              >
                <LockIcon size={11} aria-hidden="true" />
                {t("auth.submit")}
              </button>
            ) : null}
          </div>
        ) : snapshotError ? (
          <div className="dsn-empty__banner" data-tone="error" role="status" aria-live="polite">
            <span className="dsn-empty__banner-icon">
              <WarningIcon size={15} aria-hidden="true" />
            </span>
            <div className="dsn-empty__banner-body">
              <strong className="dsn-empty__banner-title">{t("toast.snapshotFailed.title")}</strong>
              <span className="dsn-empty__banner-text">
                {t("notice.snapshotFailed", { error: snapshotError })}
              </span>
            </div>
            {onRetry ? (
              <button
                type="button"
                className="dsn-empty__banner-action"
                onClick={onRetry}
                disabled={snapshotLoading}
                aria-busy={snapshotLoading}
                title={t("action.retry")}
              >
                {snapshotLoading ? (
                  <SpinnerIcon size={11} className="dsn-empty__spin" aria-hidden="true" />
                ) : (
                  <RefreshIcon size={11} aria-hidden="true" />
                )}
                {t("action.retry")}
              </button>
            ) : null}
          </div>
        ) : null}

        <div className="dsn-empty__checks" role="list" aria-label={t("empty.checksAria")}>
          {checks.map((check) => {
            const meta = STATUS_META[check.status];
            const statusLabel = t(meta.key);
            return (
              <div
                key={check.id}
                className="dsn-empty__check"
                role="listitem"
                style={{ "--dsn-check-tone": statusTone(check.status) } as CSSProperties}
                aria-label={t("empty.checkAria", {
                  label: check.label,
                  status: statusLabel,
                  summary: check.summary,
                })}
                title={check.summary}
              >
                <div className="dsn-empty__check-head">
                  <span className="dsn-empty__check-icon">{itemIcon(check.id)}</span>
                  <span>{check.label}</span>
                  <span className="dsn-empty__check-status">
                    {statusIcon(check.status)}
                    {statusLabel}
                  </span>
                </div>
                <div className="dsn-empty__check-summary">{check.summary}</div>
                {check.detail ? <div className="dsn-empty__check-detail">{check.detail}</div> : null}
              </div>
            );
          })}
        </div>

        <div className="dsn-empty__copy-card">
          <div className="dsn-empty__copy-head">
            <span className="dsn-empty__copy-title">{t("empty.verifyLink")}</span>
            {snippet ? (
              <div className="dsn-empty__tabs" role="tablist" aria-label={t("empty.integrationSnippetAria")}>
                <button
                  type="button"
                  className="dsn-empty__tab"
                  role="tab"
                  aria-selected={activeTab === "health"}
                  onClick={() => setActiveTab("health")}
                >
                  {t("empty.tab.health")}
                </button>
                <button
                  type="button"
                  className="dsn-empty__tab"
                  role="tab"
                  aria-selected={activeTab === "mcp"}
                  onClick={() => setActiveTab("mcp")}
                >
                  {t("empty.tab.mcp")}
                </button>
              </div>
            ) : null}
          </div>
          <div className="dsn-empty__code-wrap">
            <pre className="dsn-empty__code">{activeSnippet}</pre>
            <button
              type="button"
              className="dsn-empty__copy"
              onClick={() => { void copySnippet(); }}
              aria-label={copied ? t("empty.copiedAria") : t("empty.copyAria")}
              title={copied ? t("empty.copiedAria") : t("empty.copyAria")}
            >
              {copied ? <CopiedIcon size={10} aria-hidden="true" /> : <CopyIcon size={10} aria-hidden="true" />}
              {copied ? t("empty.copied") : t("empty.copy")}
            </button>
          </div>
          <div className="dsn-empty__note">{t("empty.note")}</div>
        </div>
      </div>
    </section>
  );
}

/** Memoised readiness panel: only auth/snapshot/connection changes repaint. */
export const EmptyReadiness = memo(EmptyReadinessComponent);
