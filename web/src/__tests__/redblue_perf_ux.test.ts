import { describe, it, expect } from "vitest";
import {
  mergeIncoming,
  trimEventCache,
  trimGlobalEventCache,
  estimateEventBytes,
  MAX_CACHED_EVENTS_PER_SESSION,
  MAX_CACHED_TEXT_BYTES,
  MAX_GLOBAL_CACHED_EVENTS,
  MAX_GLOBAL_CACHED_TEXT_BYTES,
} from "../storeLogic";
import {
  buildStreamEvents,
  mergeStreamEvents,
} from "../components/streamModel";
import {
  buildTree,
  flattenNavigableSessionIds,
  nextNavigableSessionId,
} from "../components/treeModel";
import { en } from "../i18n/en";
import { zhCN } from "../i18n/zh-CN";
import rawIndexHtml from "../../index.html?raw";
import rawApp from "../App.tsx?raw";
import rawSwimlanes from "../components/TopologySwimlanes.tsx?raw";
import rawHealthStrip from "../components/HealthStrip.tsx?raw";
import rawGlobalCss from "../styles/global.css?raw";

type ConsoleEvent = Parameters<typeof mergeIncoming>[0][number];
type SessionEvent = Parameters<typeof mergeStreamEvents>[0][number];
type WorkerSession = Parameters<typeof buildTree>[0]["sessions"][number];
type BatchSummary = NonNullable<Parameters<typeof buildTree>[0]["batches"]>[number];

function makeSessionUpdate(
  seqId: number,
  sessionId: string,
  kind: "agent_thought_chunk" | "agent_message_chunk",
  blockId: string,
  delta: string,
): ConsoleEvent {
  return {
    seq_id: seqId,
    ts_ms: 1_000_000 + seqId,
    type: "session_update",
    session_id: sessionId,
    batch_id: null,
    payload: {
      kind,
      turn_id: "turn-1",
      block_id: blockId,
      delta,
      content: null,
    },
  } as unknown as ConsoleEvent;
}

function makeStreamChunk(
  seqId: number,
  kind: "agent_thought_chunk" | "agent_message_chunk",
  blockId: string,
  text: string,
): SessionEvent {
  return {
    id: `event-${kind}-${seqId}`,
    seq_id: seqId,
    ts_ms: 1_000 + seqId,
    kind,
    block_id: blockId,
    text,
  } as unknown as SessionEvent;
}

function makeWorkerSession(
  overrides: Partial<WorkerSession> & { session_id: string },
): WorkerSession {
  const base: WorkerSession = {
    session_id: overrides.session_id,
    batch_id: null,
    label: null,
    status: "thinking",
    mode: "sync",
    cwd: "/tmp/workspace",
    workspace_key: "ws",
    worktree_path: null,
    worktree_branch: null,
    provider: "provider",
    model: "model",
    queue_rank: null,
    started_at_ms: 100,
    updated_at_ms: 100,
    ended_at_ms: null,
    duration_ms: 0,
    prompt_preview: "prompt",
    last_summary: "",
    last_thought_preview: null,
    stop_reason: null,
    truncated_incomplete: false,
    continuation_rounds: 0,
    auto_continue_rounds: 0,
    auto_continue_active: false,
    thought_chars: 0,
    message_chars: 0,
    auth_enabled: false,
    active_tool: null,
    active_turn_id: null,
    tool_call_count: 0,
    context_tokens: 0,
    context_limit: 0,
    output_tokens: 0,
    exit_reason: null,
    error_code: null,
    error_message: null,
    stderr_tail: null,
    cancelling: false,
    pending_approval_count: 0,
    pid: null,
  };
  return { ...base, ...overrides };
}

function makeBatchSummary(
  batchId: string,
  sessionIds: string[],
  createdAtMs: number,
): BatchSummary {
  return {
    batch_id: batchId,
    total: sessionIds.length,
    completed: 1,
    running: 1,
    queued: 0,
    awaiting_approval: 0,
    failed: 0,
    cancelled: 0,
    session_ids: sessionIds,
    created_at_ms: createdAtMs,
    polling: true,
    waiting: false,
  };
}

function totalEventBytes(events: readonly ConsoleEvent[]): number {
  return events.reduce((sum, event) => sum + estimateEventBytes(event), 0);
}

function totalCacheEvents(sessionEvents: Record<string, ConsoleEvent[]>): number {
  return Object.values(sessionEvents).reduce((sum, list) => sum + list.length, 0);
}

function totalCacheBytes(sessionEvents: Record<string, ConsoleEvent[]>): number {
  return Object.values(sessionEvents).reduce(
    (sum, list) => sum + totalEventBytes(list),
    0,
  );
}

function placeholders(value: string): string[] {
  const found: string[] = [];
  const pattern = /\{([a-zA-Z0-9_]+)\}/g;
  let match = pattern.exec(value);
  while (match !== null) {
    found.push(match[1] ?? "");
    match = pattern.exec(value);
  }
  return found.sort();
}

describe("R17 performance and memory guardrails", () => {
  it("merges and bounds a 5,000-event storm across sessions", () => {
    const sessionIds = ["s-active", "s-1", "s-2", "s-3", "s-4"];
    const largeDelta = "L".repeat(1500);
    const events: ConsoleEvent[] = [];
    for (let index = 0; index < 5000; index += 1) {
      const sessionId = sessionIds[index % sessionIds.length] ?? "s-active";
      events.push(
        makeSessionUpdate(
          index + 1,
          sessionId,
          index % 2 === 0 ? "agent_message_chunk" : "agent_thought_chunk",
          `block-${index}`,
          largeDelta,
        ),
      );
    }

    const startedAt = Date.now();
    const merged = mergeIncoming(events);
    const elapsedMs = Date.now() - startedAt;
    expect(merged.length).toBe(5000);
    expect(elapsedMs).toBeLessThan(1000);

    const grouped: Record<string, ConsoleEvent[]> = {};
    for (const event of merged) {
      if (event.type !== "session_update" || !event.session_id) continue;
      const list = grouped[event.session_id];
      if (list) list.push(event);
      else grouped[event.session_id] = [event];
    }

    const trimmedBySession: Record<string, ConsoleEvent[]> = {};
    for (const sessionId of Object.keys(grouped)) {
      const trimmed = trimEventCache(grouped[sessionId] ?? []);
      trimmedBySession[sessionId] = trimmed;
      expect(trimmed.length).toBeLessThanOrEqual(MAX_CACHED_EVENTS_PER_SESSION);
      expect(totalEventBytes(trimmed)).toBeLessThanOrEqual(MAX_CACHED_TEXT_BYTES);
    }

    const accessOrder = ["s-4", "s-3", "s-2", "s-1", "s-active"];
    const globalTrim = trimGlobalEventCache(
      trimmedBySession,
      accessOrder,
      "s-active",
    );

    expect(globalTrim.sessionEvents["s-active"]).toBeDefined();
    expect(globalTrim.sessionEvents["s-active"]?.length ?? 0).toBeGreaterThan(0);
    expect(globalTrim.evictedSessionIds).not.toContain("s-active");
    expect(globalTrim.evictedSessionIds.length).toBeGreaterThan(0);
    expect(totalCacheEvents(globalTrim.sessionEvents)).toBeLessThanOrEqual(
      MAX_GLOBAL_CACHED_EVENTS,
    );
    expect(totalCacheBytes(globalTrim.sessionEvents)).toBeLessThanOrEqual(
      MAX_GLOBAL_CACHED_TEXT_BYTES,
    );
  });

  it("caps a single session by both event count and text bytes", () => {
    const countEvents: ConsoleEvent[] = [];
    for (let index = 0; index < MAX_CACHED_EVENTS_PER_SESSION + 200; index += 1) {
      countEvents.push(
        makeSessionUpdate(
          index + 1,
          "s-big",
          "agent_message_chunk",
          `count-block-${index}`,
          "c",
        ),
      );
    }
    const trimmedCount = trimEventCache(countEvents);
    expect(trimmedCount.length).toBeLessThanOrEqual(MAX_CACHED_EVENTS_PER_SESSION);
    expect(trimmedCount.length).toBe(MAX_CACHED_EVENTS_PER_SESSION);
    expect(trimmedCount[trimmedCount.length - 1]?.seq_id).toBe(
      MAX_CACHED_EVENTS_PER_SESSION + 200,
    );

    const byteEvents: ConsoleEvent[] = [];
    const hugeDelta = "B".repeat(2000);
    for (let index = 0; index < 4000; index += 1) {
      byteEvents.push(
        makeSessionUpdate(
          index + 1,
          "s-bytes",
          "agent_thought_chunk",
          `byte-block-${index}`,
          hugeDelta,
        ),
      );
    }
    const trimmedBytes = trimEventCache(byteEvents);
    expect(trimmedBytes.length).toBeLessThan(byteEvents.length);
    expect(totalEventBytes(trimmedBytes)).toBeLessThanOrEqual(MAX_CACHED_TEXT_BYTES);
    expect(trimmedBytes[trimmedBytes.length - 1]?.seq_id).toBe(4000);
  });

  it("enforces the global event-count cap while protecting the selected session", () => {
    const sessionEvents: Record<string, ConsoleEvent[]> = {};
    const sessionIds = ["s-oldest", "s-mid-1", "s-mid-2", "s-selected"];
    let seq = 1;
    for (const sessionId of sessionIds) {
      const list: ConsoleEvent[] = [];
      for (let index = 0; index < 4500; index += 1) {
        list.push(
          makeSessionUpdate(
            seq,
            sessionId,
            "agent_message_chunk",
            `${sessionId}-block-${index}`,
            "x",
          ),
        );
        seq += 1;
      }
      sessionEvents[sessionId] = list;
    }
    expect(totalCacheEvents(sessionEvents)).toBeGreaterThan(
      MAX_GLOBAL_CACHED_EVENTS,
    );

    const result = trimGlobalEventCache(
      sessionEvents,
      ["s-oldest", "s-mid-1", "s-mid-2", "s-selected"],
      "s-selected",
    );
    expect(result.sessionEvents["s-selected"]).toBeDefined();
    expect(result.evictedSessionIds).not.toContain("s-selected");
    expect(result.evictedSessionIds).toContain("s-oldest");
    expect(totalCacheEvents(result.sessionEvents)).toBeLessThanOrEqual(
      MAX_GLOBAL_CACHED_EVENTS,
    );
  });

  it("compresses 5,000 adjacent stream chunks within the time budget", () => {
    const events: SessionEvent[] = [];
    for (let index = 0; index < 5000; index += 1) {
      const kind =
        index % 2 === 0 ? "agent_thought_chunk" : "agent_message_chunk";
      events.push(makeStreamChunk(index + 1, kind, "block-1", "z".repeat(20)));
    }

    const startedAt = Date.now();
    const merged = mergeStreamEvents(events);
    const built = buildStreamEvents(events);
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(1000);
    expect(merged.length).toBe(2);
    expect(built.length).toBe(2);
    const thought = merged.find((event) => event.kind === "agent_thought_chunk");
    const message = merged.find((event) => event.kind === "agent_message_chunk");
    expect(thought).toBeDefined();
    expect(message).toBeDefined();
    expect((thought?.text ?? "").length).toBe(2500 * 20);
    expect((message?.text ?? "").length).toBe(2500 * 20);
  });
});

describe("R19 UX, i18n symmetry and compliance redlines", () => {
  it("keeps English and Simplified Chinese dictionaries 100% symmetric", () => {
    const enRecord = { ...en } as Record<string, string>;
    const zhRecord = { ...zhCN } as Record<string, string>;
    const enKeys = Object.keys(enRecord).sort();
    const zhKeys = Object.keys(zhRecord).sort();

    expect(enKeys).toEqual(zhKeys);
    expect(enKeys.length).toBeGreaterThanOrEqual(400);
    expect(enKeys.filter((key) => !(key in zhRecord))).toEqual([]);
    expect(zhKeys.filter((key) => !(key in enRecord))).toEqual([]);

    for (const key of enKeys) {
      const enValue = enRecord[key] ?? "";
      const zhValue = zhRecord[key] ?? "";
      expect(enValue.trim().length).toBeGreaterThan(0);
      expect(zhValue.trim().length).toBeGreaterThan(0);
      expect(placeholders(zhValue)).toEqual(placeholders(enValue));
    }
  });

  it("blocks external CDNs and forbidden brand words in shipped assets", () => {
    const externalCdnPattern =
      /fonts\.googleapis\.com|cdn\.jsdelivr\.net|unpkg\.com|cdnjs\./i;
    const forbiddenBrandPatterns = [
      new RegExp("huawe" + "i", "i"),
      new RegExp("harmon" + "yos", "i"),
      new RegExp("hisilico" + "n", "i"),
    ];
    const sourceFiles: Array<[string, string]> = [
      ["index.html", rawIndexHtml],
      ["App.tsx", rawApp],
      ["TopologySwimlanes.tsx", rawSwimlanes],
      ["HealthStrip.tsx", rawHealthStrip],
      ["global.css", rawGlobalCss],
    ];

    for (const [name, content] of sourceFiles) {
      expect(externalCdnPattern.test(content), `${name} must not load external CDN`).toBe(false);
      for (const pattern of forbiddenBrandPatterns) {
        expect(pattern.test(content), `${name} must not mention forbidden brand`).toBe(false);
      }
    }
  });

  it("keeps a single live filter toolbar owned by App.tsx", () => {
    expect(rawSwimlanes).not.toContain("filter-toolbar");
    expect(rawSwimlanes).not.toContain("swimlane-filter");
    expect(rawSwimlanes).not.toContain("lanes.searchPlaceholder");
    expect(rawSwimlanes).not.toMatch(/type=["']search["']/);
    const swimlaneInputs = rawSwimlanes.match(/<input\b/g)?.length ?? 0;
    const swimlaneCheckboxes =
      rawSwimlanes.match(/type=["']checkbox["']/g)?.length ?? 0;
    expect(swimlaneInputs).toBe(swimlaneCheckboxes);

    expect(rawApp).toContain("dsn-app__lane-toolbar");
    expect(rawApp).toContain("lanes.searchPlaceholder");
    const appSearchInputs = rawApp.match(/type=["']search["']/g)?.length ?? 0;
    expect(appSearchInputs).toBe(1);
  });

  it("builds batch and sync tree rows with safe keyboard navigation boundaries", () => {
    const sessions: WorkerSession[] = [
      makeWorkerSession({
        session_id: "s-b1",
        batch_id: "batch-1",
        mode: "batch",
        status: "completed",
        started_at_ms: 100,
        batch_total: 2,
        batch_done: 1,
      }),
      makeWorkerSession({
        session_id: "s-b2",
        batch_id: "batch-1",
        mode: "batch",
        status: "thinking",
        started_at_ms: 200,
        batch_total: 2,
        batch_done: 1,
      }),
      makeWorkerSession({
        session_id: "s-sync-1",
        mode: "sync",
        status: "thinking",
        started_at_ms: 300,
      }),
      makeWorkerSession({
        session_id: "s-sync-2",
        mode: "sync",
        status: "completed",
        started_at_ms: 400,
      }),
    ];
    const batches = [makeBatchSummary("batch-1", ["s-b1", "s-b2"], 50)];

    const expanded = buildTree({
      sessions,
      batches,
      collapsedBatches: {},
      laneHeight: 64,
      conflictBySession: new Map(),
    });

    expect(expanded.groups.length).toBe(1);
    expect(expanded.groups[0]?.batchId).toBe("batch-1");
    expect(expanded.groups[0]?.total).toBe(2);
    expect(expanded.groups[0]?.finished).toBe(1);
    expect(expanded.groups[0]?.activeCount).toBe(1);
    const batchRows = expanded.rows.filter((row) => row.kind === "batch");
    expect(batchRows.length).toBe(1);
    expect(batchRows[0]?.height).toBe(36);
    const sessionRows = expanded.rows.filter((row) => row.kind === "session");
    expect(sessionRows.length).toBe(4);
    expect(sessionRows[0]?.kind === "session" && sessionRows[0].depth).toBe(2);
    expect(sessionRows[2]?.kind === "session" && sessionRows[2].batchId).toBeNull();
    expect(sessionRows[2]?.kind === "session" && sessionRows[2].depth).toBe(1);
    const expectedHeight = expanded.rows.reduce((sum, row) => sum + row.height, 0);
    expect(expanded.totalHeight).toBe(expectedHeight);

    const ids = flattenNavigableSessionIds(expanded.rows);
    expect(ids).toEqual(["s-b1", "s-b2", "s-sync-1", "s-sync-2"]);
    expect(nextNavigableSessionId(ids, "s-b1", 1)).toBe("s-b2");
    expect(nextNavigableSessionId(ids, "s-b2", 1)).toBe("s-sync-1");
    expect(nextNavigableSessionId(ids, "s-sync-2", 1)).toBe("s-b1");
    expect(nextNavigableSessionId(ids, "s-b1", -1)).toBe("s-sync-2");
    expect(nextNavigableSessionId(ids, "s-sync-2", -1)).toBe("s-sync-1");
    expect(nextNavigableSessionId(ids, null, 1)).toBe("s-b1");
    expect(nextNavigableSessionId(ids, null, -1)).toBe("s-sync-2");
    expect(nextNavigableSessionId(ids, "missing-id", 1)).toBe("s-b1");
    expect(nextNavigableSessionId(ids, "missing-id", -1)).toBe("s-sync-2");
    expect(nextNavigableSessionId([], "s-b1", 1)).toBeNull();
    expect(nextNavigableSessionId([], null, -1)).toBeNull();

    const collapsed = buildTree({
      sessions,
      batches,
      collapsedBatches: { "batch-1": true },
      laneHeight: 64,
      conflictBySession: new Map(),
    });
    expect(collapsed.rows.filter((row) => row.kind === "batch").length).toBe(1);
    expect(collapsed.rows.filter((row) => row.kind === "session").length).toBe(2);
    expect(flattenNavigableSessionIds(collapsed.rows)).toEqual([
      "s-sync-1",
      "s-sync-2",
    ]);
  });
});
