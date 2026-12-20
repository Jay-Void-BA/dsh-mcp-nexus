import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { Icon } from "./Icons";
import type { PoolMetrics, WorkspaceConflict } from "../types";
import {
  formatClock,
  formatNumber,
  useI18n,
  type TranslationKey,
} from "../i18n";

/**
 * 64px compact health strip that expands to a 180px diagnostics panel.
 *
 * Includes a devicePixelRatio-aware Canvas telemetry chart over the fixed
 * 300-slot metrics ring (1 Hz), a pool bullet chart with an amber drain
 * target, process-group RSS/FD readouts and two-level workspace conflicts.
 */
export interface HealthStripProps {
  metrics?: PoolMetrics | null;
  /** Fixed-length ring of 1 Hz pool samples (at most 300 values). */
  metricsRing?: readonly PoolMetrics[];
  conflicts?: readonly WorkspaceConflict[];
  /** Filters the swimlanes down to write-conflict workspaces. */
  onFilterConflicts: () => void;
  className?: string;
}

/* Stable empty references so `useMemo`/`memo` do not churn on every render. */
const EMPTY_RING: readonly PoolMetrics[] = [];
const EMPTY_CONFLICTS: readonly WorkspaceConflict[] = [];

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function formatErrorRate(rate: number): string {
  if (!Number.isFinite(rate) || rate < 0) return "0.0%";
  const percent = rate <= 1 ? rate * 100 : rate;
  return (percent >= 10 ? percent.toFixed(0) : percent.toFixed(1)) + "%";
}

function tokenColor(style: CSSStyleDeclaration, variable: string): string {
  const value = style.getPropertyValue(variable).trim();
  return value || "transparent";
}

function drawTelemetry(
  canvas: HTMLCanvasElement,
  points: readonly PoolMetrics[],
  emptyText: string,
): void {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (width < 8 || height < 8) return;

  const dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
  const pixelWidth = Math.max(1, Math.round(width * dpr));
  const pixelHeight = Math.max(1, Math.round(height * dpr));
  // Re-assigning the same bitmap size forces a full canvas reset; only touch
  // the backing store when the CSS box or the device pixel ratio really moved.
  if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
  if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);

  const style = getComputedStyle(canvas);
  const grid = tokenColor(style, "--border-subtle");
  const cyan = tokenColor(style, "--signal-cyan");
  const muted = tokenColor(style, "--text-muted");
  const orange = tokenColor(style, "--signal-orange");
  const inset = tokenColor(style, "--bg-surface-inset");

  ctx.fillStyle = inset;
  ctx.fillRect(0, 0, width, height);

  if (points.length === 0) {
    ctx.fillStyle = muted;
    ctx.font = "11px " + (style.fontFamily || "sans-serif");
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(emptyText, width / 2, height / 2);
    return;
  }

  const padX = 3;
  const padY = 5;
  const chartWidth = width - padX * 2;
  const chartHeight = height - padY * 2;
  const p95 = points.map((point) => Math.max(0, point.upstream_p95_ms));
  const p50 = points.map((point) => Math.max(0, point.upstream_p50_ms));
  const maxY = Math.max(80, ...p95, ...p50) * 1.12;
  const xAt = (index: number) => points.length <= 1
    ? padX + chartWidth / 2
    : padX + (index / (points.length - 1)) * chartWidth;
  const yAt = (value: number) => padY + chartHeight - (Math.min(value, maxY) / maxY) * chartHeight;

  ctx.strokeStyle = grid;
  ctx.globalAlpha = 0.45;
  ctx.lineWidth = 1;
  for (let line = 0; line <= 3; line += 1) {
    const y = padY + (chartHeight / 3) * line;
    ctx.beginPath();
    ctx.moveTo(padX, y);
    ctx.lineTo(width - padX, y);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;

  ctx.beginPath();
  ctx.moveTo(xAt(0), padY + chartHeight);
  for (let index = 0; index < points.length; index += 1) {
    ctx.lineTo(xAt(index), yAt(p95[index] ?? 0));
  }
  ctx.lineTo(xAt(points.length - 1), padY + chartHeight);
  ctx.closePath();
  ctx.fillStyle = cyan;
  ctx.globalAlpha = 0.08;
  ctx.fill();
  ctx.globalAlpha = 1;

  ctx.beginPath();
  for (let index = 0; index < points.length; index += 1) {
    const x = xAt(index);
    const y = yAt(p95[index] ?? 0);
    if (index === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.strokeStyle = cyan;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  ctx.beginPath();
  for (let index = 0; index < points.length; index += 1) {
    const x = xAt(index);
    const y = yAt(p50[index] ?? 0);
    if (index === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.strokeStyle = muted;
  ctx.globalAlpha = 0.8;
  ctx.lineWidth = 1;
  ctx.setLineDash([3, 3]);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;

  for (let index = 0; index < points.length; index += 1) {
    if ((points[index]?.upstream_429_1m ?? 0) <= 0) continue;
    const x = xAt(index);
    ctx.strokeStyle = orange;
    ctx.globalAlpha = 0.55;
    ctx.beginPath();
    ctx.moveTo(x, padY);
    ctx.lineTo(x, padY + chartHeight);
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.fillStyle = orange;
    ctx.beginPath();
    ctx.arc(x, padY + 2, 2.4, 0, Math.PI * 2);
    ctx.fill();
  }

  const lastIndex = points.length - 1;
  ctx.fillStyle = cyan;
  ctx.beginPath();
  ctx.arc(xAt(lastIndex), yAt(p95[lastIndex] ?? 0), 2.2, 0, Math.PI * 2);
  ctx.fill();
}

interface TelemetryCanvasProps {
  points: readonly PoolMetrics[];
  paused: boolean;
  label: string;
  emptyText: string;
}

const TelemetryCanvas = memo(function TelemetryCanvas({
  points,
  paused,
  label,
  emptyText,
}: TelemetryCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const frameRef = useRef<number | null>(null);
  const drawRef = useRef<() => void>(() => {});

  // Paint through requestAnimationFrame so a burst of ring updates or resize
  // callbacks collapses into one DPR-correct repaint per frame.
  const schedule = useCallback(() => {
    if (frameRef.current !== null) return;
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = null;
      drawRef.current();
    });
  }, []);

  useEffect(() => {
    drawRef.current = () => {
      const canvas = canvasRef.current;
      if (canvas) drawTelemetry(canvas, points, emptyText);
    };
    schedule();
  }, [points, emptyText, schedule]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const host = canvas.parentElement;
    if (!host) return;
    const observer = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => schedule())
      : null;
    observer?.observe(host);
    window.addEventListener("resize", schedule);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", schedule);
      if (frameRef.current !== null) {
        window.cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
    };
  }, [schedule]);

  return (
    <canvas
      ref={canvasRef}
      className="dsh-health__canvas"
      data-paused={paused}
      data-empty={points.length === 0}
      role="img"
      aria-label={label}
    />
  );
});

function HealthStripComponent({
  metrics = null,
  metricsRing = EMPTY_RING,
  conflicts = EMPTY_CONFLICTS,
  onFilterConflicts,
  className,
}: HealthStripProps) {
  const { t, locale } = useI18n();
  const detailsId = useId();
  const [expanded, setExpanded] = useState(false);
  const [paused, setPaused] = useState(false);
  const frozenPoints = useRef<readonly PoolMetrics[]>([]);

  const points = useMemo(() => {
    const ring = metricsRing.slice(-300);
    if (metrics && (ring.length === 0 || ring[ring.length - 1]?.ts_ms !== metrics.ts_ms)) {
      return [...ring, metrics].slice(-300);
    }
    return ring.length > 0 ? ring : metrics ? [metrics] : [];
  }, [metricsRing, metrics]);

  const displayPoints = paused ? frozenPoints.current : points;
  const latest = displayPoints[displayPoints.length - 1] ?? metrics;
  const writeConflicts = useMemo(
    () => conflicts.filter((conflict) => conflict.severity === "write_risk"),
    [conflicts],
  );
  const sharedConflicts = useMemo(
    () => conflicts.filter((conflict) => conflict.severity === "shared"),
    [conflicts],
  );

  const running = latest?.running ?? 0;
  const queued = latest?.queued ?? 0;
  const idle = latest?.idle ?? 0;
  const maxConcurrency = Math.max(1, latest?.max_concurrency ?? 8);
  const draining = latest?.draining ?? running > maxConcurrency;
  const drainingExcess = Math.max(0, latest?.draining_excess ?? running - maxConcurrency);
  const scale = Math.max(1, maxConcurrency, running);
  const runningPercent = clamp((running / scale) * 100, 0, 100);
  const targetPercent = clamp((maxConcurrency / scale) * 100, 0, 100);
  const upstreamUrl = latest?.upstream_url ?? t("health.upstream.urlPending");
  const upstreamHealthy = latest?.upstream_healthy === true;
  const lastStatus = latest?.upstream_last_status ?? null;
  const rateLimited = lastStatus === 429 || (latest?.upstream_429_1m ?? 0) > 0;
  const upstreamTone = !latest
    ? "var(--text-muted)"
    : upstreamHealthy
      ? "var(--signal-jade)"
      : rateLimited
        ? "var(--signal-amber)"
        : "var(--signal-red)";
  const upstreamLabel = !latest
    ? t("health.upstream.checking")
    : upstreamHealthy
      ? t("health.upstream.healthy")
      : rateLimited
        ? t("health.upstream.rateLimited")
        : t("health.upstream.unreachable");
  const upstreamError = !latest
    ? t("health.awaitingHeartbeat")
    : upstreamHealthy
      ? t("health.responding", { url: upstreamUrl })
      : lastStatus
        ? t("health.httpStatus", { url: upstreamUrl, status: lastStatus })
        : t("health.connectionFailed", { url: upstreamUrl });

  const p50 = latest?.upstream_p50_ms ?? 0;
  const p95 = latest?.upstream_p95_ms ?? 0;
  const count429 = latest?.upstream_429_1m ?? 0;
  const errorRate = latest?.upstream_err_rate_1m ?? 0;
  const visibleSummary =
    "P50 " + Math.round(p50) + " ms / P95 " + Math.round(p95) + " ms · 429: " +
    formatNumber(count429, locale) + " · " + formatErrorRate(errorRate);
  const chartLabel = t("health.chart.label", {
    url: upstreamUrl,
    summary: visibleSummary,
    status: upstreamLabel,
  });
  const concurrencyAria = draining
    ? t("health.concurrencyAriaDraining", {
        running,
        max: maxConcurrency,
        count: drainingExcess,
      })
    : t("health.concurrencyAria", { running, max: maxConcurrency });
  const writeConflictAria = t(
    writeConflicts.length === 1
      ? "health.writeConflictAria.one"
      : "health.writeConflictAria.other",
    { count: writeConflicts.length },
  );

  const fdRatio = latest && latest.fd_limit > 0 ? latest.open_fds / latest.fd_limit : 0;
  const fdTone = fdRatio >= 0.9 ? "var(--signal-red)" : fdRatio >= 0.8 ? "var(--signal-amber)" : "var(--text-primary)";

  const togglePause = useCallback(() => {
    if (paused) {
      setPaused(false);
      return;
    }
    frozenPoints.current = points;
    setPaused(true);
  }, [paused, points]);

  const toggleExpanded = useCallback(() => {
    setExpanded((value) => !value);
  }, []);

  return (
    <section
      className={"dsh-health" + (className ? " " + className : "")}
      data-expanded={expanded}
      data-draining={draining}
      aria-label={t("health.aria")}
    >
      <style>{`
        .dsh-health {
          display: flex;
          flex-direction: column;
          /* Rigid 64px rail: never derives its height from a shrinkable
             variable, so Safari cannot compress or collapse the strip. */
          flex: 0 0 64px;
          flex-shrink: 0;
          width: 100%;
          max-width: 100%;
          height: 64px;
          min-height: 64px;
          max-height: 64px;
          overflow: hidden;
          background: var(--bg-surface);
          border-bottom: 1px solid var(--border-default);
          color: var(--text-primary);
          font-family: var(--font-sans);
          transition: height var(--dur-base) var(--ease-out);
        }
        .dsh-health * { box-sizing: border-box; }
        .dsh-health[data-expanded="true"] {
          flex: 0 0 180px;
          height: 180px;
          min-height: 180px;
          max-height: 180px;
        }
        .dsh-health button { font: inherit; }
        .dsh-health button:focus-visible {
          outline: var(--focus-ring-width) solid var(--focus-ring);
          outline-offset: var(--focus-ring-offset);
        }
        .dsh-health__main {
          display: grid;
          grid-template-columns: minmax(250px, 1fr) minmax(260px, 1.45fr) auto;
          align-items: center;
          gap: var(--space-3);
          flex: 1 1 auto;
          min-height: 0;
          padding: 4px var(--space-3);
        }
        .dsh-health[data-expanded="true"] .dsh-health__main { flex: 0 0 94px; }
        .dsh-health__pool { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
        .dsh-health__pool-line { display: flex; align-items: center; gap: 6px; min-width: 0; white-space: nowrap; }
        .dsh-health__eyebrow { color: var(--text-muted); font-size: var(--text-xs); white-space: nowrap; }
        .dsh-health__pool-values { color: var(--text-secondary); font-family: var(--font-mono); font-size: var(--text-xs); font-variant-numeric: tabular-nums; white-space: nowrap; }
        .dsh-health__pool-values strong { color: var(--text-primary); font-weight: 600; }
        .dsh-health__drain {
          display: inline-flex;
          align-items: center;
          gap: 3px;
          padding: 0 5px;
          border: 1px solid var(--signal-amber);
          border-radius: var(--radius-xs);
          background: var(--signal-amber-tint);
          color: var(--signal-amber);
          font-family: var(--font-mono);
          font-size: 10px;
          font-variant-numeric: tabular-nums;
          white-space: nowrap;
        }
        .dsh-health__bullet-row { display: flex; align-items: center; gap: var(--space-3); min-width: 0; }
        .dsh-health__bullet {
          position: relative;
          width: 128px;
          height: 8px;
          flex: 0 0 auto;
          border: 1px solid var(--border-subtle);
          border-radius: var(--radius-xs);
          background: var(--bg-surface-inset);
        }
        .dsh-health__bullet-fill {
          position: absolute;
          inset: 1px auto 1px 1px;
          max-width: calc(100% - 2px);
          border-radius: var(--radius-xs);
          background: var(--signal-cyan);
        }
        .dsh-health__bullet-fill[data-draining="true"] { background: var(--signal-amber); }
        .dsh-health__bullet-target {
          position: absolute;
          top: -3px;
          bottom: -3px;
          width: 0;
          border-left: 2px dashed var(--border-strong);
        }
        .dsh-health__bullet-target[data-draining="true"] { border-left-color: var(--signal-amber); }
        .dsh-health__process { display: inline-flex; align-items: center; gap: var(--space-2); color: var(--text-muted); font-family: var(--font-mono); font-size: 10px; font-variant-numeric: tabular-nums; white-space: nowrap; }
        .dsh-health__process strong { color: var(--text-primary); font-weight: 500; }
        .dsh-health__telemetry { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
        .dsh-health__telemetry-head { display: flex; align-items: center; gap: 5px; min-width: 0; color: var(--text-muted); font-size: 9px; line-height: 1.1; white-space: nowrap; }
        .dsh-health__upstream-url {
          min-width: 0;
          overflow: hidden;
          color: var(--text-secondary);
          font-family: var(--font-mono);
          font-size: 10px;
          text-overflow: ellipsis;
        }
        .dsh-health__upstream-state { display: inline-flex; align-items: center; gap: 3px; color: var(--dsh-upstream-tone); font-family: var(--font-mono); font-size: 10px; font-weight: 600; white-space: nowrap; }
        .dsh-health__chart-button {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 3px;
          min-height: 24px;
          min-width: 24px;
          margin-left: auto;
          padding: 0 6px;
          border: 1px solid var(--border-subtle);
          border-radius: var(--radius-xs);
          background: transparent;
          color: var(--text-muted);
          cursor: pointer;
          font-size: 10px;
          white-space: nowrap;
        }
        .dsh-health__chart-button:hover { background: var(--bg-hover); color: var(--text-primary); }
        .dsh-health__chart-host {
          position: relative;
          height: 24px;
          min-height: 0;
          overflow: hidden;
          border: 1px solid var(--border-subtle);
          border-radius: var(--radius-xs);
          background: var(--bg-surface-inset);
        }
        .dsh-health[data-expanded="true"] .dsh-health__chart-host { height: 54px; }
        .dsh-health__canvas { display: block; width: 100%; height: 100%; }
        .dsh-health__canvas[data-empty="true"] { opacity: 0.92; }
        .dsh-health__summary { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); color: var(--text-muted); font-family: var(--font-mono); font-size: 9px; line-height: 1.2; font-variant-numeric: tabular-nums; white-space: nowrap; }
        .dsh-health__summary[data-error="true"] { color: var(--signal-red-text); }
        .dsh-health__side { display: flex; align-items: center; gap: var(--space-2); justify-content: flex-end; min-width: 0; }
        .dsh-health__conflict {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          min-height: 28px;
          max-width: 230px;
          padding: 0 8px;
          overflow: hidden;
          border: 1px solid var(--signal-orange);
          border-radius: var(--radius-xs);
          background: var(--signal-orange-tint);
          color: var(--signal-orange);
          font-size: var(--text-xs);
          font-weight: 600;
          text-overflow: ellipsis;
          white-space: nowrap;
          cursor: pointer;
        }
        .dsh-health__conflict:hover { border-color: var(--signal-red); }
        .dsh-health__conflict-cwd { overflow: hidden; font-family: var(--font-mono); font-size: 10px; font-weight: 400; text-overflow: ellipsis; white-space: nowrap; }
        .dsh-health__expand {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: 28px;
          height: 28px;
          flex: 0 0 auto;
          border: 1px solid var(--border-subtle);
          border-radius: var(--radius-xs);
          background: transparent;
          color: var(--text-muted);
          cursor: pointer;
        }
        .dsh-health__expand:hover { background: var(--bg-hover); color: var(--text-primary); }
        .dsh-health__expand svg { transition: transform var(--dur-fast) var(--ease-out); }
        .dsh-health__expand[aria-expanded="true"] svg { transform: rotate(180deg); }
        .dsh-health__details {
          display: grid;
          grid-template-columns: minmax(0, 0.9fr) minmax(0, 1.15fr) minmax(0, 1.25fr);
          gap: var(--space-3);
          flex: 1 1 auto;
          min-height: 0;
          padding: 7px var(--space-3) 8px;
          overflow-y: auto;
          border-top: 1px solid var(--border-subtle);
          background: var(--bg-surface-inset);
        }
        .dsh-health__detail { min-width: 0; }
        .dsh-health__detail-title { margin-bottom: 2px; color: var(--text-muted); font-size: 10px; font-weight: 600; white-space: nowrap; }
        .dsh-health__detail-line { color: var(--text-secondary); font-family: var(--font-mono); font-size: 10px; line-height: 1.5; overflow-wrap: anywhere; }
        .dsh-health__detail-line strong { color: var(--text-primary); font-weight: 500; }
        .dsh-health__conflict-row { display: flex; align-items: center; gap: 4px; color: var(--text-secondary); font-family: var(--font-mono); font-size: 10px; line-height: 1.5; min-width: 0; }
        .dsh-health__conflict-row[data-severity="write_risk"] { color: var(--signal-orange); }
        .dsh-health__conflict-row span { min-width: 0; white-space: nowrap; }
        .dsh-health__conflict-row span:last-child { overflow: hidden; text-overflow: ellipsis; }
        @media (max-width: 1279px) {
          .dsh-health__process { display: none; }
          .dsh-health[data-expanded="true"] .dsh-health__process { display: inline-flex; }
          .dsh-health__main { grid-template-columns: minmax(210px, 1fr) minmax(220px, 1.25fr) auto; gap: var(--space-2); }
          .dsh-health__bullet { width: 96px; }
        }
        @media (max-width: 1023px) {
          .dsh-health__upstream-url { max-width: 130px; }
          .dsh-health__conflict-cwd { display: none; }
          .dsh-health__details { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
        }
        @media (max-width: 767px) {
          /* At phone width the three-column strip exceeds the viewport and
             Safari clips the expand control. Keep the 64px strip rigid and
             surface the pool + expand action; telemetry is omitted rather
             than forcing a second row. */
          .dsh-health__main { grid-template-columns: minmax(0, 1fr) auto; gap: var(--space-2); }
          .dsh-health__telemetry { display: none; }
          .dsh-health__conflict { max-width: 150px; }
          .dsh-health__details { grid-template-columns: minmax(0, 1fr); }
        }
        @media (prefers-reduced-motion: reduce) {
          .dsh-health, .dsh-health__expand svg { transition: none; }
        }
      `}</style>

      <div className="dsh-health__main">
        <div className="dsh-health__pool">
          <div className="dsh-health__pool-line">
            <span className="dsh-health__eyebrow">{t("health.pool")}</span>
            <span className="dsh-health__pool-values">
              {t("health.poolLine", { running, queued, idle, max: maxConcurrency })}
            </span>
            {draining ? (
              <span className="dsh-health__drain" role="status" aria-atomic="true">
                {t("health.draining", { count: drainingExcess })}
              </span>
            ) : null}
          </div>
          <div className="dsh-health__bullet-row">
            <div
              className="dsh-health__bullet"
              role="img"
              aria-label={concurrencyAria}
            >
              <span className="dsh-health__bullet-fill" data-draining={draining} style={{ width: runningPercent + "%" }} />
              <span className="dsh-health__bullet-target" data-draining={draining} style={{ left: targetPercent + "%" }} />
            </div>
            <span className="dsh-health__process">
              <span>{t("health.rss", { value: formatNumber(latest?.rss_mb ?? 0, locale) })}</span>
              <span style={{ color: fdTone }}>
                {t("health.fd", {
                  used: formatNumber(latest?.open_fds ?? 0, locale),
                  limit: formatNumber(latest?.fd_limit ?? 0, locale),
                })}
              </span>
            </span>
          </div>
        </div>

        <div className="dsh-health__telemetry">
          <div className="dsh-health__telemetry-head">
            <Icon name="activity" size={12} />
            <span>{t("health.upstream")}</span>
            <code className="dsh-health__upstream-url" title={upstreamUrl}>{upstreamUrl}</code>
            <span className="dsh-health__upstream-state" style={{ "--dsh-upstream-tone": upstreamTone } as CSSProperties}>
              <Icon name={upstreamHealthy ? "check" : rateLimited ? "warning" : "cancel"} size={11} />
              {upstreamLabel}
            </span>
            <button
              type="button"
              className="dsh-health__chart-button"
              aria-pressed={paused}
              onClick={togglePause}
              title={paused ? t("health.chart.resumeAria") : t("health.chart.pauseAria")}
              aria-label={paused ? t("health.chart.resumeAria") : t("health.chart.pauseAria")}
            >
              <Icon name={paused ? "play" : "pause"} size={11} />
              {paused ? t("action.resume") : t("action.pause")}
            </button>
          </div>
          <div className="dsh-health__chart-host">
            <TelemetryCanvas
              points={displayPoints}
              paused={paused}
              label={chartLabel}
              emptyText={t("health.chart.waiting")}
            />
          </div>
          <div className="dsh-health__summary" data-error={!upstreamHealthy && Boolean(latest)}>
            <span>{visibleSummary}</span>
            <span>{upstreamHealthy ? t("health.ring") : upstreamError}</span>
          </div>
        </div>

        <div className="dsh-health__side">
          {writeConflicts.length > 0 ? (
            <button
              type="button"
              className="dsh-health__conflict"
              onClick={onFilterConflicts}
              title={writeConflicts.map((conflict) => conflict.cwd).join(" · ")}
              aria-label={writeConflictAria}
            >
              <Icon name="shield" size={13} />
              {t("health.writeConflict", { count: writeConflicts.length })}
              <span className="dsh-health__conflict-cwd">{writeConflicts[0]?.cwd}</span>
            </button>
          ) : null}
          <button
            type="button"
            className="dsh-health__expand"
            aria-expanded={expanded}
            aria-controls={detailsId}
            onClick={toggleExpanded}
            aria-label={expanded ? t("action.collapseDetails") : t("action.expandDetails")}
            title={expanded ? t("action.collapseDetails") : t("action.expandDetails")}
          >
            <Icon name="chevron-down" size={14} />
          </button>
        </div>
      </div>

      {expanded ? (
        <div className="dsh-health__details" id={detailsId}>
          <div className="dsh-health__detail">
            <div className="dsh-health__detail-title">{t("health.processGroup")}</div>
            <div className="dsh-health__detail-line">
              {t("health.rss", { value: formatNumber(latest?.rss_mb ?? 0, locale) })}
              {" · "}
              {t("health.fd", {
                used: formatNumber(latest?.open_fds ?? 0, locale),
                limit: formatNumber(latest?.fd_limit ?? 0, locale),
              })}
            </div>
            <div className="dsh-health__detail-line">
              {t("health.activeWorkers")} <strong>{latest?.active_workers ?? 0}</strong>
              {" · "}
              {t("health.sample")} <strong>{latest ? formatClock(latest.ts_ms, locale) : "—"}</strong>
            </div>
          </div>
          <div className="dsh-health__detail">
            <div className="dsh-health__detail-title">{t("health.upstream")}</div>
            <div className="dsh-health__detail-line">{upstreamUrl}</div>
            <div className="dsh-health__detail-line">
              P50 <strong>{Math.round(p50)} ms</strong> · P95 <strong>{Math.round(p95)} ms</strong>
              {" · 429 "}
              <strong>{formatNumber(count429, locale)}</strong>
              {" · "}
              <strong>{formatErrorRate(errorRate)}</strong>
            </div>
            <div className="dsh-health__detail-line" style={{ color: upstreamTone }}>{upstreamError}</div>
          </div>
          <div className="dsh-health__detail">
            <div className="dsh-health__detail-title">{t("health.workspaceConflicts")}</div>
            {conflicts.length === 0 ? (
              <div className="dsh-health__detail-line">{t("health.noSharedConflicts")}</div>
            ) : (
              conflicts.slice(0, 5).map((conflict) => {
                const severity = conflict.severity === "write_risk"
                  ? t("conflict.writeRisk")
                  : t("conflict.sharedCwd");
                const rowKey: TranslationKey = conflict.session_ids.length === 1
                  ? "health.conflictRow.one"
                  : "health.conflictRow.other";
                return (
                  <div className="dsh-health__conflict-row" data-severity={conflict.severity} key={conflict.workspace_key + conflict.severity}>
                    <Icon name={conflict.severity === "write_risk" ? "shield" : "layers"} size={11} />
                    <span>
                      {t(rowKey, {
                        severity,
                        cwd: conflict.cwd,
                        count: conflict.session_ids.length,
                      })}
                    </span>
                  </div>
                );
              })
            )}
            {sharedConflicts.length > 0 ? (
              <div className="dsh-health__detail-line">
                {t(
                  sharedConflicts.length === 1
                    ? "health.sharedReadOnlyGroups.one"
                    : "health.sharedReadOnlyGroups.other",
                  { count: sharedConflicts.length },
                )}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}

/** Memoised leaf: 1 Hz metrics ticks no longer reconcile unrelated parents. */
export const HealthStrip = memo(HealthStripComponent);
