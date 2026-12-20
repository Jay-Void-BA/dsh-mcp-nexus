use std::{net::SocketAddr, os::unix::fs::PermissionsExt, time::Duration};

use dsh_mcp_nexus::{
    build_app,
    config::{RuntimeConfig, DEFAULT_MAX_LIVE_WORKERS},
    events::EventBus,
    metrics::MetricsCollector,
    models::EXIT_REASON_TRUNCATED_INCOMPLETE,
    pool::WorkerPool,
    storage::Storage,
};
use reqwest::Client;
use serde_json::{json, Value};
use tempfile::TempDir;
use tokio::{net::TcpListener, time::timeout};

const MOCK_PY: &str = r#"#!/usr/bin/env python3
import json, os, select, sys, time
MODE = "__MODE__"
sid = "mock-session-1"
turn = 0
def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()
def result(i, res):
    send({"jsonrpc": "2.0", "id": i, "result": res})
def update(u):
    send({"jsonrpc": "2.0", "method": "session/update",
          "params": {"sessionId": sid, "update": u}})
def chunk(kind, text):
    update({"sessionUpdate": kind, "content": {"type": "text", "text": text}})
def usage(n):
    update({"sessionUpdate": "usage_update", "outputTokens": n,
            "usage": {"outputTokens": n}})
def prompt_text(msg):
    p = msg.get("params", {}).get("prompt", "")
    if isinstance(p, str):
        return p
    if isinstance(p, list):
        return "".join(
            b.get("text", "") for b in p if isinstance(b, dict)
        )
    return ""
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        msg = json.loads(line)
    except Exception:
        continue
    i = msg.get("id")
    m = msg.get("method", "")
    if m == "initialize":
        result(i, {"protocolVersion": 1, "agentCapabilities": {}})
    elif m == "session/new":
        if MODE == "MODE_COLD_RESUME":
            sid = "uuid-dsh-real-1234"
        else:
            sid = msg.get("params", {}).get("sessionId", sid)
        result(i, {"sessionId": sid})
    elif m == "session/resume":
        sid = msg.get("params", {}).get("sessionId", sid)
        if MODE == "MODE_COLD_RESUME":
            log_path = os.path.join(os.path.dirname(__file__), "resume_log.txt")
            with open(log_path, "a", encoding="utf-8") as fh:
                fh.write(f"{sid}\n")
        result(i, {"sessionId": sid})
    elif m == "session/close":
        if i is not None:
            result(i, {})
    elif m == "session/prompt":
        turn += 1
        _ = prompt_text(msg)
        if MODE == "MODE_MAX_TOKENS":
            if turn == 1:
                chunk("agent_message_chunk", "PART1 ")
                result(i, {"stopReason": "max_tokens"})
            else:
                chunk("agent_message_chunk", "PART2_DONE")
                result(i, {"stopReason": "end_turn"})
        elif MODE == "MODE_THOUGHT_RECOVER":
            if turn == 1:
                chunk("agent_thought_chunk", "T" * 50000)
                result(i, {"stopReason": "end_turn"})
            else:
                chunk("agent_message_chunk", "FINAL_ANSWER_OK")
                result(i, {"stopReason": "end_turn"})
        elif MODE == "MODE_ALWAYS_TRUNC":
            chunk("agent_thought_chunk", "T" * 2000)
            result(i, {"stopReason": "end_turn"})
        elif MODE == "MODE_MID_CRASH":
            sys.stderr.write(
                "fatal: Authorization: Bearer sk-secret-99999\n"
            )
            sys.stderr.flush()
            time.sleep(0.05)
            sys.exit(2)
        elif MODE == "MODE_IDLE_HANG":
            active_id = i
            deadline = time.time() + 5.0
            while time.time() < deadline and active_id is not None:
                ready, _, _ = select.select([sys.stdin], [], [], 0.05)
                if not ready:
                    continue
                raw = sys.stdin.readline()
                if not raw:
                    break
                try:
                    cm = json.loads(raw.strip())
                except Exception:
                    continue
                if cm.get("method") == "session/cancel":
                    result(active_id, {"stopReason": "cancelled"})
                    active_id = None
            if active_id is not None:
                result(active_id, {"stopReason": "end_turn"})
        elif MODE == "MODE_MANY_CHUNKS":
            for n in range(260):
                chunk("agent_message_chunk", f"seg-{n};")
            usage(321)
            usage(0)
            result(i, {"stopReason": "end_turn"})
        elif MODE == "MODE_MULTI_STEP_THOUGHT":
            if turn == 1:
                update({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "call-ms-1",
                    "toolName": "bash",
                    "status": "in_progress",
                    "rawInput": {"command": "echo check"},
                })
                update({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "call-ms-1",
                    "toolName": "bash",
                    "status": "completed",
                    "result": "ok",
                })
                chunk("agent_thought_chunk", "T" * 20000)
                result(i, {"stopReason": "end_turn"})
            else:
                chunk("agent_message_chunk", "MULTI_STEP_OK")
                result(i, {"stopReason": "end_turn"})
        elif MODE == "MODE_PRE_TOOL_NARRATION_THOUGHT":
            if turn == 1:
                chunk("agent_message_chunk", "Checking files...")
                update({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "call-pt-1",
                    "toolName": "bash",
                    "status": "in_progress",
                    "rawInput": {"command": "ls"},
                })
                update({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "call-pt-1",
                    "toolName": "bash",
                    "status": "completed",
                    "result": "done",
                })
                chunk("agent_thought_chunk", "T" * 10000)
                result(i, {"stopReason": "end_turn"})
            else:
                chunk("agent_message_chunk", "FINAL_REPORT_OK")
                result(i, {"stopReason": "end_turn"})
        elif MODE == "MODE_TRUNC_TOOL_JSON":
            if turn == 1:
                update({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "call-json-1",
                    "toolName": "bash",
                    "status": "in_progress",
                    "rawInput": {"command": "echo hi"},
                })
                send({
                    "jsonrpc": "2.0",
                    "id": i,
                    "error": {
                        "code": -32603,
                        "message": (
                            'Internal error: turn failed: Tool call "bash": '
                            "Unterminated string in JSON at position 3141"
                        ),
                    },
                })
            else:
                chunk("agent_message_chunk", "CHUNKED_OK")
                result(i, {"stopReason": "end_turn"})
        elif MODE == "MODE_COLD_RESUME":
            chunk("agent_message_chunk", f"COLD_TURN_{turn}")
            result(i, {"stopReason": "end_turn"})
        elif MODE == "MODE_SLOW_FINISH":
            time.sleep(0.8)
            chunk("agent_message_chunk", "BG_DONE")
            result(i, {"stopReason": "end_turn"})
        else:
            result(i, {"stopReason": "end_turn"})
    elif i is not None:
        result(i, {})
"#;

async fn spawn_mock_server(mode: &str) -> (TempDir, String) {
    let dir = tempfile::tempdir().expect("tempdir");
    let script = dir.path().join("mock_acp.py");
    let body = MOCK_PY.replace("__MODE__", mode);
    std::fs::write(&script, body).expect("write mock script");
    let mut perms = std::fs::metadata(&script).expect("meta").permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&script, perms).expect("chmod");
    let program = script.to_string_lossy().to_string();
    (dir, program)
}

async fn call_mcp(client: &Client, url: &str, method: &str, params: Value) -> Value {
    let body = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
    let resp = client
        .post(url)
        .header("content-type", "application/json")
        .header("accept", "application/json")
        .json(&body)
        .send()
        .await
        .expect("mcp request");
    resp.json::<Value>().await.expect("mcp json")
}

async fn start_stack(
    dir: &TempDir,
    program: &str,
    max_cont: u32,
    idle_ms: u64,
) -> (WorkerPool, tokio::task::JoinHandle<()>, String, Client) {
    let storage = Storage::open(&dir.path().join("nexus.db")).expect("storage");
    let events = EventBus::new(storage.clone(), 64);
    let metrics = MetricsCollector::new();
    let config = RuntimeConfig {
        max_concurrency: 4,
        spawn_jitter_ms: 0,
        max_live_workers: DEFAULT_MAX_LIVE_WORKERS,
        max_continuation_rounds: max_cont,
        response_idle_timeout_ms: idle_ms,
        dsh_bin: program.to_string(),
        exports_path: Some(dir.path().join("exports.json")),
        ..RuntimeConfig::default()
    };
    let pool = WorkerPool::new(config, storage, events, metrics);
    let app = build_app(pool.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr: SocketAddr = listener.local_addr().expect("addr");
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.expect("serve");
    });
    (pool, server, format!("http://{addr}"), Client::new())
}

fn tool_json(v: &Value) -> Value {
    let raw = v["result"]["content"][0]["text"].as_str().unwrap_or("{}");
    serde_json::from_str(raw).unwrap_or_else(|_| json!({ "raw": raw }))
}

async fn call_tool(client: &Client, base: &str, name: &str, args: Value) -> Value {
    let url = format!("{base}/mcp/dsh");
    let resp = call_mcp(
        client,
        &url,
        "tools/call",
        json!({ "name": name, "arguments": args }),
    )
    .await;
    tool_json(&resp)
}

async fn fetch_summary(client: &Client, base: &str, sid: &str) -> Value {
    let url = format!("{base}/api/snapshot");
    let resp = client.get(&url).send().await.expect("snapshot");
    let snap: Value = resp.json().await.expect("snapshot json");
    for key in ["sessions_recent", "sessions_active"] {
        if let Some(list) = snap[key].as_array() {
            for item in list {
                if item["session_id"].as_str() == Some(sid) {
                    return item.clone();
                }
            }
        }
    }
    json!({ "raw_snapshot": snap })
}

#[tokio::test]
async fn r1_max_tokens_auto_continues_and_completes() {
    let (dir, program) = spawn_mock_server("MODE_MAX_TOKENS").await;
    let (pool, server, base, client) = start_stack(&dir, &program, 3, 5_000).await;
    let data = call_tool(
        &client,
        &base,
        "dsh_run",
        json!({
            "prompt": "start",
            "cwd": dir.path().to_string_lossy(),
            "session_id": "sess-r1"
        }),
    )
    .await;
    let text = data["output"].as_str().unwrap_or("");
    assert!(text.contains("PART1"), "missing PART1: {text}");
    assert!(text.contains("PART2_DONE"), "missing PART2_DONE: {text}");
    pool.shutdown_all().await;
    server.abort();
}

#[tokio::test]
async fn r2_thought_only_premature_end_turn_recovers_and_separates_preview() {
    let (dir, program) = spawn_mock_server("MODE_THOUGHT_RECOVER").await;
    let (pool, server, base, client) = start_stack(&dir, &program, 3, 5_000).await;
    let data = call_tool(
        &client,
        &base,
        "dsh_run",
        json!({
            "prompt": "start",
            "cwd": dir.path().to_string_lossy(),
            "session_id": "sess-r2"
        }),
    )
    .await;
    let sid = data["session_id"].as_str().unwrap_or("sess-r2");
    let text = data["output"].as_str().unwrap_or("");
    assert!(text.contains("FINAL_ANSWER_OK"), "text: {text}");
    assert!(text.len() < 10_000, "thought leaked into final text");
    let summary = fetch_summary(&client, &base, sid).await;
    let preview = summary["last_thought_preview"].as_str().unwrap_or("");
    assert!(
        !preview.is_empty() && preview.len() < 5_000,
        "preview not separated/truncated"
    );
    pool.shutdown_all().await;
    server.abort();
}

#[tokio::test]
async fn r3_exhausted_continuations_fail_explicitly_as_truncated_incomplete() {
    let (dir, program) = spawn_mock_server("MODE_ALWAYS_TRUNC").await;
    let (pool, server, base, client) = start_stack(&dir, &program, 2, 5_000).await;
    let data = call_tool(
        &client,
        &base,
        "dsh_run",
        json!({
            "prompt": "start",
            "cwd": dir.path().to_string_lossy(),
            "session_id": "sess-r3"
        }),
    )
    .await;
    let sid = data["session_id"].as_str().unwrap_or("sess-r3");
    let summary = fetch_summary(&client, &base, sid).await;
    assert_eq!(summary["status"], json!("error"), "summary: {summary}");
    assert_eq!(summary["truncated_incomplete"], json!(true));
    assert_eq!(
        summary["exit_reason"].as_str(),
        Some(EXIT_REASON_TRUNCATED_INCOMPLETE)
    );
    assert_eq!(summary["continuation_rounds"], json!(2));
    pool.shutdown_all().await;
    server.abort();
}

#[tokio::test]
async fn r4_midstream_eof_redacts_secrets_and_idle_timeout_triggers() {
    let (dir, program) = spawn_mock_server("MODE_MID_CRASH").await;
    let (pool, server, base, client) = start_stack(&dir, &program, 3, 5_000).await;
    let data = call_tool(
        &client,
        &base,
        "dsh_run",
        json!({
            "prompt": "crash",
            "cwd": dir.path().to_string_lossy(),
            "session_id": "sess-r4a"
        }),
    )
    .await;
    let sid = data["session_id"].as_str().unwrap_or("sess-r4a");
    let summary = fetch_summary(&client, &base, sid).await;
    let mut blob = serde_json::to_string(&summary).unwrap_or_default();
    blob.push_str(&serde_json::to_string(&data).unwrap_or_default());
    assert!(!blob.contains("sk-secret-99999"), "secret leaked: {blob}");
    assert!(
        blob.to_ascii_lowercase().contains("[redacted]"),
        "missing redaction: {blob}"
    );

    let (dir2, program2) = spawn_mock_server("MODE_IDLE_HANG").await;
    let (pool2, server2, base2, client2) = start_stack(&dir2, &program2, 3, 400).await;
    let res = timeout(
        Duration::from_secs(10),
        call_tool(
            &client2,
            &base2,
            "dsh_run",
            json!({
                "prompt": "hang",
                "cwd": dir2.path().to_string_lossy(),
                "session_id": "sess-r4b"
            }),
        ),
    )
    .await
    .expect("idle timeout did not trigger");
    let sid2 = res["session_id"].as_str().unwrap_or("sess-r4b");
    let summary2 = fetch_summary(&client2, &base2, sid2).await;
    assert_eq!(summary2["exit_reason"], json!("idle_timeout"));
    assert_eq!(summary2["error_code"], json!("idle_timeout"));
    pool.shutdown_all().await;
    server.abort();
    pool2.shutdown_all().await;
    server2.abort();
}

#[tokio::test]
async fn r5_output_tokens_preserved_and_dsh_history_reconstructs_full_text() {
    let (dir, program) = spawn_mock_server("MODE_MANY_CHUNKS").await;
    let (pool, server, base, client) = start_stack(&dir, &program, 3, 5_000).await;
    let data = call_tool(
        &client,
        &base,
        "dsh_run",
        json!({
            "prompt": "many",
            "cwd": dir.path().to_string_lossy(),
            "session_id": "sess-r5"
        }),
    )
    .await;
    let sid = data["session_id"].as_str().unwrap_or("sess-r5");
    let summary = fetch_summary(&client, &base, sid).await;
    assert_eq!(summary["output_tokens"], json!(321), "tokens: {summary}");
    let hist = call_tool(
        &client,
        &base,
        "dsh_history",
        json!({ "session_id": sid, "limit": 500 }),
    )
    .await;
    let hist_str = serde_json::to_string(&hist).unwrap_or_default();
    let blob = hist["assistant_text"]
        .as_str()
        .unwrap_or(&hist_str)
        .to_string();
    assert!(blob.contains("seg-0;"), "history missing start");
    assert!(blob.contains("seg-259;"), "history missing tail");
    pool.shutdown_all().await;
    server.abort();
}

#[tokio::test]
async fn r17_multi_step_tool_turn_thought_only_recovers() {
    let (dir, program) = spawn_mock_server("MODE_MULTI_STEP_THOUGHT").await;
    let (pool, server, base, client) = start_stack(&dir, &program, 2, 5_000).await;
    let data = call_tool(
        &client,
        &base,
        "dsh_run",
        json!({
            "prompt": "analyze",
            "cwd": dir.path().to_string_lossy(),
            "session_id": "sess-r17"
        }),
    )
    .await;
    assert_eq!(data["status"], json!("completed"), "data: {data}");
    let text = data["output"].as_str().unwrap_or("");
    assert!(text.contains("MULTI_STEP_OK"), "text: {text}");
    let summary = fetch_summary(&client, &base, "sess-r17").await;
    assert_eq!(summary["continuation_rounds"], json!(1));
    let last_summary = summary["last_summary"].as_str().unwrap_or("");
    assert!(
        !last_summary.contains("Running tool:"),
        "last_summary corrupted: {last_summary}"
    );
    pool.shutdown_all().await;
    server.abort();
}

#[tokio::test]
async fn r18_pre_tool_narration_then_post_tool_thought_truncation_recovers() {
    let (dir, program) = spawn_mock_server("MODE_PRE_TOOL_NARRATION_THOUGHT").await;
    let (pool, server, base, client) = start_stack(&dir, &program, 2, 5_000).await;
    let data = call_tool(
        &client,
        &base,
        "dsh_run",
        json!({
            "prompt": "check",
            "cwd": dir.path().to_string_lossy(),
            "session_id": "sess-r18"
        }),
    )
    .await;
    assert_eq!(data["status"], json!("completed"), "data: {data}");
    let text = data["output"].as_str().unwrap_or("");
    assert!(text.contains("FINAL_REPORT_OK"), "text: {text}");
    let summary = fetch_summary(&client, &base, "sess-r18").await;
    assert_eq!(summary["continuation_rounds"], json!(1));
    pool.shutdown_all().await;
    server.abort();
}

#[tokio::test]
async fn r19_truncated_tool_json_rpc_32603_recovers() {
    let (dir, program) = spawn_mock_server("MODE_TRUNC_TOOL_JSON").await;
    let (pool, server, base, client) = start_stack(&dir, &program, 2, 5_000).await;
    let data = call_tool(
        &client,
        &base,
        "dsh_run",
        json!({
            "prompt": "edit large file",
            "cwd": dir.path().to_string_lossy(),
            "session_id": "sess-r19"
        }),
    )
    .await;
    assert_eq!(data["status"], json!("completed"), "data: {data}");
    let text = data["output"].as_str().unwrap_or("");
    assert!(text.contains("CHUNKED_OK"), "text: {text}");
    let summary = fetch_summary(&client, &base, "sess-r19").await;
    assert_eq!(summary["continuation_rounds"], json!(1));
    pool.shutdown_all().await;
    server.abort();
}

#[tokio::test]
async fn r20_cold_resume_preserves_persisted_acp_session_id() {
    let (dir, program) = spawn_mock_server("MODE_COLD_RESUME").await;
    let (pool1, server1, base1, client1) = start_stack(&dir, &program, 2, 5_000).await;
    let turn1 = call_tool(
        &client1,
        &base1,
        "dsh_run",
        json!({
            "prompt": "first",
            "cwd": dir.path().to_string_lossy(),
            "session_id": "dsh_cold_test"
        }),
    )
    .await;
    assert_eq!(turn1["status"], json!("completed"), "turn1: {turn1}");
    pool1.shutdown_all().await;
    server1.abort();

    let (pool2, server2, base2, client2) = start_stack(&dir, &program, 2, 5_000).await;
    let turn2 = call_tool(
        &client2,
        &base2,
        "dsh_run",
        json!({
            "prompt": "second",
            "cwd": dir.path().to_string_lossy(),
            "session_id": "dsh_cold_test"
        }),
    )
    .await;
    assert_eq!(turn2["status"], json!("completed"), "turn2: {turn2}");
    let log_path = dir.path().join("resume_log.txt");
    let resume_log = std::fs::read_to_string(&log_path).expect("resume log exists");
    assert!(
        resume_log.contains("uuid-dsh-real-1234"),
        "expected persisted ACP UUID, got: {resume_log}"
    );
    assert!(
        !resume_log.contains("dsh_cold_test"),
        "must not send external session id to resume: {resume_log}"
    );
    pool2.shutdown_all().await;
    server2.abort();
}

#[tokio::test]
async fn r21_notification_with_sse_accept_returns_202() {
    let (dir, program) = spawn_mock_server("MODE_DEFAULT").await;
    let (pool, server, base, client) = start_stack(&dir, &program, 2, 5_000).await;
    let resp = client
        .post(format!("{base}/mcp/dsh"))
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .json(&json!({"jsonrpc": "2.0", "method": "notifications/initialized"}))
        .send()
        .await
        .expect("POST notification with SSE accept");
    assert_eq!(resp.status().as_u16(), 202);
    assert!(resp.text().await.unwrap_or_default().is_empty());
    pool.shutdown_all().await;
    server.abort();
}

#[tokio::test]
async fn r22_wait_any_disconnect_does_not_cancel_background_session() {
    let (dir, program) = spawn_mock_server("MODE_SLOW_FINISH").await;
    let (pool, server, base, client) = start_stack(&dir, &program, 2, 5_000).await;
    let spawned = call_tool(
        &client,
        &base,
        "dsh_spawn_batch",
        json!({
            "tasks": [{
                "prompt": "slow background task",
                "cwd": dir.path().to_string_lossy()
            }]
        }),
    )
    .await;
    let sid = spawned["session_ids"][0]
        .as_str()
        .expect("spawned session_id")
        .to_string();
    let _ = timeout(
        Duration::from_millis(150),
        call_tool(
            &client,
            &base,
            "dsh_wait_any",
            json!({ "session_ids": [sid], "timeout_ms": 10_000 }),
        ),
    )
    .await;

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    let mut final_status = String::new();
    while tokio::time::Instant::now() < deadline {
        let polled = call_tool(&client, &base, "dsh_poll", json!({ "session_ids": [sid] })).await;
        if let Some(status) = polled["sessions"][0]["status"].as_str() {
            final_status = status.to_string();
            if matches!(status, "completed" | "error" | "cancelled") {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(final_status, "completed", "session must finish cleanly");
    pool.shutdown_all().await;
    server.abort();
}
