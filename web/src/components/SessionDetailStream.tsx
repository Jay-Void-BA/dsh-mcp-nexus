import {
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
  SESSION_EVENT_KIND_LABELS,
  TOKENS,
  WORKER_STATUS_META,
  sessionContextUsed,
  sessionWorkerId,
  workerStatusColor,
  type ApprovalRequest,
  type Density,
  type SessionEvent,
  type TokenUsage,
  type WorkerSession,
} from "./types";

export interface SessionDetailStreamProps {
  session?: WorkerSession | null;
  events: readonly SessionEvent[];
  pendingApproval?: ApprovalRequest | null;
  density?: Density;
  readOnly?: boolean;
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

interface ToolPreview {
  truncated: boolean;
  head: string;
  tail: string;
  omission: string;
  totalLines: number;
  totalBytes: number;
  omittedLines: number;
  omittedBytes: number;
}

const STREAM_OVERSCAN = 8;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Esc must yield to text entry; IME confirmation also arrives as Escape. */
function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select";
}

function formatClock(ts: number): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleTimeString("en-GB", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatDuration(ms: number | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.floor((ms % 60_000) / 1_000)}s`;
}

function formatNumber(value: number | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return Math.round(value).toLocaleString("en-US");
}

function formatTokens(value: number | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return "—";
  if (value < 1_000) return String(Math.round(value));
  if (value < 1_000_000) return `${(value / 1_000).toFixed(1)}k`;
  return `${(value / 1_000_000).toFixed(2)}m`;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1_024) return `${Math.round(bytes)} B`;
  if (bytes < 1_048_576) return `${(bytes / 1_024).toFixed(1)} KB`;
  return `${(bytes / 1_048_576).toFixed(1)} MB`;
}

function byteLength(text: string): number {
  if (typeof TextEncoder === "undefined") return text.length;
  return new TextEncoder().encode(text).length;
}

function stringifyValue(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function formatJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? "null";
  } catch {
    return String(value);
  }
}

function eventText(event: SessionEvent): string {
  return event.text ?? event.content ?? "";
}

function buildToolPreview(text: string): ToolPreview {
  const totalBytes = byteLength(text);
  const totalLines = text.length === 0 ? 0 : text.split("\n").length;
  if (totalLines <= 20 && totalBytes <= 4_096) {
    return {
      truncated: false,
      head: text,
      tail: "",
      omission: "",
      totalLines,
      totalBytes,
      omittedLines: 0,
      omittedBytes: 0,
    };
  }

  const lines = text.split("\n");
  let head = lines.slice(0, 12).join("\n");
  let tail = lines.slice(-6).join("\n");
  if (byteLength(head) > 2_600) head = head.slice(0, 2_600);
  if (byteLength(tail) > 1_000) tail = tail.slice(-1_000);
  const omittedLines = Math.max(0, totalLines - 18);
  const omittedBytes = Math.max(0, totalBytes - byteLength(head) - byteLength(tail));
  const omission =
    omittedLines > 0
      ? `[Omitted ${omittedLines.toLocaleString("en-US")} lines / ${formatBytes(omittedBytes)}]`
      : `[Omitted ${formatBytes(omittedBytes)}]`;
  return {
    truncated: true,
    head,
    tail,
    omission,
    totalLines,
    totalBytes,
    omittedLines,
    omittedBytes,
  };
}

function toolText(event: SessionEvent): string {
  const parts: string[] = [];
  if (event.args !== undefined) parts.push(`args:\n${stringifyValue(event.args)}`);
  if (event.result !== undefined) parts.push(`result:\n${stringifyValue(event.result)}`);
  return parts.join("\n\n");
}

function toolStatusLabel(status: string | undefined): string {
  if (!status) return "Pending";
  const normalized = status.toLowerCase();
  if (normalized === "completed" || normalized === "success") return "Completed";
  if (normalized === "failed" || normalized === "error") return "Failed";
  if (normalized === "running" || normalized === "in_progress") return "Running";
  if (normalized === "pending" || normalized === "requested") return "Pending";
  return status;
}

function toolStatusTone(status: string | undefined): string {
  const label = toolStatusLabel(status);
  if (label === "Completed") return TOKENS.signalJade;
  if (label === "Failed") return TOKENS.signalRed;
  if (label === "Running") return TOKENS.signalTeal;
  return TOKENS.textMuted;
}

interface ToolEventBodyProps {
  event: SessionEvent;
  expanded: boolean;
  onToggle: () => void;
}

function ToolEventBody({ event, expanded, onToggle }: ToolEventBodyProps) {
  const text = toolText(event);
  const preview = buildToolPreview(text);
  const display = preview.truncated && !expanded
    ? `${preview.head}\n\n${preview.omission}\n\n${preview.tail}`
    : text;
  return (
    <div>
      <div className="dsn-stream__tool-head">
        <span className="dsn-stream__tool-name">{event.tool_name ?? "Tool update"}</span>
        <span className="dsn-stream__tool-status" style={{ "--dsn-tool-tone": toolStatusTone(event.tool_status) } as CSSProperties}>
          <ToolRunningIcon size={10} aria-hidden="true" />
          {toolStatusLabel(event.tool_status)}
        </span>
        {typeof event.duration_ms === "number" ? <span className="dsn-stream__tool-duration">{formatDuration(event.duration_ms)}</span> : null}
      </div>
      {text.length > 0 ? (
        <pre className="dsn-stream__code" aria-label={`${event.tool_name ?? "Tool"} arguments and result`}>
          {display}
        </pre>
      ) : (
        <div className="dsn-stream__tool-stats">No arguments or result captured.</div>
      )}
      {preview.truncated ? (
        <div className="dsn-stream__tool-toolbar">
          <span className="dsn-stream__tool-stats">
            {preview.totalLines.toLocaleString("en-US")} lines · {formatBytes(preview.totalBytes)} · preview shows 12 head + 6 tail lines
          </span>
          <button type="button" className="dsn-stream__expand" aria-expanded={expanded} onClick={onToggle}>
            {expanded ? <ChevronUpIcon size={10} aria-hidden="true" /> : <ChevronDownIcon size={10} aria-hidden="true" />}
            {expanded ? "Collapse output" : `Show full output (${formatBytes(preview.totalBytes)})`}
          </button>
        </div>
      ) : null}
    </div>
  );
}

function eventBaseKey(event: SessionEvent): string {
  if (event.id) return event.id;
  switch (event.kind) {
    case "agent_thought_chunk":
    case "agent_message_chunk":
      return `${event.kind}:${event.block_id ?? `seq:${event.seq_id}`}`;
    case "tool_call":
    case "tool_call_update":
      return `tool:${event.tool_call_id ?? `seq:${event.seq_id}`}`;
    default:
      return `${event.kind}:${event.seq_id}`;
  }
}

function mergeStreamEvents(events: readonly SessionEvent[]): SessionEvent[] {
  const merged: SessionEvent[] = [];
  const chunkIndex = new Map<string, number>();
  const toolIndex = new Map<string, number>();

  for (const event of events) {
    if (event.kind === "agent_thought_chunk" || event.kind === "agent_message_chunk") {
      const blockKey = `${event.kind}:${event.block_id ?? `seq:${event.seq_id}`}`;
      const index = chunkIndex.get(blockKey);
      const previous = index !== undefined ? merged[index] : undefined;
      if (previous && index !== undefined && previous.kind === event.kind) {
        if (event.kind === "agent_thought_chunk" && previous.kind === "agent_thought_chunk") {
          const content = eventText(previous) + eventText(event);
          merged[index] = {
            ...previous,
            text: content,
            content,
            seq_id: event.seq_id,
            ts_ms: event.ts_ms,
            char_count: content.length,
            duration_ms: event.duration_ms ?? previous.duration_ms,
          } as SessionEvent;
        } else if (event.kind === "agent_message_chunk" && previous.kind === "agent_message_chunk") {
          const content = eventText(previous) + eventText(event);
          merged[index] = {
            ...previous,
            text: content,
            content,
            seq_id: event.seq_id,
            ts_ms: event.ts_ms,
          } as SessionEvent;
        }
        continue;
      }
      chunkIndex.set(blockKey, merged.length);
      merged.push(event);
      continue;
    }

    if (event.kind === "tool_call" || event.kind === "tool_call_update") {
      if (!event.tool_call_id) {
        merged.push(event);
        continue;
      }
      const index = toolIndex.get(event.tool_call_id);
      const previous = index !== undefined ? merged[index] : undefined;
      if (previous && index !== undefined && (previous.kind === "tool_call" || previous.kind === "tool_call_update")) {
        merged[index] = {
          ...previous,
          seq_id: event.seq_id,
          ts_ms: event.ts_ms,
          tool_name: event.tool_name ?? previous.tool_name,
          tool_status: event.tool_status ?? previous.tool_status,
          args: event.args ?? previous.args,
          result: event.result ?? previous.result,
          duration_ms: event.duration_ms ?? previous.duration_ms,
        } as SessionEvent;
        continue;
      }
      toolIndex.set(event.tool_call_id, merged.length);
      merged.push(event);
      continue;
    }

    merged.push(event);
  }

  return merged;
}

function estimateHeight(event: SessionEvent, thoughtOpen: boolean, toolOpen: boolean, rawOpen: boolean): number {
  if (rawOpen) return 236;
  switch (event.kind) {
    case "user_prompt": {
      const lines = eventText(event).split("\n").length;
      return clamp(54 + lines * 18, 62, 280);
    }
    case "agent_thought_chunk":
      return thoughtOpen ? clamp(72 + eventText(event).length / 82 * 18, 140, 420) : 56;
    case "agent_message_chunk": {
      const lines = eventText(event).split("\n").length;
      return clamp(56 + lines * 20, 68, 460);
    }
    case "tool_call":
    case "tool_call_update": {
      const text = toolText(event);
      if (toolOpen || text.length < 1_200) return clamp(92 + text.split("\n").length * 17, 118, 420);
      return 166;
    }
    case "usage_update":
      return 58;
    case "permission_resolved":
      return 42;
    case "session_lifecycle":
      return 44;
    case "system_divider":
      return 34;
    default:
      return 64;
  }
}

function findFirstLayoutItem(items: readonly LayoutItem[], y: number): number {
  let low = 0;
  let high = items.length - 1;
  let result = items.length;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const item = items[mid];
    if (!item) break;
    if (item.offset + item.height >= y) {
      result = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  return result;
}

function findLastLayoutItem(items: readonly LayoutItem[], y: number): number {
  let low = 0;
  let high = items.length - 1;
  let result = -1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const item = items[mid];
    if (!item) break;
    if (item.offset <= y) {
      result = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return result;
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the legacy copy path.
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
  onCancelSession,
  batchSessions,
  onCancelBatch,
  onOpenApprovals,
  onResolveApproval,
  cancellingSessionIds = [],
  jumpToSeq = null,
  onJumpComplete,
  className,
  emptyMessage = "No events captured for this session yet.",
}: SessionDetailStreamProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const scrollRaf = useRef<number | null>(null);
  const heightsRef = useRef<Map<string, number>>(new Map());
  const previousCountRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(480);
  const [measureVersion, setMeasureVersion] = useState(0);
  const [tailLocked, setTailLocked] = useState(true);
  const [unreadCount, setUnreadCount] = useState(0);
  const [expandedThoughts, setExpandedThoughts] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedTools, setExpandedTools] = useState<ReadonlySet<string>>(() => new Set());
  const [rawOpen, setRawOpen] = useState<ReadonlySet<string>>(() => new Set());
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [batchDialogOpen, setBatchDialogOpen] = useState(false);
  const [approvalBusy, setApprovalBusy] = useState<"allow_once" | "reject_once" | null>(null);

  const cancellingIds = useMemo(() => new Set(cancellingSessionIds), [cancellingSessionIds]);
  const approvalLocked = pendingApproval ? cancellingIds.has(pendingApproval.session_id) : false;

  const mergedEvents = useMemo(() => mergeStreamEvents(events), [events]);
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
    };
  }, []);

  useLayoutEffect(() => {
    if (!tailLocked) return;
    const element = scrollRef.current;
    if (!element) return;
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

  useEffect(() => {
    if (jumpToSeq === null || jumpToSeq === undefined) return;
    const index = items.findIndex((item) => item.event.seq_id >= jumpToSeq);
    const element = scrollRef.current;
    if (element && index >= 0) {
      const target = layout[index];
      if (target) {
        setTailLocked(false);
        element.scrollTop = Math.max(0, target.offset - 8);
        setScrollTop(element.scrollTop);
      }
    }
    onJumpComplete?.();
  }, [jumpToSeq, items, layout, onJumpComplete]);

  useEffect(() => {
    if (!confirmingCancel) return;
    const timer = window.setTimeout(() => setConfirmingCancel(false), 3_000);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (isEditableTarget(document.activeElement)) return;
      if (event.key === "Escape") setConfirmingCancel(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [confirmingCancel]);

  const visibleKeySignature = visibleItems.map((item) => item.measureKey).join("|");
  useEffect(() => {
    const root = scrollRef.current;
    if (!root || typeof ResizeObserver === "undefined") return;
    const nodes = root.querySelectorAll<HTMLElement>("[data-measure-key]");
    if (nodes.length === 0) return;
    const observer = new ResizeObserver((entries) => {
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
    nodes.forEach((node) => observer.observe(node));
    return () => observer.disconnect();
  }, [visibleKeySignature]);

  const handleScroll = (event: UIEvent<HTMLDivElement>) => {
    const element = event.currentTarget;
    if (scrollRaf.current !== null) return;
    scrollRaf.current = requestAnimationFrame(() => {
      scrollRaf.current = null;
      setScrollTop(element.scrollTop);
      const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
      if (distance <= 24) {
        setTailLocked(true);
        setUnreadCount(0);
      } else {
        setTailLocked(false);
      }
    });
  };

  const resumeTail = () => {
    setTailLocked(true);
    setUnreadCount(0);
    const element = scrollRef.current;
    if (element) {
      element.scrollTop = element.scrollHeight;
      setScrollTop(element.scrollTop);
    }
  };

  const toggleSetValue = (
    setter: (updater: (current: ReadonlySet<string>) => ReadonlySet<string>) => void,
    key: string,
  ) => {
    setter((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const copyEventRaw = async (key: string, event: SessionEvent) => {
    const ok = await copyText(formatJson(event.raw ?? event));
    if (!ok) return;
    setCopiedKey(key);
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
  const sessionStatus = session?.status;
  const sessionStatusMeta = sessionStatus ? WORKER_STATUS_META[sessionStatus] : undefined;
  const batchSessionsForDialog = batchSessions ?? (session ? [session] : []);

  return (
    <section
      className={`dsn-stream${className ? ` ${className}` : ""}`}
      aria-label={session ? `Session communication stream for ${sessionWorkerId(session)}` : "Session communication stream"}
      data-density={density}
    >
      <style>{`
        .dsn-stream { display: flex; flex-direction: column; height: 100%; min-height: 0; background: var(--bg-surface, #111720); color: var(--text-primary, #E6EDF5); font-family: var(--font-sans, "IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans CJK SC", sans-serif); position: relative; }
        .dsn-stream * { box-sizing: border-box; }
        .dsn-stream__header { flex: 0 0 auto; display: flex; align-items: flex-start; gap: var(--space-3, 12px); padding: var(--space-2, 8px) var(--space-3, 12px); border-bottom: 1px solid var(--border-default, #2D3B4E); background: var(--bg-surface, #111720); }
        .dsn-stream__head-main { min-width: 0; flex: 1 1 auto; display: flex; flex-direction: column; gap: 3px; }
        .dsn-stream__head-line { display: flex; align-items: center; gap: 7px; min-width: 0; flex-wrap: wrap; }
        .dsn-stream__worker { font-family: var(--font-mono, ui-monospace, monospace); font-size: var(--text-base, 0.875rem); font-weight: 700; color: var(--text-primary, #E6EDF5); }
        .dsn-stream__status { display: inline-flex; align-items: center; gap: 4px; color: var(--dsn-status-color, #9FB0C4); font-size: var(--text-xs, 0.75rem); font-weight: 600; }
        .dsn-stream__tag { display: inline-flex; align-items: center; gap: 3px; padding: 0 4px; border: 1px solid var(--border-subtle, #1F2A37); border-radius: var(--radius-xs, 2px); color: var(--text-muted, #8A9DB2); font-size: 10px; line-height: 16px; }
        .dsn-stream__tag--batch { color: var(--signal-cyan-text, #7DD3FC); border-color: var(--signal-cyan-tint, #0C2538); background: var(--signal-cyan-tint, #0C2538); }
        .dsn-stream__head-meta { display: flex; align-items: center; gap: 7px; color: var(--text-muted, #8A9DB2); font-family: var(--font-mono, ui-monospace, monospace); font-size: 10px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .dsn-stream__head-actions { display: flex; align-items: center; gap: 6px; flex: 0 0 auto; }
        .dsn-stream__action {
          display: inline-flex; align-items: center; justify-content: center; gap: 4px;
          min-height: 26px; padding: 0 8px;
          border: 1px solid var(--border-control, #5A718F);
          border-radius: var(--radius-sm, 4px);
          background: transparent; color: var(--text-secondary, #9FB0C4);
          font: inherit; font-size: var(--text-xs, 0.75rem); cursor: pointer;
          transition: background var(--dur-fast, 140ms) ease, border-color var(--dur-fast, 140ms) ease, color var(--dur-fast, 140ms) ease;
        }
        .dsn-stream__action:hover { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
        .dsn-stream__action--danger { border-color: var(--signal-red, #F87171); color: var(--signal-red-text, #FCA5A5); }
        .dsn-stream__action--danger:hover { background: var(--signal-red-tint, #3B1219); color: var(--signal-red-text, #FCA5A5); }
        .dsn-stream__action--confirm { background: var(--action-danger-bg, #B91C1C); border-color: var(--action-danger-bg, #B91C1C); color: var(--text-primary, #FFFFFF); }
        .dsn-stream__action:disabled { opacity: 0.58; cursor: not-allowed; }
        .dsn-stream__action:focus-visible, .dsn-stream__raw-button:focus-visible, .dsn-stream__thought-toggle:focus-visible, .dsn-stream__expand:focus-visible, .dsn-stream__tail-pill:focus-visible { outline: var(--focus-ring-width, 2px) solid var(--focus-ring, #38BDF8); outline-offset: var(--focus-ring-offset, 2px); }
        .dsn-stream__context { width: 154px; display: flex; flex-direction: column; gap: 3px; flex: 0 0 auto; }
        .dsn-stream__context-bar { height: 4px; border-radius: 1px; background: var(--bg-surface-inset, #080C10); overflow: hidden; }
        .dsn-stream__context-fill { height: 100%; border-radius: 1px; background: var(--dsn-context-tone, #38BDF8); }
        .dsn-stream__context-text { color: var(--text-muted, #8A9DB2); font-family: var(--font-mono, ui-monospace, monospace); font-size: 9px; font-variant-numeric: tabular-nums; white-space: nowrap; }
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
        .dsn-stream__approval-meta { color: var(--text-secondary, #9FB0C4); font-family: var(--font-mono, ui-monospace, monospace); font-size: 10px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .dsn-stream__approval-locked { display: inline-flex; align-items: center; gap: 3px; color: var(--signal-amber, #FBBF24); font-size: 10px; line-height: 1.4; }
        .dsn-stream__approval-actions { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; flex: 0 0 auto; }
        .dsn-stream__approval-button { min-height: 25px; padding: 0 7px; font-size: 10px; display: inline-flex; align-items: center; gap: 3px; }
        .dsn-stream__approval-button--allow { background: var(--action-approve-bg, #047857); border-color: var(--action-approve-bg, #047857); color: var(--text-primary, #FFFFFF); }
        .dsn-stream__approval-button--allow:hover { background: var(--action-approve-hover, #059669); }
        .dsn-stream__approval-button--reject { border-color: var(--signal-red, #F87171); color: var(--signal-red-text, #FCA5A5); }
        .dsn-stream__spacer { position: relative; width: 100%; }
        .dsn-stream__event { position: absolute; left: 0; right: 0; padding: 7px var(--space-3, 12px) 8px; border-bottom: 1px solid var(--border-subtle, #1F2A37); background: var(--bg-surface, #111720); overflow: hidden; }
        .dsn-stream__event:hover { background: color-mix(in srgb, var(--bg-surface, #111720) 92%, var(--bg-hover, #1D2836)); }
        .dsn-stream__event-head { display: flex; align-items: center; gap: 7px; min-width: 0; margin-bottom: 4px; }
        .dsn-stream__event-label { display: inline-flex; align-items: center; gap: 4px; font-size: 10px; font-weight: 600; color: var(--text-secondary, #9FB0C4); white-space: nowrap; }
        .dsn-stream__event-seq { color: var(--text-muted, #8A9DB2); font-family: var(--font-mono, ui-monospace, monospace); font-size: 9px; font-variant-numeric: tabular-nums; white-space: nowrap; }
        .dsn-stream__event-spacer { flex: 1 1 auto; }
        .dsn-stream__raw-button { display: inline-flex; align-items: center; gap: 3px; min-height: 19px; padding: 0 5px; border: 1px solid var(--border-subtle, #1F2A37); border-radius: var(--radius-xs, 2px); background: transparent; color: var(--text-muted, #8A9DB2); font: inherit; font-family: var(--font-mono, ui-monospace, monospace); font-size: 9px; cursor: pointer; }
        .dsn-stream__raw-button:hover, .dsn-stream__raw-button[aria-expanded="true"] { border-color: var(--border-control, #5A718F); color: var(--text-primary, #E6EDF5); background: var(--bg-surface-inset, #080C10); }
        .dsn-stream__raw { margin-top: 6px; border: 1px solid var(--border-default, #2D3B4E); border-radius: var(--radius-sm, 4px); background: var(--bg-surface-inset, #080C10); overflow: hidden; }
        .dsn-stream__raw-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 3px 6px; border-bottom: 1px solid var(--border-subtle, #1F2A37); color: var(--text-muted, #8A9DB2); font-size: 9px; font-family: var(--font-mono, ui-monospace, monospace); }
        .dsn-stream__raw-copy { display: inline-flex; align-items: center; gap: 3px; border: 0; background: transparent; color: var(--text-muted, #8A9DB2); font: inherit; font-size: 9px; cursor: pointer; padding: 1px 3px; border-radius: var(--radius-xs, 2px); }
        .dsn-stream__raw-copy:hover { color: var(--text-primary, #E6EDF5); background: var(--bg-hover, #1D2836); }
        .dsn-stream__raw pre { margin: 0; padding: 7px; max-height: 210px; overflow: auto; color: var(--text-secondary, #9FB0C4); font-family: var(--font-mono, ui-monospace, monospace); font-size: 10px; line-height: 1.45; white-space: pre-wrap; overflow-wrap: anywhere; }
        .dsn-stream__thought-toggle { display: flex; align-items: center; gap: 6px; max-width: 100%; min-height: 24px; padding: 0; border: 0; background: transparent; color: var(--text-secondary, #9FB0C4); font: inherit; font-size: var(--text-xs, 0.75rem); cursor: pointer; text-align: left; }
        .dsn-stream__thought-toggle:hover { color: var(--text-primary, #E6EDF5); }
        .dsn-stream__thought-summary { color: var(--text-muted, #8A9DB2); font-family: var(--font-mono, ui-monospace, monospace); font-size: 10px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .dsn-stream__thought-body { margin-top: 5px; padding: 6px 8px; border-left: 2px solid var(--signal-cyan-tint, #0C2538); background: var(--bg-surface-inset, #080C10); color: var(--text-secondary, #9FB0C4); font-family: var(--font-mono, ui-monospace, monospace); font-size: 11px; line-height: 1.48; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 360px; overflow: auto; }
        .dsn-stream__message { max-width: var(--measure-prose, 72ch); color: var(--text-primary, #E6EDF5); font-size: var(--stream-font-size, 0.875rem); line-height: var(--leading-normal, 1.55); white-space: pre-wrap; overflow-wrap: anywhere; }
        .dsn-stream__prompt { max-width: var(--measure-prose, 72ch); padding: 5px 8px; border-left: 2px solid var(--signal-cyan, #38BDF8); background: var(--bg-surface-inset, #080C10); color: var(--text-secondary, #9FB0C4); font-family: var(--font-mono, ui-monospace, monospace); font-size: 11px; line-height: 1.48; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 260px; overflow: auto; }
        .dsn-stream__tool-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-bottom: 4px; }
        .dsn-stream__tool-name { color: var(--signal-teal, #2DD4BF); font-family: var(--font-mono, ui-monospace, monospace); font-size: var(--text-xs, 0.75rem); font-weight: 600; }
        .dsn-stream__tool-status { display: inline-flex; align-items: center; gap: 3px; font-size: 10px; color: var(--dsn-tool-tone, #9FB0C4); }
        .dsn-stream__tool-duration { color: var(--text-muted, #8A9DB2); font-family: var(--font-mono, ui-monospace, monospace); font-size: 9px; }
        .dsn-stream__tool-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 4px; }
        .dsn-stream__tool-stats { color: var(--text-muted, #8A9DB2); font-family: var(--font-mono, ui-monospace, monospace); font-size: 9px; }
        .dsn-stream__expand { display: inline-flex; align-items: center; gap: 3px; min-height: 20px; padding: 0 5px; border: 1px solid var(--border-subtle, #1F2A37); border-radius: var(--radius-xs, 2px); background: transparent; color: var(--text-muted, #8A9DB2); font: inherit; font-size: 9px; cursor: pointer; }
        .dsn-stream__expand:hover { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
        .dsn-stream__code { margin: 0; padding: 6px 7px; background: var(--bg-surface-inset, #080C10); border: 1px solid var(--border-subtle, #1F2A37); border-radius: var(--radius-sm, 4px); color: var(--text-secondary, #9FB0C4); font-family: var(--font-mono, ui-monospace, monospace); font-size: 10px; line-height: 1.45; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 340px; overflow: auto; }
        .dsn-stream__omission { color: var(--signal-amber, #FBBF24); }
        .dsn-stream__usage { display: flex; flex-direction: column; gap: 4px; }
        .dsn-stream__usage-line { display: flex; align-items: center; gap: 6px; color: var(--text-muted, #8A9DB2); font-family: var(--font-mono, ui-monospace, monospace); font-size: 10px; }
        .dsn-stream__usage-bar { height: 3px; border-radius: 1px; background: var(--bg-surface-inset, #080C10); overflow: hidden; max-width: var(--measure-prose, 72ch); }
        .dsn-stream__usage-fill { height: 100%; background: var(--dsn-usage-tone, #38BDF8); }
        .dsn-stream__audit { display: flex; align-items: center; gap: 5px; color: var(--text-secondary, #9FB0C4); font-size: var(--text-xs, 0.75rem); }
        .dsn-stream__audit--cancelled { color: var(--text-muted, #8A9DB2); }
        .dsn-stream__divider { display: flex; align-items: center; gap: 9px; color: var(--text-muted, #8A9DB2); font-family: var(--font-mono, ui-monospace, monospace); font-size: 9px; }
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
          font-family: var(--font-sans, "IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans CJK SC", sans-serif);
        }
        .dsn-batch-dialog::backdrop { background: var(--bg-backdrop, rgba(8, 12, 16, 0.72)); }
        .dsn-batch-dialog__head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; padding: 12px 14px; border-bottom: 1px solid var(--border-default, #2D3B4E); }
        .dsn-batch-dialog__title { margin: 0; font-size: var(--text-md, 1rem); font-weight: 600; }
        .dsn-batch-dialog__subtitle { margin: 4px 0 0; color: var(--text-muted, #8A9DB2); font-size: var(--text-xs, 0.75rem); line-height: 1.5; }
        .dsn-batch-dialog__close { display: inline-flex; justify-content: center; align-items: center; width: 28px; height: 28px; padding: 0; border: 1px solid transparent; border-radius: var(--radius-sm, 4px); background: transparent; color: var(--text-muted, #8A9DB2); cursor: pointer; }
        .dsn-batch-dialog__close:hover { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
        .dsn-batch-dialog__list { margin: 0; padding: 6px 14px; list-style: none; max-height: 320px; overflow: auto; }
        .dsn-batch-dialog__item { display: grid; grid-template-columns: 86px minmax(0, 1fr) 112px; gap: 8px; align-items: center; padding: 5px 0; border-bottom: 1px solid var(--border-subtle, #1F2A37); font-family: var(--font-mono, ui-monospace, monospace); font-size: 10px; }
        .dsn-batch-dialog__item:last-child { border-bottom: 0; }
        .dsn-batch-dialog__worker { color: var(--text-primary, #E6EDF5); font-weight: 600; }
        .dsn-batch-dialog__cwd { color: var(--text-muted, #8A9DB2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .dsn-batch-dialog__status { display: inline-flex; align-items: center; gap: 4px; color: var(--text-secondary, #9FB0C4); font-family: var(--font-sans, "IBM Plex Sans", sans-serif); }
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
        @media (prefers-reduced-motion: reduce) {
          .dsn-stream__spinner { animation: none !important; }
          .dsn-stream__action, .dsn-stream__tail-pill { transition: none !important; }
        }
      `}</style>

      {session ? (
        <header className="dsn-stream__header">
          <div className="dsn-stream__head-main">
            <div className="dsn-stream__head-line">
              <span className="dsn-stream__worker">{sessionWorkerId(session)}</span>
              {sessionStatus && sessionStatusMeta ? (
                <span className="dsn-stream__status" style={{ "--dsn-status-color": workerStatusColor(sessionStatus) } as CSSProperties}>
                  <WorkerStatusIcon status={sessionStatus} size={14} aria-hidden="true" />
                  {sessionStatusMeta.label}
                </span>
              ) : null}
              {session.mode === "batch" ? (
                <span className="dsn-stream__tag dsn-stream__tag--batch">
                  <BatchIcon size={10} aria-hidden="true" />
                  {session.batch_id ?? "Batch"}
                </span>
              ) : (
                <span className="dsn-stream__tag">Sync</span>
              )}
              {session.worktree_branch ? <span className="dsn-stream__tag">wt:{session.worktree_branch}</span> : null}
            </div>
            <div className="dsn-stream__head-meta">
              <span title={session.cwd}>{session.cwd}</span>
              {session.model ? <span>{session.model}</span> : null}
              <span>{session.session_id}</span>
            </div>
          </div>
          <div className="dsn-stream__context" aria-label="Session context window">
            <div className="dsn-stream__context-bar" role="img" aria-label={contextLimit > 0 ? `Context window ${formatNumber(contextUsed)} of ${formatNumber(contextLimit)} tokens, ${contextPercent.toFixed(1)} percent` : "Context window unavailable"}>
              <span className="dsn-stream__context-fill" style={{ width: `${contextPercent}%`, "--dsn-context-tone": contextTone(contextPercent) } as CSSProperties} />
            </div>
            <span className="dsn-stream__context-text">
              {contextLimit > 0 ? `${formatTokens(contextUsed)} / ${formatTokens(contextLimit)} · ${contextPercent.toFixed(1)}%` : "context n/a"}
            </span>
          </div>
          {!readOnly ? (
            <div className="dsn-stream__head-actions">
              {session.batch_id && onCancelBatch ? (
                <button type="button" className="dsn-stream__action" onClick={() => setBatchDialogOpen(true)}>
                  <BatchIcon size={12} aria-hidden="true" />
                  Cancel batch
                </button>
              ) : null}
              {onCancelSession ? (
                <button
                  type="button"
                  className={`dsn-stream__action${confirmingCancel ? " dsn-stream__action--confirm" : " dsn-stream__action--danger"}`}
                  onClick={() => { void handleCancelSession(); }}
                  disabled={cancelBusy}
                  aria-label={confirmingCancel ? "Confirm cancel. Press Escape to keep running." : `Cancel ${sessionWorkerId(session)}`}
                  title={confirmingCancel ? "Press Escape to keep running" : "Cancel this session"}
                >
                  {cancelBusy ? <SpinnerIcon size={12} className="dsn-stream__spinner" aria-hidden="true" /> : <CloseIcon size={12} aria-hidden="true" />}
                  {cancelBusy ? "Cancelling..." : confirmingCancel ? "Confirm cancel? (3s)" : "Cancel"}
                </button>
              ) : null}
            </div>
          ) : null}
        </header>
      ) : null}

      <div
        className="dsn-stream__scroll"
        ref={scrollRef}
        onScroll={handleScroll}
        role="log"
        aria-live="off"
        aria-label="Session event stream"
        tabIndex={0}
      >
        {pendingApproval ? (
          <div
            className="dsn-stream__approval-banner"
            role="region"
            aria-label={
              approvalLocked
                ? "Pending approval for this session, locked while the session is cancelling"
                : "Pending approval for this session"
            }
          >
            <span className="dsn-stream__approval-icon"><AwaitingApprovalIcon size={17} aria-hidden="true" /></span>
            <div className="dsn-stream__approval-body">
              <span className="dsn-stream__approval-title">
                Needs approval · {pendingApproval.tool_name}
              </span>
              <span className="dsn-stream__approval-meta" title={pendingApproval.summary ?? pendingApproval.args_summary ?? ""}>
                {pendingApproval.summary ?? pendingApproval.args_summary ?? "Permission request awaiting review"}
                {" · "}
                {pendingApproval.cwd}
                {pendingApproval.workspace_conflict ? " · shared cwd write risk" : ""}
              </span>
              {approvalLocked ? (
                <span className="dsn-stream__approval-locked" role="note">
                  <LockIcon size={10} aria-hidden="true" />
                  Session is cancelling; approvals are locked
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
                    aria-label={approvalLocked ? "Session is cancelling; approvals are locked (allow once disabled)" : undefined}
                  >
                    {approvalBusy === "allow_once" ? <SpinnerIcon size={11} className="dsn-stream__spinner" aria-hidden="true" /> : <ApproveIcon size={11} aria-hidden="true" />}
                    Allow once
                  </button>
                  <button
                    type="button"
                    className="dsn-stream__action dsn-stream__approval-button dsn-stream__approval-button--reject"
                    onClick={() => { void handleBannerApproval("reject_once"); }}
                    disabled={approvalBusy !== null || approvalLocked}
                    aria-label={approvalLocked ? "Session is cancelling; approvals are locked (reject once disabled)" : undefined}
                  >
                    {approvalBusy === "reject_once" ? <SpinnerIcon size={11} className="dsn-stream__spinner" aria-hidden="true" /> : <RejectIcon size={11} aria-hidden="true" />}
                    Reject once
                  </button>
                </>
              ) : null}
              {onOpenApprovals ? (
                <button type="button" className="dsn-stream__action dsn-stream__approval-button" onClick={() => onOpenApprovals(pendingApproval.request_id)}>
                  Open queue
                </button>
              ) : null}
            </span>
          </div>
        ) : null}

        <div className="dsn-stream__spacer" style={{ height: Math.max(totalHeight, viewportHeight) }}>
          {visibleItems.map((item) => {
            const event = item.event;
            const key = item.key;
            const rawIsOpen = rawOpen.has(key);
            const rawId = `dsn-raw-${key.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
            const eventLabel = SESSION_EVENT_KIND_LABELS[event.kind];
            const isThought = event.kind === "agent_thought_chunk";
            const isTool = event.kind === "tool_call" || event.kind === "tool_call_update";
            const isThoughtOpen = isThought && expandedThoughts.has(key);
            const isToolOpen = isTool && expandedTools.has(key);
            const eventUsage = event.usage ?? {};
            return (
              <div
                key={key}
                className="dsn-stream__event"
                style={{ top: item.offset, height: item.measured ? "auto" : item.height }}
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
                  <span className="dsn-stream__event-seq">seq #{event.seq_id} · {formatClock(event.ts_ms)}</span>
                  <span className="dsn-stream__event-spacer" />
                  <button
                    type="button"
                    className="dsn-stream__raw-button"
                    aria-expanded={rawIsOpen}
                    aria-controls={rawId}
                    onClick={() => toggleSetValue(setRawOpen, key)}
                    title="Toggle raw JSON payload"
                  >
                    <CodeIcon size={10} aria-hidden="true" />
                    Raw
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
                      <span>Thinking</span>
                      <span className="dsn-stream__thought-summary">
                        {isThoughtOpen
                          ? `${formatNumber(eventText(event).length)} chars · ${formatDuration(event.duration_ms)}`
                          : `${formatNumber(event.char_count ?? eventText(event).length)} chars · ${formatDuration(event.duration_ms)} · ${(event.summary ?? eventText(event)).slice(0, 96)}${eventText(event).length > 96 ? "..." : ""}`}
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
                    event={event}
                    expanded={isToolOpen}
                    onToggle={() => toggleSetValue(setExpandedTools, key)}
                  />
                ) : null}

                {event.kind === "usage_update" ? (
                  <div className="dsn-stream__usage">
                    <div className="dsn-stream__usage-line">
                      <MemoryIcon size={11} aria-hidden="true" />
                      <span>
                        {formatNumber(eventUsage.context_tokens ?? (session ? sessionContextUsed(session) : undefined))} ctx · +{formatNumber(eventUsage.output_tokens ?? 0)} out · {eventUsage.context_limit ? `${(((eventUsage.context_tokens ?? 0) / eventUsage.context_limit) * 100).toFixed(1)}%` : "usage"}
                      </span>
                    </div>
                    <div className="dsn-stream__usage-bar" role="img" aria-label="Context usage">
                      <span
                        className="dsn-stream__usage-fill"
                        style={{
                          width: `${eventUsage.context_limit && eventUsage.context_limit > 0 ? clamp(((eventUsage.context_tokens ?? 0) / eventUsage.context_limit) * 100, 0, 100) : 0}%`,
                          "--dsn-usage-tone": usageTone(eventUsage, session),
                        } as CSSProperties}
                      />
                    </div>
                  </div>
                ) : null}

                {event.kind === "permission_audit" || event.kind === "permission_resolved" ? (
                  <div className={`dsn-stream__audit${event.decision === "expired_cancelled" ? " dsn-stream__audit--cancelled" : ""}`}>
                    {event.decision === "expired_cancelled" ? <InfoIcon size={12} aria-hidden="true" /> : event.decision === "reject_once" ? <RejectIcon size={12} aria-hidden="true" /> : event.decision ? <ApproveIcon size={12} aria-hidden="true" /> : <ShieldIcon size={12} aria-hidden="true" />}
                    <span>
                      {event.decision
                        ? `Approval ${event.decision === "allow_once" ? "allowed once" : event.decision === "reject_once" ? "rejected once" : event.decision === "policy_allow" ? "allowed by policy" : "expired because the session was cancelled"}${event.resolved_by ? ` · resolved by ${event.resolved_by}` : ""}`
                        : eventText(event) || "Permission decision recorded"}
                    </span>
                  </div>
                ) : null}

                {event.kind === "session_lifecycle" && event.status ? (
                  <div className="dsn-stream__audit">
                    <WorkerStatusIcon status={event.status} size={12} aria-hidden="true" />
                    <span>Session {WORKER_STATUS_META[event.status].label.toLowerCase()}{event.reason ? ` · ${event.reason}` : ""}</span>
                  </div>
                ) : null}

                {event.kind === "system_divider" ? (
                  <div className={`dsn-stream__divider${event.tone === "warning" ? " dsn-stream__divider--warning" : event.tone === "success" ? " dsn-stream__divider--success" : ""}`}>
                    {event.text}
                  </div>
                ) : null}

                {rawIsOpen ? (
                  <div className="dsn-stream__raw" id={rawId}>
                    <div className="dsn-stream__raw-head">
                      <span>Raw payload · {event.kind}</span>
                      <button type="button" className="dsn-stream__raw-copy" onClick={() => { void copyEventRaw(key, event); }}>
                        {copiedKey === key ? <CopiedIcon size={10} aria-hidden="true" /> : <CopyIcon size={10} aria-hidden="true" />}
                        {copiedKey === key ? "Copied" : "Copy JSON"}
                      </button>
                    </div>
                    <pre>{formatJson(event.raw ?? event)}</pre>
                  </div>
                ) : null}
              </div>
            );
          })}
          {layout.length === 0 ? <div className="dsn-stream__empty">{emptyMessage}</div> : null}
        </div>

      </div>

      {!tailLocked ? (
        <button type="button" className="dsn-stream__tail-pill" onClick={resumeTail}>
          <ArrowDownCircleIcon size={14} aria-hidden="true" />
          Resume live tail{unreadCount > 0 ? ` (${unreadCount} new)` : ""}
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
    font-family: var(--font-sans, "IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans CJK SC", sans-serif);
  }
  .dsn-batch-dialog::backdrop { background: var(--bg-backdrop, rgba(8, 12, 16, 0.72)); }
  .dsn-batch-dialog__head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; padding: 12px 14px; border-bottom: 1px solid var(--border-default, #2D3B4E); }
  .dsn-batch-dialog__title { margin: 0; font-size: var(--text-md, 1rem); font-weight: 600; }
  .dsn-batch-dialog__subtitle { margin: 4px 0 0; color: var(--text-muted, #8A9DB2); font-size: var(--text-xs, 0.75rem); line-height: 1.5; }
  .dsn-batch-dialog__close { display: inline-flex; justify-content: center; align-items: center; width: 28px; height: 28px; padding: 0; border: 1px solid transparent; border-radius: var(--radius-sm, 4px); background: transparent; color: var(--text-muted, #8A9DB2); cursor: pointer; }
  .dsn-batch-dialog__close:hover { background: var(--bg-hover, #1D2836); color: var(--text-primary, #E6EDF5); }
  .dsn-batch-dialog__list { margin: 0; padding: 6px 14px; list-style: none; max-height: 320px; overflow: auto; }
  .dsn-batch-dialog__item { display: grid; grid-template-columns: 86px minmax(0, 1fr) 112px; gap: 8px; align-items: center; padding: 5px 0; border-bottom: 1px solid var(--border-subtle, #1F2A37); font-family: var(--font-mono, ui-monospace, monospace); font-size: 10px; }
  .dsn-batch-dialog__item:last-child { border-bottom: 0; }
  .dsn-batch-dialog__worker { color: var(--text-primary, #E6EDF5); font-weight: 600; }
  .dsn-batch-dialog__cwd { color: var(--text-muted, #8A9DB2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .dsn-batch-dialog__status { display: inline-flex; align-items: center; gap: 4px; color: var(--text-secondary, #9FB0C4); font-family: var(--font-sans, "IBM Plex Sans", sans-serif); }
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
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const titleId = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) {
        dialog.showModal();
        window.requestAnimationFrame(() => closeButtonRef.current?.focus());
      }
      setError(null);
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  const confirm = async () => {
    if (busy || sessions.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirm(
        batchId,
        sessions.map((item) => item.session_id),
      );
      onClose();
    } catch {
      setError("Batch cancel failed. Review the worker states and retry.");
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
          <h2 className="dsn-batch-dialog__title" id={titleId}>Cancel batch {batchId || "unknown"}?</h2>
          <p className="dsn-batch-dialog__subtitle">
            {sessions.length} affected session{sessions.length === 1 ? "" : "s"} will receive SIGTERM, then SIGKILL if they do not exit. Pending approvals for these sessions expire automatically.
          </p>
        </div>
        <button ref={closeButtonRef} type="button" className="dsn-batch-dialog__close" onClick={onClose} aria-label="Close batch cancel dialog">
          <CloseIcon size={15} aria-hidden="true" />
        </button>
      </div>
      <ul className="dsn-batch-dialog__list" aria-label="Affected sessions">
        {sessions.map((item) => (
          <li className="dsn-batch-dialog__item" key={item.session_id}>
            <span className="dsn-batch-dialog__worker">{sessionWorkerId(item)}</span>
            <span className="dsn-batch-dialog__cwd" title={item.cwd}>{item.cwd}</span>
            <span className="dsn-batch-dialog__status">
              <WorkerStatusIcon status={item.status} size={11} aria-hidden="true" />
              {WORKER_STATUS_META[item.status].label}
            </span>
          </li>
        ))}
      </ul>
      {error ? <div className="dsn-batch-dialog__error" role="alert">{error}</div> : null}
      <div className="dsn-batch-dialog__foot">
        <button type="button" className="dsn-batch-dialog__button" onClick={onClose} disabled={busy}>Keep running</button>
        <button type="button" className="dsn-batch-dialog__button dsn-batch-dialog__button--danger" onClick={() => { void confirm(); }} disabled={busy || sessions.length === 0}>
          {busy ? <SpinnerIcon size={12} className="dsn-stream__spinner" aria-hidden="true" /> : null}
          {busy ? "Cancelling..." : `Cancel ${sessions.length} session${sessions.length === 1 ? "" : "s"}`}
        </button>
      </div>
      </dialog>
    </>
  );
}
