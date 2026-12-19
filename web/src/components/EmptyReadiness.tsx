import { useEffect, useRef, useState, type CSSProperties } from "react";
import {
  CheckCircleIcon,
  CopyIcon,
  CopiedIcon,
  DatabaseIcon,
  ErrorIcon,
  GatewayIcon,
  RefreshIcon,
  SlotsIcon,
  SpinnerIcon,
  UpstreamIcon,
  WarningIcon,
} from "./Icons";
import {
  type ConnectionStatus,
  type ReadinessItem,
  type ReadinessSnapshot,
  type ReadinessStatus,
} from "./types";
import type { ConnectionState } from "../types";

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
  className?: string;
}

const STATUS_META: Record<ReadinessStatus, { label: string; tone: string; fallback: string }> = {
  checking: { label: "Checking", tone: "--signal-cyan", fallback: "#38BDF8" },
  ready: { label: "Ready", tone: "--signal-jade", fallback: "#34D399" },
  degraded: { label: "Degraded", tone: "--signal-amber", fallback: "#FBBF24" },
  offline: { label: "Offline", tone: "--signal-red", fallback: "#F87171" },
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

function formatAgo(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "just now";
  if (ms < 10_000) return "just now";
  if (ms < 60_000) return `${Math.floor(ms / 1_000)}s ago`;
  return `${Math.floor(ms / 60_000)}m ago`;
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
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

function buildReadiness({
  snapshot,
  connectionStatus,
  gatewayUrl,
  upstreamUrl,
  maxConcurrency,
  running,
  queued,
}: Required<Pick<EmptyReadinessProps, "snapshot" | "gatewayUrl" | "upstreamUrl" | "maxConcurrency" | "running" | "queued">> & {
  connectionStatus?: ConnectionStatus;
}): ReadinessItem[] {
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
      label: "Gateway",
      status: gatewayStatus,
      summary:
        snapshot.gateway?.detail ??
        (gatewayStatus === "ready"
          ? `${gatewayUrl} Ready`
          : gatewayStatus === "offline"
            ? `${gatewayUrl} Unreachable`
            : `${gatewayUrl} Checking`),
      detail: typeof snapshot.gateway?.latency_ms === "number" ? `${snapshot.gateway.latency_ms} ms` : undefined,
    },
    {
      id: "slots",
      label: "Slots",
      status: slotsStatus,
      summary:
        snapshot.slots?.detail ??
        `${slotsTotal} slots · ${slotsUsed} running · ${slotsQueued} queued`,
      detail: slotsQueued > 0 ? `${slotsQueued} waiting` : "Semaphore idle",
    },
    {
      id: "upstream",
      label: "Upstream",
      status: upstreamStatus,
      summary:
        snapshot.upstream?.detail ??
        (upstreamLatency !== undefined
          ? `${upstreamUrl} · ${upstreamStatus === "ready" ? "Healthy" : upstreamStatus === "degraded" ? "Degraded" : "Checking"} (${upstreamLatency} ms)`
          : `${upstreamUrl} · Awaiting probe`),
      detail:
        upstreamErrorRate !== undefined
          ? `429/error rate ${(upstreamErrorRate * 100).toFixed(1)}%`
          : undefined,
    },
    {
      id: "wal",
      label: "WAL",
      status: walStatus,
      summary:
        snapshot.wal?.detail ??
        (walStatus === "ready"
          ? "SQLite WAL OK"
          : walStatus === "degraded"
            ? "SQLite WAL lagging"
            : walStatus === "offline"
              ? "SQLite WAL unavailable"
              : "Checking SQLite WAL"),
      detail: typeof snapshot.wal?.lag_frames === "number" ? `${snapshot.wal.lag_frames} frames behind` : undefined,
    },
  ];
}

export function EmptyReadiness({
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
  className,
}: EmptyReadinessProps) {
  const [activeTab, setActiveTab] = useState<"health" | "mcp">("health");
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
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
  const checks = buildReadiness({
    snapshot,
    connectionStatus,
    gatewayUrl: gatewayLabel,
    upstreamUrl,
    maxConcurrency,
    running,
    queued,
  });
  const baseUrl = normalizeBaseUrl(gatewayUrl);
  const command = healthCommand ?? `curl -fsS ${baseUrl}/api/snapshot`;
  const snippet = mcpConfigSnippet;
  const activeSnippet = activeTab === "mcp" && snippet ? snippet : command;

  const copySnippet = async () => {
    const ok = await copyText(activeSnippet);
    if (!ok) return;
    setCopied(true);
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopied(false), 1_800);
  };

  const checkedLabel =
    checkedAtMs !== undefined ? `Checked ${formatAgo(Math.max(0, nowMs - checkedAtMs))}` : "Live checks";

  const linkDown = connection !== undefined && connection !== "connected";
  const headline = linkDown
    ? connection === "offline_manual"
      ? "Gateway offline"
      : connection === "resyncing" || connection === "reconnecting"
        ? "Reconnecting to gateway..."
        : "Connecting to the gateway..."
    : "Console is live. Waiting for the first worker.";
  const headlineDetail = linkDown
    ? "The gateway link is not healthy, so these readiness checks may be stale until it answers again. Reconnect to restore the live stream."
    : "This is a zero-noise readiness view, not a tour. It clears automatically when the first session event arrives. No active workers are blocking the gateway.";

  return (
    <section
      className={`dsn-empty${className ? ` ${className}` : ""}`}
      aria-label="First-run readiness"
    >
      <style>{`
        .dsn-empty { display: flex; align-items: center; justify-content: center; min-height: 100%; padding: var(--space-6, 24px); box-sizing: border-box; background: var(--bg-canvas, #0B0F14); color: var(--text-primary, #E6EDF5); font-family: var(--font-sans, "IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans CJK SC", sans-serif); }
        .dsn-empty * { box-sizing: border-box; }
        .dsn-empty__panel { width: min(780px, 100%); display: flex; flex-direction: column; gap: var(--space-4, 16px); }
        .dsn-empty__intro { display: flex; align-items: flex-start; gap: var(--space-3, 12px); padding: 12px 14px; border: 1px solid var(--border-default, #2D3B4E); border-radius: var(--radius-md, 6px); background: var(--bg-surface, #111720); }
        .dsn-empty__intro-icon { display: inline-flex; align-items: center; justify-content: center; width: 34px; height: 34px; flex: 0 0 auto; border: 1px solid var(--border-subtle, #1F2A37); border-radius: var(--radius-sm, 4px); background: var(--bg-surface-inset, #080C10); color: var(--signal-cyan, #38BDF8); }
        .dsn-empty__intro-body { min-width: 0; flex: 1 1 auto; }
        .dsn-empty__title { margin: 0; font-size: var(--text-md, 1rem); line-height: 1.3; font-weight: 600; }
        .dsn-empty__subtitle { margin: 3px 0 0; color: var(--text-muted, #8A9DB2); font-size: var(--text-xs, 0.75rem); line-height: 1.5; }
        .dsn-empty__check-meta { display: flex; align-items: center; gap: 8px; flex: 0 0 auto; color: var(--text-muted, #8A9DB2); font-size: 9px; font-family: var(--font-mono, ui-monospace, monospace); }
        .dsn-empty__retry { display: inline-flex; align-items: center; gap: 4px; min-height: 25px; padding: 0 7px; border: 1px solid var(--border-subtle, #1F2A37); border-radius: var(--radius-xs, 2px); background: transparent; color: var(--text-muted, #8A9DB2); font: inherit; font-size: 9px; cursor: pointer; }
        .dsn-empty__retry:hover { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
        .dsn-empty__checks { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 7px; }
        .dsn-empty__check { display: flex; flex-direction: column; gap: 5px; min-width: 0; min-height: 100px; padding: 9px 10px; border: 1px solid var(--border-default, #2D3B4E); border-top: 2px solid var(--dsn-check-tone, #38BDF8); border-radius: var(--radius-sm, 4px); background: var(--bg-surface, #111720); }
        .dsn-empty__check-head { display: flex; align-items: center; gap: 5px; color: var(--text-secondary, #9FB0C4); font-size: var(--text-xs, 0.75rem); font-weight: 600; }
        .dsn-empty__check-icon { color: var(--text-muted, #8A9DB2); display: inline-flex; }
        .dsn-empty__check-status { margin-left: auto; display: inline-flex; align-items: center; gap: 3px; color: var(--dsn-check-tone, #38BDF8); font-family: var(--font-mono, ui-monospace, monospace); font-size: 9px; font-weight: 600; }
        .dsn-empty__check-summary { color: var(--text-secondary, #9FB0C4); font-family: var(--font-mono, ui-monospace, monospace); font-size: 10px; line-height: 1.4; overflow-wrap: anywhere; }
        .dsn-empty__check-detail { color: var(--text-muted, #8A9DB2); font-family: var(--font-mono, ui-monospace, monospace); font-size: 9px; }
        .dsn-empty__copy-card { border: 1px solid var(--border-default, #2D3B4E); border-radius: var(--radius-md, 6px); background: var(--bg-surface, #111720); overflow: hidden; }
        .dsn-empty__copy-head { display: flex; align-items: center; gap: 8px; padding: 8px 10px 0; }
        .dsn-empty__copy-title { color: var(--text-secondary, #9FB0C4); font-size: var(--text-xs, 0.75rem); font-weight: 600; }
        .dsn-empty__tabs { display: flex; gap: 2px; margin-left: auto; }
        .dsn-empty__tab { min-height: 23px; padding: 0 7px; border: 1px solid transparent; border-radius: var(--radius-xs, 2px); background: transparent; color: var(--text-muted, #8A9DB2); font: inherit; font-size: 9px; cursor: pointer; }
        .dsn-empty__tab:hover { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
        .dsn-empty__tab[aria-selected="true"] { color: var(--signal-cyan-text, #7DD3FC); border-color: var(--border-control, #5A718F); background: var(--signal-cyan-tint, #0C2538); }
        .dsn-empty__code-wrap { position: relative; margin: 7px 10px 10px; border: 1px solid var(--border-subtle, #1F2A37); border-radius: var(--radius-sm, 4px); background: var(--bg-surface-inset, #080C10); }
        .dsn-empty__code { margin: 0; padding: 8px 88px 8px 8px; color: var(--text-secondary, #9FB0C4); font-family: var(--font-mono, ui-monospace, monospace); font-size: 10px; line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; }
        .dsn-empty__copy { position: absolute; top: 5px; right: 5px; display: inline-flex; align-items: center; gap: 3px; min-height: 23px; padding: 0 6px; border: 1px solid var(--border-subtle, #1F2A37); border-radius: var(--radius-xs, 2px); background: var(--bg-surface, #111720); color: var(--text-muted, #8A9DB2); font: inherit; font-size: 9px; cursor: pointer; }
        .dsn-empty__copy:hover { border-color: var(--border-control, #5A718F); color: var(--text-primary, #E6EDF5); }
        .dsn-empty__note { padding: 0 10px 10px; color: var(--text-muted, #8A9DB2); font-size: 10px; line-height: 1.5; }
        .dsn-empty__spin { animation: dsn-empty-spin 0.9s linear infinite; }
        .dsn-empty__retry:focus-visible, .dsn-empty__tab:focus-visible, .dsn-empty__copy:focus-visible { outline: var(--focus-ring-width, 2px) solid var(--focus-ring, #38BDF8); outline-offset: var(--focus-ring-offset, 2px); }
        @keyframes dsn-empty-spin { to { transform: rotate(360deg); } }
        @media (max-width: 767px) {
          .dsn-empty { padding: var(--space-3, 12px); }
          .dsn-empty__checks { grid-template-columns: repeat(2, minmax(0, 1fr)); }
          .dsn-empty__intro { flex-wrap: wrap; }
          .dsn-empty__check-meta { width: 100%; justify-content: flex-end; }
        }
        @media (max-width: 420px) { .dsn-empty__checks { grid-template-columns: minmax(0, 1fr); } }
        @media (prefers-reduced-motion: reduce) { .dsn-empty__spin { animation: none !important; } }
      `}</style>

      <div className="dsn-empty__panel">
        <div className="dsn-empty__intro">
          <span className="dsn-empty__intro-icon"><GatewayIcon size={20} aria-hidden="true" /></span>
          <div className="dsn-empty__intro-body">
            <h1 className="dsn-empty__title">{headline}</h1>
            <p className="dsn-empty__subtitle">{headlineDetail}</p>
          </div>
          <div className="dsn-empty__check-meta">
            <span>{checkedLabel}</span>
            {linkDown && onReconnect ? (
              <button type="button" className="dsn-empty__retry" onClick={onReconnect}>
                <RefreshIcon size={10} aria-hidden="true" />
                Reconnect
              </button>
            ) : null}
            {onRetry ? (
              <button type="button" className="dsn-empty__retry" onClick={onRetry}>
                <RefreshIcon size={10} aria-hidden="true" />
                Recheck
              </button>
            ) : null}
          </div>
        </div>

        <div className="dsn-empty__checks" role="list" aria-label="Readiness checks">
          {checks.map((check) => {
            const meta = STATUS_META[check.status];
            return (
              <div
                key={check.id}
                className="dsn-empty__check"
                role="listitem"
                style={{ "--dsn-check-tone": statusTone(check.status) } as CSSProperties}
                aria-label={`${check.label}: ${meta.label}. ${check.summary}`}
              >
                <div className="dsn-empty__check-head">
                  <span className="dsn-empty__check-icon">{itemIcon(check.id)}</span>
                  <span>{check.label}</span>
                  <span className="dsn-empty__check-status">
                    {statusIcon(check.status)}
                    {meta.label}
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
            <span className="dsn-empty__copy-title">Verify the local link</span>
            {snippet ? (
              <div className="dsn-empty__tabs" role="tablist" aria-label="Integration snippet">
                <button type="button" className="dsn-empty__tab" role="tab" aria-selected={activeTab === "health"} onClick={() => setActiveTab("health")}>
                  Health check
                </button>
                <button type="button" className="dsn-empty__tab" role="tab" aria-selected={activeTab === "mcp"} onClick={() => setActiveTab("mcp")}>
                  MCP config
                </button>
              </div>
            ) : null}
          </div>
          <div className="dsn-empty__code-wrap">
            <pre className="dsn-empty__code">{activeSnippet}</pre>
            <button type="button" className="dsn-empty__copy" onClick={() => { void copySnippet(); }} aria-label={copied ? "Copied to clipboard" : "Copy integration snippet"}>
              {copied ? <CopiedIcon size={10} aria-hidden="true" /> : <CopyIcon size={10} aria-hidden="true" />}
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
          <div className="dsn-empty__note">
            From your MCP client, connect to the local gateway and call <code>dsh_status</code> once. The stream and swimlanes replace this view on the first worker event.
          </div>
        </div>
      </div>
    </section>
  );
}
