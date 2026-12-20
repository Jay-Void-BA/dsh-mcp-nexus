import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AUTH_TOKEN_STORAGE_KEY,
  ApiError,
  buildWsUrl,
  clearStoredAuthToken,
  fetchSnapshot,
  getStoredAuthToken,
  setStoredAuthToken,
} from "../api";
import { ConsoleStore } from "../store";
import {
  applyUpdateToSession,
  detectRestart,
  mergeLifecycleSession,
} from "../storeLogic";
import {
  buildErrorDiagnosis,
  buildSessionBadges,
  selectSessionPreviews,
} from "../components/streamModel";
import { sessionDiagnostics, sessionErrorSummary } from "../components/treeModel";
import type {
  SessionLifecyclePayload,
  SessionSummary,
  SessionUpdatePayload,
} from "../types";

const XSS_SCRIPT = "<script>alert(1)</script>";
const XSS_IMAGE = "<img src=x onerror=alert(1)>";

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    session_id: "sess-1",
    status: "thinking",
    mode: "sync",
    cwd: "/workspace",
    workspace_key: "/workspace",
    provider: "deepseek",
    model: "deepseek-chat",
    started_at_ms: 1000,
    updated_at_ms: 1000,
    duration_ms: 0,
    prompt_preview: "hello",
    last_summary: "",
    tool_call_count: 0,
    context_tokens: 0,
    context_limit: 0,
    output_tokens: 0,
    cancelling: false,
    pending_approval_count: 0,
    ...overrides,
  };
}

function makeResponse(
  status: number,
  statusText: string,
  body: unknown,
): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  } as unknown as Response;
}

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  document.body.innerHTML = "";
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  sessionStorage.clear();
  localStorage.clear();
  document.body.innerHTML = "";
  document.documentElement.removeAttribute("data-density");
  document.documentElement.removeAttribute("data-focus-mode");
});

describe("R14 security and authentication", () => {
  it("stores auth token only in sessionStorage and clears it completely", () => {
    const token = "tok+a/b=c";

    setStoredAuthToken(token);

    expect(sessionStorage.getItem(AUTH_TOKEN_STORAGE_KEY)).toBe(token);
    expect(getStoredAuthToken()).toBe(token);
    expect(localStorage.length).toBe(0);
    expect(localStorage.getItem(AUTH_TOKEN_STORAGE_KEY)).toBeNull();

    clearStoredAuthToken();

    expect(sessionStorage.getItem(AUTH_TOKEN_STORAGE_KEY)).toBeNull();
    expect(getStoredAuthToken()).toBeNull();
    expect(localStorage.length).toBe(0);
  });

  it("URL-encodes special characters in the websocket token and omits empty tokens", () => {
    const token = "tok+a/b=c";
    const withToken = buildWsUrl(42, token);
    const parsed = new URL(withToken);

    expect(parsed.searchParams.get("token")).toBe(token);
    expect(parsed.searchParams.get("last_event_id")).toBe("42");
    expect(withToken).toContain("token=tok%2Ba%2Fb%3Dc");

    clearStoredAuthToken();
    const withoutToken = new URL(buildWsUrl(7));
    expect(withoutToken.searchParams.has("token")).toBe(false);
    expect(withoutToken.searchParams.get("last_event_id")).toBe("7");

    const explicitNull = new URL(buildWsUrl(7, null));
    expect(explicitNull.searchParams.has("token")).toBe(false);
  });

  it("throws ApiError with status 401 without leaking the token", async () => {
    const token = "super-secret-token-123";
    setStoredAuthToken(token);
    const fetchMock = vi.fn(async () =>
      makeResponse(401, "Unauthorized", {
        error: { code: "unauthorized", message: "token required" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    let caught: unknown = null;
    try {
      await fetchSnapshot();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ApiError);
    const apiError = caught as ApiError;
    expect(apiError.status).toBe(401);
    expect(apiError.isUnauthorized).toBe(true);
    expect(apiError.message).not.toContain(token);
    expect(JSON.stringify(apiError.body)).not.toContain(token);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("fails on timeout instead of hanging forever", async () => {
    const fetchMock = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const error = new Error("The operation was aborted");
            error.name = "AbortError";
            reject(error);
          });
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchSnapshot({ timeoutMs: 10 })).rejects.toMatchObject({
      status: 0,
      isTimeout: true,
    });
  });

  it("propagates external AbortSignal aborts", async () => {
    const fetchMock = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const error = new Error("The operation was aborted");
            error.name = "AbortError";
            reject(error);
          });
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const controller = new AbortController();
    const pending = fetchSnapshot({ signal: controller.signal });
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("deduplicates concurrent snapshot requests into one underlying fetch", async () => {
    let resolveFetch!: (response: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const store = new ConsoleStore();
    const first = store.refreshSnapshot();
    const second = store.refreshSnapshot();

    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveFetch(
      makeResponse(200, "OK", {
        snapshot_seq: 9,
        metrics_history_60s: [],
        sessions_active: [],
        sessions_queued: [],
        sessions_recent: [],
        batches: [],
        pending_approvals: [],
        conflicts: [],
      }),
    );

    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult?.snapshot_seq).toBe(9);
    expect(secondResult?.snapshot_seq).toBe(9);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    store.stop();
  });

  it("treats XSS payloads as plain text data without DOM injection", () => {
    const alertSpy = vi.fn();
    vi.stubGlobal("alert", alertSpy);

    const malicious = makeSession({
      status: "error",
      error_code: `E_${XSS_SCRIPT}`,
      error_message: `${XSS_SCRIPT}${XSS_IMAGE}`,
      stderr_tail: `stderr-line-1\n${XSS_IMAGE}`,
      last_thought_preview: XSS_SCRIPT,
      last_summary: XSS_IMAGE,
    });

    const diagnosis = buildErrorDiagnosis({
      session: malicious,
      unknownMessage: "fallback",
    });
    expect(diagnosis.showBanner).toBe(true);
    expect(typeof diagnosis.message).toBe("string");
    expect(diagnosis.message).toBe(`${XSS_SCRIPT}${XSS_IMAGE}`);
    expect(diagnosis.stderrTail).toBe(`stderr-line-1\n${XSS_IMAGE}`);
    expect(diagnosis.stderrLineCount).toBe(2);
    expect(diagnosis.messagePreview).toContain(XSS_SCRIPT);
    expect(diagnosis.code).toBe(`E_${XSS_SCRIPT}`);

    const previews = selectSessionPreviews(malicious);
    expect(previews.thoughtPreview).toBe(XSS_SCRIPT);
    expect(previews.lastOutput).toBe(XSS_IMAGE);

    const summary = sessionErrorSummary(malicious);
    expect(typeof summary).toBe("string");
    expect(summary).toBe(`${XSS_SCRIPT}${XSS_IMAGE}`);

    const markup = renderToStaticMarkup(
      createElement(
        "div",
        null,
        diagnosis.messagePreview,
        diagnosis.stderrTail,
        previews.thoughtPreview,
        previews.lastOutput,
        summary,
      ),
    );
    expect(markup).toContain("&lt;script&gt;");
    expect(markup).toContain("&lt;img");
    expect(markup).not.toContain("<script");
    expect(markup).not.toContain("<img");

    expect(document.body.innerHTML).toBe("");
    expect(document.querySelector("script")).toBeNull();
    expect(document.querySelector("img")).toBeNull();
    expect(alertSpy).not.toHaveBeenCalled();
  });
});

describe("R18 restart detection, thought/message isolation, and truncation diagnosis", () => {
  it("detects a restart immediately when boot_id changes", () => {
    const result = detectRestart({
      previousBootId: "boot-a",
      incomingBootId: "boot-b",
      previousLastSeq: 100,
      fromSeq: 101,
      toSeq: 102,
    });

    expect(result.restartDetected).toBe(true);
    expect(result.nextBootId).toBe("boot-b");
  });

  it("does not report a restart when boot_id matches and snapshot_seq advances", () => {
    const result = detectRestart({
      previousBootId: "boot-a",
      incomingBootId: "boot-a",
      previousLastSeq: 100,
      fromSeq: 101,
      toSeq: 102,
    });

    expect(result.restartDetected).toBe(false);
    expect(result.nextBootId).toBe("boot-a");
  });

  it("detects a restart from sequence regression when boot_id is absent", () => {
    const result = detectRestart({
      previousBootId: null,
      incomingBootId: undefined,
      previousLastSeq: 100,
      toSeq: 40,
    });

    expect(result.restartDetected).toBe(true);
    expect(result.nextLastSeq).toBe(40);
  });

  it("keeps agent_thought_chunk out of last_summary and isolates message updates", () => {
    const base = makeSession({
      last_summary: "visible answer",
      last_thought_preview: null,
      thought_chars: 12,
      message_chars: 14,
    });
    const thoughtPayload: SessionUpdatePayload = {
      kind: "agent_thought_chunk",
      turn_id: "turn-1",
      block_id: null,
      delta: "private reasoning",
      content: "private reasoning",
    };

    const afterThought = applyUpdateToSession(base, thoughtPayload, 2000);

    expect(afterThought.last_thought_preview).toBe("private reasoning");
    expect(afterThought.last_summary).toBe("visible answer");
    expect(afterThought.thought_chars).toBe(12 + "private reasoning".length);
    expect(afterThought.message_chars).toBe(base.message_chars);
    expect(afterThought.updated_at_ms).toBe(2000);

    const messagePayload: SessionUpdatePayload = {
      kind: "agent_message_chunk",
      turn_id: "turn-1",
      block_id: null,
      delta: " final answer",
      content: " final answer",
    };
    const afterMessage = applyUpdateToSession(afterThought, messagePayload, 3000);

    expect(afterMessage.last_summary).toBe("visible answer final answer");
    expect(afterMessage.last_thought_preview).toBe("private reasoning");
    expect(afterMessage.thought_chars).toBe(12 + "private reasoning".length);
    expect(afterMessage.message_chars).toBe(14 + " final answer".length);
    expect(afterMessage.updated_at_ms).toBe(3000);
  });

  it("does not overwrite positive usage counters with zero values", () => {
    const base = makeSession({
      context_tokens: 512,
      context_limit: 4096,
      output_tokens: 256,
    });
    const zeroUsage: SessionUpdatePayload = {
      kind: "usage_update",
      turn_id: "turn-1",
      usage: {},
      context_tokens: 0,
      context_limit: 0,
      output_tokens: 0,
    };

    const afterZero = applyUpdateToSession(base, zeroUsage, 2000);

    expect(afterZero.context_tokens).toBe(512);
    expect(afterZero.context_limit).toBe(4096);
    expect(afterZero.output_tokens).toBe(256);

    const positiveUsage: SessionUpdatePayload = {
      kind: "usage_update",
      turn_id: "turn-1",
      usage: {},
      context_tokens: 600,
      context_limit: 8192,
      output_tokens: 300,
    };
    const afterPositive = applyUpdateToSession(base, positiveUsage, 3000);

    expect(afterPositive.context_tokens).toBe(600);
    expect(afterPositive.context_limit).toBe(8192);
    expect(afterPositive.output_tokens).toBe(300);
  });

  it("surfaces truncated incomplete diagnosis and continuation round badges", () => {
    const truncated = makeSession({
      status: "completed",
      truncated_incomplete: true,
      stop_reason: "max_tokens",
      continuation_rounds: 2,
      auto_continue_active: false,
    });

    const badges = buildSessionBadges(truncated);

    expect(badges.truncatedIncomplete).toBe(true);
    expect(badges.stopReason).toBe("max_tokens");
    expect(badges.stopReasonKey).toBe("session.stopReason.max_tokens");
    expect(badges.continuationRounds).toBe(2);
    expect(badges.maxContinuationRounds).toBe(2);
    expect(badges.continuationExhausted).toBe(true);
    expect(badges.stopReason).not.toBe("end_turn");

    const diagnosis = buildErrorDiagnosis({
      session: truncated,
      unknownMessage: "Unknown error",
    });
    expect(diagnosis.showBanner).toBe(false);
  });

  it("clears ended_at_ms on resume and adopts lifecycle summary fields", () => {
    const finished = makeSession({
      status: "completed",
      ended_at_ms: 9000,
      prompt_preview: "old prompt",
      last_summary: "old answer",
      tool_call_count: 5,
    });
    const resumedPayload: SessionLifecyclePayload = {
      session_id: "sess-1",
      batch_id: null,
      label: null,
      status: "thinking",
      mode: "sync",
      cwd: "/workspace",
      workspace_key: "/workspace",
      worktree_path: null,
      worktree_branch: null,
      provider: "deepseek",
      model: "deepseek-chat",
      queue_rank: null,
      active_turn_id: "turn-2",
      active_tool: null,
      exit_reason: null,
      cancelling: false,
      pending_approval_count: 0,
      duration_ms: 50,
      started_at_ms: 10000,
      ended_at_ms: null,
      prompt_preview: "new prompt",
      last_summary: "fresh answer",
      tool_call_count: 2,
      pid: 42,
    };

    const merged = mergeLifecycleSession(resumedPayload, 10050, finished);
    expect(merged.ended_at_ms).toBeNull();
    expect(merged.started_at_ms).toBe(10000);
    expect(merged.prompt_preview).toBe("new prompt");
    expect(merged.last_summary).toBe("fresh answer");
    expect(merged.tool_call_count).toBe(2);
  });

  it("transitions tool-running back to thinking on thought and message chunks", () => {
    const running = makeSession({
      status: "tool-running",
      active_tool: "bash",
      thought_chars: 0,
      message_chars: 0,
    });
    const afterThought = applyUpdateToSession(
      running,
      {
        kind: "agent_thought_chunk",
        turn_id: "turn-1",
        block_id: null,
        delta: "thinking",
        content: "thinking",
      },
      2000,
    );
    expect(afterThought.status).toBe("thinking");
    expect(afterThought.active_tool).toBeNull();
    expect(afterThought.thought_chars).toBe(8);

    const afterDone = applyUpdateToSession(
      running,
      {
        kind: "tool_call_update",
        turn_id: "turn-1",
        tool_call_id: "call-1",
        tool_name: "bash",
        tool_status: "success",
        args: null,
        result: "ok",
      },
      2100,
    );
    expect(afterDone.active_tool).toBeNull();
  });

  it("respects custom maxContinuationRounds in badges and tree diagnostics", () => {
    const session = makeSession({
      status: "error",
      truncated_incomplete: true,
      continuation_rounds: 2,
      auto_continue_active: false,
    });

    const badges = buildSessionBadges(session, 3);
    expect(badges.maxContinuationRounds).toBe(3);
    expect(badges.continuationExhausted).toBe(false);

    const diag = sessionDiagnostics(session, 3);
    expect(diag.autoContinueMax).toBe(3);
    expect(diag.autoContinueRound).toBe(2);
  });
});
