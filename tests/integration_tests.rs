//! End-to-end integration tests for the DSH MCP Nexus gateway.
//!
//! Every test starts an isolated loopback server backed by a temporary SQLite
//! database and a dynamically generated Python ACP worker. No real `dsh`
//! binary, LLM, or external network access is required.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use dsh_mcp_nexus::build_app;
use dsh_mcp_nexus::config::{RuntimeConfig, DEFAULT_MAX_LIVE_WORKERS, DEFAULT_TIMEOUT_MS};
use dsh_mcp_nexus::events::EventBus;
use dsh_mcp_nexus::mcp::DEFAULT_PROTOCOL_VERSION;
use dsh_mcp_nexus::metrics::MetricsCollector;
use dsh_mcp_nexus::pool::WorkerPool;
use dsh_mcp_nexus::storage::Storage;
use futures_util::StreamExt;
use serde_json::{json, Value};
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;
use tower::ServiceExt;

/// A small, self-contained ACP worker used by every integration test.
///
/// It speaks newline-delimited JSON-RPC on stdin/stdout, performs the same
/// handshake as `dsh --profile acp`, and implements the test behaviours
/// selected by the prompt prefixes.
const MOCK_ACP_PY: &str = r##"#!/usr/bin/env python3
import json
import os
import select
import sys
import time

PID = os.getpid()
stdin_buffer = b""
sessions = set()
next_session_id = 0
next_reverse_id = 100000
active = None
pending_permissions = {}


def send(message):
    sys.stdout.write(json.dumps(message, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def read_line(timeout):
    global stdin_buffer
    deadline = time.monotonic() + timeout
    while True:
        newline = stdin_buffer.find(b"\n")
        if newline >= 0:
            raw = stdin_buffer[:newline]
            stdin_buffer = stdin_buffer[newline + 1:]
            return raw.decode("utf-8", "replace")
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return None
        try:
            readable, _, _ = select.select([0], [], [], remaining)
        except (OSError, ValueError):
            return None
        if not readable:
            return None
        try:
            chunk = os.read(0, 65536)
        except OSError:
            return None
        if not chunk:
            return ""
        stdin_buffer += chunk


def session_update(session_id, update):
    send({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {"sessionId": session_id, "update": update},
    })


def message_chunk(session_id, text, block_id):
    session_update(session_id, {
        "sessionUpdate": "agent_message_chunk",
        "blockId": block_id,
        "content": {"type": "text", "text": text},
    })


def thought_chunk(session_id, text, block_id):
    session_update(session_id, {
        "sessionUpdate": "agent_thought_chunk",
        "blockId": block_id,
        "content": {"type": "text", "text": text},
    })


def finish_active(stop_reason):
    global active
    if active is None:
        return
    request_id = active.get("request_id")
    permission_id = active.get("permission_id")
    active = None
    if permission_id is not None:
        pending_permissions.pop(permission_id, None)
    if request_id is not None:
        send({
            "jsonrpc": "2.0",
            "id": request_id,
            "result": {"stopReason": stop_reason},
        })


def prompt_text(params):
    text = ""
    for part in params.get("prompt") or []:
        if isinstance(part, dict) and part.get("type") == "text":
            text += str(part.get("text", ""))
    if not text:
        text = str(params.get("prompt", ""))
    return text


def start_prompt(request_id, params):
    global active, next_reverse_id
    session_id = str(params.get("sessionId", ""))
    text = prompt_text(params)
    block_base = "blk-%s-%s" % (PID, request_id)
    active = {
        "request_id": request_id,
        "session_id": session_id,
        "text": text,
        "mode": "echo",
        "deadline": None,
        "permission_id": None,
        "tool_name": "",
        "tool_call_id": "",
    }

    if text.startswith("SLEEP:"):
        try:
            milliseconds = int(text.split(":", 1)[1].split()[0])
        except (IndexError, ValueError):
            milliseconds = 0
        thought_chunk(session_id, "thinking: " + text, block_base + "-thought")
        message_chunk(session_id, "START:" + text + "|PID:" + str(PID), block_base + "-start")
        active["mode"] = "sleep"
        active["deadline"] = time.monotonic() + max(0, milliseconds) / 1000.0
        return

    if text.startswith("WRITE_TOOL:"):
        try:
            milliseconds = int(text.split(":", 1)[1].split()[0])
        except (IndexError, ValueError):
            milliseconds = 0
        tool_call_id = "call-%s-%s" % (PID, request_id)
        active["mode"] = "write"
        active["tool_call_id"] = tool_call_id
        active["deadline"] = time.monotonic() + max(0, milliseconds) / 1000.0
        session_update(session_id, {
            "sessionUpdate": "tool_call",
            "toolCallId": tool_call_id,
            "toolName": "edit_file",
            "status": "in_progress",
            "rawInput": {"path": "shared.txt", "content": "test"},
        })
        return

    if text.startswith("FAIL:"):
        detail = text.split(":", 1)[1].strip()
        sys.stderr.write("fatal: " + detail + "\n")
        sys.stderr.flush()
        time.sleep(0.25)
        raise SystemExit(2)

    if text.startswith("NEED_APPROVAL:"):
        tool_name = text.split(":", 1)[1].strip() or "run_command"
        permission_id = next_reverse_id
        next_reverse_id += 1
        active["mode"] = "approval"
        active["permission_id"] = permission_id
        active["tool_name"] = tool_name
        pending_permissions[permission_id] = active
        send({
            "jsonrpc": "2.0",
            "id": permission_id,
            "method": "session/request_permission",
            "params": {
                "sessionId": session_id,
                "toolCall": {
                    "toolCallId": "perm-%s-%s" % (PID, request_id),
                    "toolName": tool_name,
                    "kind": "execute",
                    "title": "Run " + tool_name,
                    "rawInput": {"command": "echo integration-test"},
                },
                "options": [
                    {
                        "optionId": "allow_once",
                        "name": "Allow once",
                        "kind": "allow_once",
                    },
                    {
                        "optionId": "reject_once",
                        "name": "Reject once",
                        "kind": "reject_once",
                    },
                ],
            },
        })
        return

    message_chunk(session_id, "ECHO:" + text + "|PID:" + str(PID), block_base + "-echo")
    finish_active("end_turn")


def tick():
    if active is None:
        return
    deadline = active.get("deadline")
    if deadline is None or time.monotonic() < deadline:
        return
    mode = active.get("mode")
    session_id = active.get("session_id", "")
    text = active.get("text", "")
    if mode == "sleep":
        message_chunk(
            session_id,
            "|END:" + text,
            "blk-%s-end" % PID,
        )
        finish_active("end_turn")
    elif mode == "write":
        tool_call_id = active.get("tool_call_id", "")
        session_update(session_id, {
            "sessionUpdate": "tool_call_update",
            "toolCallId": tool_call_id,
            "toolName": "edit_file",
            "status": "completed",
            "result": {"ok": True},
        })
        message_chunk(
            session_id,
            "WRITE_DONE:" + text + "|PID:" + str(PID),
            "blk-%s-write-end" % PID,
        )
        finish_active("end_turn")


def cancel_active():
    if active is None:
        return
    finish_active("cancelled")


def handle_permission_response(message):
    request_id = message.get("id")
    entry = pending_permissions.pop(request_id, None)
    if entry is None:
        return
    outcome = message.get("result", {}).get("outcome", {})
    decision = outcome.get("outcome") if isinstance(outcome, dict) else ""
    option = outcome.get("optionId", "") if isinstance(outcome, dict) else ""
    tool_name = entry.get("tool_name", "tool")
    if decision == "cancelled":
        finish_active("cancelled")
        return
    if "reject" in str(option).lower():
        message_chunk(entry.get("session_id", ""), "REJECTED:" + tool_name + "|PID:" + str(PID), "blk-%s-rejected" % PID)
    else:
        message_chunk(entry.get("session_id", ""), "APPROVED:" + tool_name + "|PID:" + str(PID), "blk-%s-approved" % PID)
    finish_active("end_turn")


def handle_message(message):
    if not isinstance(message, dict):
        return
    method = message.get("method")
    if method:
        if method == "initialize":
            send({
                "jsonrpc": "2.0",
                "id": message.get("id"),
                "result": {
                    "protocolVersion": 1,
                    "capabilities": {},
                    "agentInfo": {"name": "mock-acp", "version": "1.0"},
                },
            })
        elif method == "session/new":
            global next_session_id
            next_session_id += 1
            session_id = "mock-%s-%s" % (PID, next_session_id)
            sessions.add(session_id)
            send({
                "jsonrpc": "2.0",
                "id": message.get("id"),
                "result": {"sessionId": session_id},
            })
        elif method in ("session/load", "session/resume"):
            params = message.get("params") or {}
            session_id = str(params.get("sessionId") or "")
            if not session_id:
                next_session_id += 1
                session_id = "mock-%s-%s" % (PID, next_session_id)
            sessions.add(session_id)
            send({
                "jsonrpc": "2.0",
                "id": message.get("id"),
                "result": {"sessionId": session_id},
            })
        elif method == "session/prompt":
            start_prompt(message.get("id"), message.get("params") or {})
        elif method == "session/cancel":
            cancel_active()
        elif method == "session/close":
            cancel_active()
            if message.get("id") is not None:
                send({
                    "jsonrpc": "2.0",
                    "id": message["id"],
                    "result": {},
                })
        return

    if "id" in message and "result" in message:
        handle_permission_response(message)


def main():
    while True:
        line = read_line(0.02)
        if line == "":
            break
        if line is None:
            tick()
            continue
        try:
            message = json.loads(line)
        except ValueError:
            continue
        try:
            handle_message(message)
            tick()
        except (BrokenPipeError, KeyboardInterrupt):
            break


if __name__ == "__main__":
    try:
        main()
    except (BrokenPipeError, KeyboardInterrupt):
        pass
"##;

static NEXT_RPC_ID: AtomicU64 = AtomicU64::new(1);

fn test_workspace(tmpdir: &TempDir) -> String {
    let path = tmpdir.path().join("workspace");
    std::fs::create_dir_all(&path).expect("create test workspace");
    path.to_string_lossy().into_owned()
}

async fn spawn_test_server(
    max_concurrency: usize,
    ring_capacity: usize,
) -> (String, String, WorkerPool, TempDir) {
    spawn_test_server_with(max_concurrency, ring_capacity, None).await
}

async fn spawn_test_server_with(
    max_concurrency: usize,
    ring_capacity: usize,
    auth_token: Option<String>,
) -> (String, String, WorkerPool, TempDir) {
    let tmpdir = tempfile::tempdir().expect("create test tempdir");
    let script_path = tmpdir.path().join("mock_acp_worker.py");
    std::fs::write(&script_path, MOCK_ACP_PY).expect("write mock ACP script");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut permissions = std::fs::metadata(&script_path)
            .expect("read mock script metadata")
            .permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&script_path, permissions).expect("make mock script executable");
    }

    let config = RuntimeConfig {
        max_concurrency,
        spawn_jitter_ms: 0,
        max_live_workers: DEFAULT_MAX_LIVE_WORKERS.max(max_concurrency + 4),
        dsh_bin: script_path.to_string_lossy().to_string(),
        auth_token,
        exports_path: Some(tmpdir.path().join("exports.json")),
        ..RuntimeConfig::default()
    };

    let db_path = tmpdir.path().join("nexus-test.db");
    let storage = Storage::open(&db_path).expect("open test storage");
    let events = EventBus::new(storage.clone(), ring_capacity);
    let metrics = MetricsCollector::new();
    let pool = WorkerPool::new(config, storage, events, metrics);

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind loopback test listener");
    let address = listener.local_addr().expect("read test listener address");
    pool.set_bind_addr(address.to_string());
    let app = build_app(pool.clone());
    tokio::spawn(async move {
        axum::serve(listener, app)
            .await
            .expect("serve test gateway");
    });

    let base_url = format!("http://{address}");
    let ws_url = format!("ws://{address}/api/ws");
    (base_url, ws_url, pool, tmpdir)
}

async fn post_mcp(client: &reqwest::Client, base_url: &str, request: Value) -> Value {
    let response = client
        .post(format!("{base_url}/mcp/dsh"))
        .json(&request)
        .send()
        .await
        .expect("send MCP request");
    assert_eq!(
        response.status().as_u16(),
        200,
        "unexpected MCP HTTP status for request {request}"
    );
    let body: Value = response.json().await.expect("decode MCP response");
    assert!(
        body.get("error").is_none(),
        "MCP request returned a JSON-RPC error: {body}"
    );
    body
}

async fn mcp_tool(client: &reqwest::Client, base_url: &str, name: &str, arguments: Value) -> Value {
    let id = NEXT_RPC_ID.fetch_add(1, Ordering::SeqCst);
    let body = post_mcp(
        client,
        base_url,
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": {"name": name, "arguments": arguments},
        }),
    )
    .await;
    body.get("result")
        .cloned()
        .unwrap_or_else(|| panic!("MCP tools/call {name} returned no result: {body}"))
}

async fn scoped_mcp_tool(
    client: &reqwest::Client,
    base_url: &str,
    session_id: &str,
    name: &str,
    arguments: Value,
) -> Value {
    let id = NEXT_RPC_ID.fetch_add(1, Ordering::SeqCst);
    let response = client
        .post(format!("{base_url}/mcp/dsh/{session_id}"))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": {"name": name, "arguments": arguments},
        }))
        .send()
        .await
        .expect("send scoped MCP request");
    assert_eq!(
        response.status().as_u16(),
        200,
        "unexpected scoped MCP HTTP status for tool {name}"
    );
    let body: Value = response.json().await.expect("decode scoped MCP response");
    assert!(
        body.get("error").is_none(),
        "scoped MCP request returned a JSON-RPC error: {body}"
    );
    body.get("result")
        .cloned()
        .unwrap_or_else(|| panic!("scoped MCP tools/call {name} returned no result: {body}"))
}

async fn scoped_mcp_json(
    client: &reqwest::Client,
    base_url: &str,
    session_id: &str,
    request: Value,
) -> Value {
    let response = client
        .post(format!("{base_url}/mcp/dsh/{session_id}"))
        .json(&request)
        .send()
        .await
        .expect("send scoped MCP JSON request");
    assert_eq!(
        response.status().as_u16(),
        200,
        "unexpected scoped MCP HTTP status for request {request}"
    );
    response.json().await.expect("decode scoped MCP response")
}

fn total_sessions(snapshot: &Value) -> usize {
    ["sessions_active", "sessions_queued", "sessions_recent"]
        .iter()
        .filter_map(|key| snapshot.get(*key).and_then(Value::as_array))
        .map(Vec::len)
        .sum()
}

fn tool_result_json(result: &Value) -> Value {
    assert_eq!(
        result.get("isError").and_then(Value::as_bool),
        Some(false),
        "MCP tool reported an error: {result}"
    );
    let text = result
        .get("content")
        .and_then(Value::as_array)
        .and_then(|items| items.first())
        .and_then(|item| item.get("text"))
        .and_then(Value::as_str)
        .expect("MCP tool result must include text content");
    serde_json::from_str(text).expect("MCP tool result text must be valid JSON")
}

async fn get_snapshot(client: &reqwest::Client, base_url: &str) -> Value {
    let response = client
        .get(format!("{base_url}/api/snapshot"))
        .send()
        .await
        .expect("GET /api/snapshot");
    assert_eq!(
        response.status().as_u16(),
        200,
        "unexpected /api/snapshot status"
    );
    response
        .json()
        .await
        .expect("decode /api/snapshot response")
}

async fn wait_for_snapshot<F>(
    client: &reqwest::Client,
    base_url: &str,
    timeout: Duration,
    mut predicate: F,
) -> Value
where
    F: FnMut(&Value) -> bool,
{
    let started = Instant::now();
    loop {
        let snapshot = get_snapshot(client, base_url).await;
        if predicate(&snapshot) {
            return snapshot;
        }
        assert!(
            started.elapsed() <= timeout,
            "timed out waiting for snapshot condition; latest snapshot: {snapshot}"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

fn session_status(snapshot: &Value, session_id: &str) -> Option<String> {
    for key in ["sessions_active", "sessions_queued", "sessions_recent"] {
        if let Some(items) = snapshot.get(key).and_then(Value::as_array) {
            for item in items {
                if item.get("session_id").and_then(Value::as_str) == Some(session_id) {
                    return item
                        .get("status")
                        .and_then(Value::as_str)
                        .map(str::to_string);
                }
            }
        }
    }
    None
}

fn is_terminal_status(status: Option<&str>) -> bool {
    matches!(status, Some("completed" | "error" | "cancelled"))
}

async fn wait_for_sessions_terminal(
    client: &reqwest::Client,
    base_url: &str,
    session_ids: &[String],
    timeout: Duration,
) -> Value {
    wait_for_snapshot(client, base_url, timeout, |snapshot| {
        session_ids
            .iter()
            .all(|session_id| is_terminal_status(session_status(snapshot, session_id).as_deref()))
    })
    .await
}

async fn wait_for_pending_approval(
    client: &reqwest::Client,
    base_url: &str,
    excluded_request_id: Option<&str>,
    timeout: Duration,
) -> Value {
    let snapshot = wait_for_snapshot(client, base_url, timeout, |snapshot| {
        snapshot
            .get("pending_approvals")
            .and_then(Value::as_array)
            .map(|items| {
                items.iter().any(|item| {
                    item.get("request_id")
                        .and_then(Value::as_str)
                        .map(|request_id| Some(request_id) != excluded_request_id)
                        .unwrap_or(false)
                })
            })
            .unwrap_or(false)
    })
    .await;
    snapshot
        .get("pending_approvals")
        .and_then(Value::as_array)
        .and_then(|items| {
            items.iter().find(|item| {
                item.get("request_id")
                    .and_then(Value::as_str)
                    .map(|request_id| Some(request_id) != excluded_request_id)
                    .unwrap_or(false)
            })
        })
        .cloned()
        .expect("pending approval entry")
}

fn output_pid(output: &str) -> Option<u32> {
    let tail = output.split("PID:").nth(1)?;
    let digits: String = tail.chars().take_while(char::is_ascii_digit).collect();
    digits.parse::<u32>().ok()
}

fn message_deltas(events: &[Value]) -> String {
    let mut text = String::new();
    for event in events {
        if event.get("type").and_then(Value::as_str) != Some("session_update") {
            continue;
        }
        if let Some(delta) = event
            .get("payload")
            .and_then(|payload| payload.get("delta"))
            .and_then(Value::as_str)
        {
            text.push_str(delta);
        }
    }
    text
}

async fn session_history(client: &reqwest::Client, base_url: &str, session_id: &str) -> Vec<Value> {
    let result = mcp_tool(
        client,
        base_url,
        "dsh_history",
        json!({"session_id": session_id, "limit": 500}),
    )
    .await;
    let history = tool_result_json(&result);
    history
        .get("events")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

async fn next_ws_json<S>(ws: &mut S, timeout: Duration) -> Option<Value>
where
    S: futures_util::Stream<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin,
{
    let deadline = Instant::now() + timeout;
    loop {
        let remaining = deadline.checked_duration_since(Instant::now())?;
        match tokio::time::timeout(remaining, ws.next()).await {
            Ok(Some(Ok(Message::Text(text)))) => {
                if let Ok(value) = serde_json::from_str::<Value>(text.as_str()) {
                    return Some(value);
                }
            }
            Ok(Some(Ok(Message::Binary(bytes)))) => {
                if let Ok(value) = serde_json::from_slice::<Value>(&bytes) {
                    return Some(value);
                }
            }
            Ok(Some(Ok(Message::Close(_)))) | Ok(None) => return None,
            Ok(Some(Ok(_))) => continue,
            Ok(Some(Err(_))) | Err(_) => return None,
        }
    }
}

async fn oneshot_status(
    app: axum::Router,
    host: &str,
    origin: Option<&str>,
    sec_fetch_site: Option<&str>,
) -> StatusCode {
    let mut builder = Request::builder()
        .method("GET")
        .uri("/api/snapshot")
        .header(header::HOST, host);
    if let Some(origin) = origin {
        builder = builder.header(header::ORIGIN, origin);
    }
    if let Some(sec_fetch_site) = sec_fetch_site {
        builder = builder.header("sec-fetch-site", sec_fetch_site);
    }
    let request = builder.body(Body::empty()).expect("build oneshot request");
    app.oneshot(request)
        .await
        .expect("execute oneshot request")
        .status()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn test_eight_way_concurrent_run_and_batch() {
    let (base_url, _ws_url, pool, tmpdir) = spawn_test_server(8, 128).await;
    let client = reqwest::Client::new();
    let cwd = test_workspace(&tmpdir);
    let started = Instant::now();

    let run_tokens: Vec<String> = (0..4).map(|index| format!("RUN-{index}-TOKEN")).collect();
    let mut run_handles = Vec::new();
    for token in &run_tokens {
        let client = client.clone();
        let base_url = base_url.clone();
        let cwd = cwd.clone();
        let token = token.clone();
        run_handles.push(tokio::spawn(async move {
            let result = mcp_tool(
                &client,
                &base_url,
                "dsh_run",
                json!({"prompt": format!("SLEEP:250 {token}"), "cwd": cwd}),
            )
            .await;
            (token, tool_result_json(&result))
        }));
    }

    let batch_tokens: Vec<String> = (0..4).map(|index| format!("BATCH-{index}-TOKEN")).collect();
    let tasks: Vec<Value> = batch_tokens
        .iter()
        .map(|token| json!({"prompt": format!("SLEEP:250 {token}"), "cwd": cwd.clone()}))
        .collect();
    let spawned = tool_result_json(
        &mcp_tool(
            &client,
            &base_url,
            "dsh_spawn_batch",
            json!({"batch_id": "batch-eight-way", "tasks": tasks}),
        )
        .await,
    );
    let batch_id = spawned["batch_id"].as_str().expect("batch id").to_string();
    let batch_session_ids: Vec<String> = spawned["session_ids"]
        .as_array()
        .expect("batch session ids")
        .iter()
        .map(|value| value.as_str().expect("session id").to_string())
        .collect();
    assert_eq!(batch_session_ids.len(), 4);

    let wait = tool_result_json(
        &mcp_tool(
            &client,
            &base_url,
            "dsh_wait_any",
            json!({"batch_id": batch_id, "timeout_ms": 15_000}),
        )
        .await,
    );
    assert_eq!(wait["timed_out"].as_bool(), Some(false));

    for handle in run_handles {
        let (token, result) = handle.await.expect("join dsh_run task");
        assert_eq!(result["status"].as_str(), Some("completed"));
        let output = result["output"].as_str().unwrap_or_default();
        assert!(
            output.contains(&token),
            "missing {token} in output: {output}"
        );
        for other in &run_tokens {
            if other != &token {
                assert!(
                    !output.contains(other),
                    "cross-stream output in {token}: {output}"
                );
            }
        }
    }

    wait_for_sessions_terminal(
        &client,
        &base_url,
        &batch_session_ids,
        Duration::from_secs(10),
    )
    .await;
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_millis(1_800),
        "8-way execution took {elapsed:?}; expected concurrent completion well below the serial 2s total"
    );

    for (index, session_id) in batch_session_ids.iter().enumerate() {
        let events = session_history(&client, &base_url, session_id).await;
        let output = message_deltas(&events);
        assert!(
            output.contains(&batch_tokens[index]),
            "missing batch token {} in output: {output}",
            batch_tokens[index]
        );
        for other in &batch_tokens {
            if other != &batch_tokens[index] {
                assert!(
                    !output.contains(other),
                    "cross-stream batch output in {session_id}: {output}"
                );
            }
        }
    }

    pool.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn test_same_session_strictly_serialized() {
    let (base_url, _ws_url, pool, tmpdir) = spawn_test_server(4, 64).await;
    let client = reqwest::Client::new();
    let cwd = test_workspace(&tmpdir);
    let session_id = "session-serial-integration".to_string();

    let first_client = client.clone();
    let first_base = base_url.clone();
    let first_cwd = cwd.clone();
    let first_session = session_id.clone();
    let first = tokio::spawn(async move {
        let result = mcp_tool(
            &first_client,
            &first_base,
            "dsh_run",
            json!({
                "prompt": "SLEEP:200 FIRST-TOKEN",
                "session_id": first_session,
                "cwd": first_cwd,
            }),
        )
        .await;
        (tool_result_json(&result), Instant::now())
    });

    wait_for_snapshot(&client, &base_url, Duration::from_secs(5), |snapshot| {
        session_status(snapshot, &session_id).as_deref() == Some("thinking")
    })
    .await;

    let second_client = client.clone();
    let second_base = base_url.clone();
    let second_cwd = cwd.clone();
    let second_session = session_id.clone();
    let second = tokio::spawn(async move {
        let result = mcp_tool(
            &second_client,
            &second_base,
            "dsh_run",
            json!({
                "prompt": "SECOND-TOKEN",
                "session_id": second_session,
                "cwd": second_cwd,
            }),
        )
        .await;
        (tool_result_json(&result), Instant::now())
    });

    let (first_result, first_finished) = first.await.expect("join first run");
    let (second_result, second_finished) = second.await.expect("join second run");
    assert!(
        second_finished >= first_finished,
        "second same-session run completed before the first"
    );

    assert_eq!(first_result["status"].as_str(), Some("completed"));
    assert_eq!(second_result["status"].as_str(), Some("completed"));
    let first_output = first_result["output"].as_str().unwrap_or_default();
    let second_output = second_result["output"].as_str().unwrap_or_default();
    assert!(first_output.contains("FIRST-TOKEN"));
    assert!(!first_output.contains("SECOND-TOKEN"));
    assert!(second_output.contains("SECOND-TOKEN"));
    assert!(!second_output.contains("FIRST-TOKEN"));

    let first_pid = output_pid(first_output).expect("first output pid");
    let second_pid = output_pid(second_output).expect("second output pid");
    assert_eq!(
        first_pid, second_pid,
        "same session should reuse its live worker after the first turn"
    );
    assert!(
        first_result["duration_ms"].as_i64().unwrap_or(0) >= 200,
        "first run did not include the SLEEP duration: {first_result}"
    );
    assert!(
        second_result["duration_ms"].as_i64().unwrap_or(i64::MAX) < 300,
        "second run was delayed beyond its own execution: {second_result}"
    );

    pool.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn test_jsonrpc_batch_concurrent_execution() {
    let (base_url, _ws_url, pool, tmpdir) = spawn_test_server(8, 128).await;
    let client = reqwest::Client::new();
    let cwd = test_workspace(&tmpdir);
    let tokens: Vec<String> = (0..4).map(|index| format!("BATCH-RPC-{index}")).collect();
    let requests: Vec<Value> = tokens
        .iter()
        .enumerate()
        .map(|(index, token)| {
            json!({
                "jsonrpc": "2.0",
                "id": index + 1,
                "method": "tools/call",
                "params": {
                    "name": "dsh_run",
                    "arguments": {"prompt": format!("SLEEP:400 {token}"), "cwd": cwd.clone()},
                },
            })
        })
        .collect();

    let started = Instant::now();
    let body = post_mcp(&client, &base_url, Value::Array(requests)).await;
    let elapsed = started.elapsed();
    let responses = body
        .as_array()
        .expect("JSON-RPC batch must return an array");
    assert_eq!(responses.len(), 4);
    for (index, response) in responses.iter().enumerate() {
        assert!(
            response.get("error").is_none(),
            "batch item error: {response}"
        );
        let result = response.get("result").expect("batch item result");
        let run = tool_result_json(result);
        assert_eq!(run["status"].as_str(), Some("completed"));
        let output = run["output"].as_str().unwrap_or_default();
        assert!(output.contains(&tokens[index]));
        for other in &tokens {
            if other != &tokens[index] {
                assert!(!output.contains(other), "batch cross-stream: {output}");
            }
        }
    }
    assert!(
        elapsed < Duration::from_millis(1_500),
        "JSON-RPC batch took {elapsed:?}; expected four 400ms runs to execute concurrently"
    );

    pool.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn test_graceful_drain_eight_to_four() {
    let (base_url, _ws_url, pool, tmpdir) = spawn_test_server(8, 128).await;
    let client = reqwest::Client::new();
    let cwd = test_workspace(&tmpdir);

    let tasks: Vec<Value> = (0..8)
        .map(|index| json!({"prompt": format!("SLEEP:600 DRAIN-{index}"), "cwd": cwd.clone()}))
        .collect();
    let first_batch = tool_result_json(
        &mcp_tool(
            &client,
            &base_url,
            "dsh_spawn_batch",
            json!({"batch_id": "batch-drain-first", "tasks": tasks}),
        )
        .await,
    );
    let first_ids: Vec<String> = first_batch["session_ids"]
        .as_array()
        .expect("first batch ids")
        .iter()
        .map(|value| value.as_str().expect("session id").to_string())
        .collect();
    assert_eq!(first_ids.len(), 8);

    wait_for_snapshot(&client, &base_url, Duration::from_secs(8), |snapshot| {
        snapshot
            .get("sessions_active")
            .and_then(Value::as_array)
            .map(|items| items.len() >= 8)
            .unwrap_or(false)
    })
    .await;

    let patch_response = client
        .patch(format!("{base_url}/api/config/concurrency"))
        .json(&json!({"max_concurrency": 4}))
        .send()
        .await
        .expect("PATCH /api/config/concurrency");
    assert_eq!(patch_response.status().as_u16(), 200);
    let patch: Value = patch_response
        .json()
        .await
        .expect("decode concurrency patch response");
    assert_eq!(patch["max_concurrency"].as_u64(), Some(4));
    assert_eq!(patch["draining"].as_bool(), Some(true));
    assert!(
        patch["running"].as_u64().unwrap_or(0) >= 4,
        "expected a draining running count: {patch}"
    );

    let drained =
        wait_for_sessions_terminal(&client, &base_url, &first_ids, Duration::from_secs(15)).await;
    for session_id in &first_ids {
        assert_eq!(
            session_status(&drained, session_id).as_deref(),
            Some("completed"),
            "running task {session_id} was not completed during graceful drain"
        );
    }

    let follow_tasks: Vec<Value> = (0..6)
        .map(|index| json!({"prompt": format!("SLEEP:300 FOLLOW-{index}"), "cwd": cwd.clone()}))
        .collect();
    let follow_batch = tool_result_json(
        &mcp_tool(
            &client,
            &base_url,
            "dsh_spawn_batch",
            json!({"batch_id": "batch-drain-follow", "tasks": follow_tasks}),
        )
        .await,
    );
    let follow_ids: Vec<String> = follow_batch["session_ids"]
        .as_array()
        .expect("follow batch ids")
        .iter()
        .map(|value| value.as_str().expect("session id").to_string())
        .collect();

    let started = Instant::now();
    let mut max_running = 0usize;
    loop {
        let snapshot = get_snapshot(&client, &base_url).await;
        let running = snapshot
            .get("sessions_active")
            .and_then(Value::as_array)
            .map(|items| items.len())
            .unwrap_or(0);
        max_running = max_running.max(running);
        if follow_ids
            .iter()
            .all(|session_id| is_terminal_status(session_status(&snapshot, session_id).as_deref()))
        {
            break;
        }
        assert!(
            started.elapsed() < Duration::from_secs(15),
            "follow-up batch did not finish; snapshot: {snapshot}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        max_running <= 4,
        "new submissions exceeded max_concurrency=4: observed {max_running}"
    );
    assert!(max_running >= 1, "new submissions never ran");

    let final_snapshot = get_snapshot(&client, &base_url).await;
    assert_eq!(
        final_snapshot["config"]["max_concurrency"].as_u64(),
        Some(4)
    );

    pool.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn test_cancel_and_permission_resolve_race() {
    let (base_url, _ws_url, pool, tmpdir) = spawn_test_server(4, 128).await;
    let client = reqwest::Client::new();
    let cwd = test_workspace(&tmpdir);

    let run_client = client.clone();
    let run_base = base_url.clone();
    let run_cwd = cwd.clone();
    let cancelled_run = tokio::spawn(async move {
        let result = mcp_tool(
            &run_client,
            &run_base,
            "dsh_run",
            json!({
                "prompt": "NEED_APPROVAL:run_command",
                "cwd": run_cwd,
                "timeout_ms": 15_000,
            }),
        )
        .await;
        tool_result_json(&result)
    });

    let approval =
        wait_for_pending_approval(&client, &base_url, None, Duration::from_secs(8)).await;
    let session_id = approval["session_id"]
        .as_str()
        .expect("approval session id")
        .to_string();
    let request_id = approval["request_id"]
        .as_str()
        .expect("approval request id")
        .to_string();
    assert_eq!(approval["tool_name"].as_str(), Some("run_command"));

    let cancel_response = client
        .post(format!("{base_url}/api/sessions/{session_id}/cancel"))
        .json(&json!({"reason": "integration-cancel-race"}))
        .send()
        .await
        .expect("POST cancel");
    assert_eq!(cancel_response.status().as_u16(), 200);
    let cancel_body: Value = cancel_response
        .json()
        .await
        .expect("decode cancel response");
    assert!(
        matches!(
            cancel_body["status"].as_str(),
            Some("cancelling" | "cancelled")
        ),
        "unexpected cancel status: {cancel_body}"
    );

    let resolve_response = client
        .post(format!("{base_url}/api/approvals/{request_id}/resolve"))
        .json(&json!({
            "decision": "allow_once",
            "client_action_id": "integration-race-action-1",
        }))
        .send()
        .await
        .expect("POST late approval resolution");
    let resolve_status = resolve_response.status().as_u16();
    let resolve_body = resolve_response.text().await.unwrap_or_default();
    assert_eq!(
        resolve_status, 409,
        "late approval resolution should be 409 Conflict: {resolve_body}"
    );
    let lower = resolve_body.to_ascii_lowercase();
    assert!(
        lower.contains("expired_cancelled") || lower.contains("expired"),
        "409 body should describe expired_cancelled: {resolve_body}"
    );

    let cancelled_result = tokio::time::timeout(Duration::from_secs(10), cancelled_run)
        .await
        .expect("cancel/permission race deadlocked")
        .expect("join cancelled run");
    assert_eq!(cancelled_result["status"].as_str(), Some("cancelled"));

    let allow_client = client.clone();
    let allow_base = base_url.clone();
    let allow_cwd = cwd.clone();
    let allowed_run = tokio::spawn(async move {
        let result = mcp_tool(
            &allow_client,
            &allow_base,
            "dsh_run",
            json!({
                "prompt": "NEED_APPROVAL:run_command",
                "cwd": allow_cwd,
                "timeout_ms": 15_000,
            }),
        )
        .await;
        tool_result_json(&result)
    });

    let second_approval = wait_for_pending_approval(
        &client,
        &base_url,
        Some(&request_id),
        Duration::from_secs(8),
    )
    .await;
    let second_request_id = second_approval["request_id"]
        .as_str()
        .expect("second approval request id");
    let allowed_response = client
        .post(format!(
            "{base_url}/api/approvals/{second_request_id}/resolve"
        ))
        .json(&json!({
            "decision": "allow_once",
            "client_action_id": "integration-race-action-2",
        }))
        .send()
        .await
        .expect("POST allow approval resolution");
    assert_eq!(allowed_response.status().as_u16(), 200);
    let allowed_body: Value = allowed_response
        .json()
        .await
        .expect("decode allow response");
    assert_eq!(allowed_body["decision"].as_str(), Some("allow_once"));

    let allowed_result = tokio::time::timeout(Duration::from_secs(10), allowed_run)
        .await
        .expect("allow path deadlocked")
        .expect("join allowed run");
    assert_eq!(allowed_result["status"].as_str(), Some("completed"));
    assert!(
        allowed_result["output"]
            .as_str()
            .unwrap_or_default()
            .contains("APPROVED"),
        "allow path did not produce APPROVED output: {allowed_result}"
    );

    pool.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn test_ws_last_event_id_replay_and_gap_exceeded() {
    let (base_url, ws_url, pool, tmpdir) = spawn_test_server(2, 8).await;
    let client = reqwest::Client::new();
    let cwd = test_workspace(&tmpdir);

    let echo = tool_result_json(
        &mcp_tool(
            &client,
            &base_url,
            "dsh_run",
            json!({"prompt": "ECHO-SEQ", "cwd": cwd}),
        )
        .await,
    );
    assert_eq!(echo["status"].as_str(), Some("completed"));

    let snapshot = get_snapshot(&client, &base_url).await;
    let latest_seq = snapshot["snapshot_seq"].as_u64().expect("snapshot seq");
    assert!(
        latest_seq >= 3,
        "expected several lifecycle events, got seq {latest_seq}"
    );
    let last_event_id = latest_seq - 2;

    let (mut ws, _) =
        tokio_tungstenite::connect_async(format!("{ws_url}?last_event_id={last_event_id}"))
            .await
            .expect("connect replay websocket");
    let mut saw_replay_start = false;
    let mut saw_replay_end = false;
    let mut replayed_frames = 0usize;
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        let Some(event) = next_ws_json(&mut ws, Duration::from_millis(500)).await else {
            continue;
        };
        if event.get("type").and_then(Value::as_str) == Some("sync_control") {
            match event["payload"]["phase"].as_str() {
                Some("replay_start") => saw_replay_start = true,
                Some("replay_end") => {
                    saw_replay_end = true;
                    break;
                }
                Some("gap_exceeded") => panic!("unexpected gap_exceeded during replay: {event}"),
                _ => {}
            }
        } else if event.get("seq_id").and_then(Value::as_u64).unwrap_or(0) > last_event_id {
            replayed_frames += 1;
        }
    }
    assert!(saw_replay_start, "missing sync_control replay_start");
    assert!(saw_replay_end, "missing sync_control replay_end");
    assert!(
        replayed_frames >= 1,
        "replay_start/replay_end contained no replayed event frames"
    );
    drop(ws);

    for index in 0..16 {
        pool.events()
            .publish("test_gap_fill", None, None, json!({"index": index}));
    }
    assert!(
        pool.events().latest_seq() > latest_seq + 8,
        "not enough events to evict the ring buffer"
    );

    let (mut gap_ws, _) = tokio_tungstenite::connect_async(format!("{ws_url}?last_event_id=1"))
        .await
        .expect("connect gap websocket");
    let mut gap_phase: Option<String> = None;
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        let Some(event) = next_ws_json(&mut gap_ws, Duration::from_millis(500)).await else {
            continue;
        };
        if event.get("type").and_then(Value::as_str) == Some("sync_control") {
            gap_phase = event["payload"]["phase"].as_str().map(str::to_string);
            break;
        }
    }
    assert_eq!(
        gap_phase.as_deref(),
        Some("gap_exceeded"),
        "old last_event_id should produce sync_control gap_exceeded"
    );
    drop(gap_ws);

    pool.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_host_and_origin_security_middleware() {
    let (_base_url, _ws_url, pool, _tmpdir) = spawn_test_server(2, 16).await;
    let app = build_app(pool.clone());

    assert_eq!(
        oneshot_status(app.clone(), "127.0.0.1:3081", None, None).await,
        StatusCode::OK,
        "valid loopback Host should be allowed"
    );
    assert_eq!(
        oneshot_status(app.clone(), "evil.example.com", None, None).await,
        StatusCode::FORBIDDEN,
        "non-loopback Host should be forbidden"
    );
    assert_eq!(
        oneshot_status(
            app.clone(),
            "127.0.0.1:3081",
            Some("https://evil.example.com"),
            None
        )
        .await,
        StatusCode::FORBIDDEN,
        "non-loopback Origin should be forbidden"
    );
    assert_eq!(
        oneshot_status(app.clone(), "127.0.0.1:3081", None, Some("cross-site")).await,
        StatusCode::FORBIDDEN,
        "cross-site Sec-Fetch-Site should be forbidden"
    );
    assert_eq!(
        oneshot_status(
            app,
            "127.0.0.1:3081",
            Some("http://127.0.0.1:3081"),
            Some("same-origin")
        )
        .await,
        StatusCode::OK,
        "loopback Origin and same-origin requests should be allowed"
    );

    pool.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn test_all_ten_mcp_tools_and_40min_default_timeout() {
    let (base_url, _ws_url, pool, tmpdir) = spawn_test_server(4, 128).await;
    let client = reqwest::Client::new();
    let cwd = test_workspace(&tmpdir);

    let tools_body = post_mcp(
        &client,
        &base_url,
        json!({"jsonrpc": "2.0", "id": 9_001, "method": "tools/list"}),
    )
    .await;
    let tools = tools_body["result"]["tools"]
        .as_array()
        .expect("tools/list result");
    let names: Vec<&str> = tools
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    let expected = [
        "dsh_run",
        "dsh_sessions",
        "dsh_history",
        "dsh_tools",
        "dsh_models",
        "dsh_cancel",
        "dsh_status",
        "dsh_spawn_batch",
        "dsh_poll",
        "dsh_wait_any",
    ];
    assert_eq!(names.len(), 10, "unexpected tool count: {names:?}");
    for expected_name in expected {
        assert!(
            names.contains(&expected_name),
            "missing MCP tool {expected_name}"
        );
    }

    let status = tool_result_json(&mcp_tool(&client, &base_url, "dsh_status", json!({})).await);
    assert_eq!(
        status["default_timeout_ms"].as_u64(),
        Some(DEFAULT_TIMEOUT_MS),
        "dsh_status default timeout mismatch"
    );
    assert_eq!(status["tool_count"].as_u64(), Some(10));

    let echo = tool_result_json(
        &mcp_tool(
            &client,
            &base_url,
            "dsh_run",
            json!({"prompt": "ECHO-ALL-TOOLS", "cwd": cwd.clone()}),
        )
        .await,
    );
    assert_eq!(echo["status"].as_str(), Some("completed"));

    let spawned = tool_result_json(
        &mcp_tool(
            &client,
            &base_url,
            "dsh_spawn_batch",
            json!({
                "batch_id": "batch-tools-flow",
                "tasks": [
                    {"prompt": "ECHO-ONE", "cwd": cwd.clone()},
                    {"prompt": "SLEEP:80 ECHO-TWO", "cwd": cwd.clone()},
                ],
            }),
        )
        .await,
    );
    let batch_id = spawned["batch_id"].as_str().expect("batch id").to_string();
    let session_ids: Vec<String> = spawned["session_ids"]
        .as_array()
        .expect("batch session ids")
        .iter()
        .map(|value| value.as_str().expect("session id").to_string())
        .collect();
    assert_eq!(session_ids.len(), 2);

    let poll = tool_result_json(
        &mcp_tool(
            &client,
            &base_url,
            "dsh_poll",
            json!({"batch_id": batch_id.clone()}),
        )
        .await,
    );
    assert_eq!(
        poll["sessions"].as_array().map(|items| items.len()),
        Some(2)
    );

    let wait = tool_result_json(
        &mcp_tool(
            &client,
            &base_url,
            "dsh_wait_any",
            json!({"batch_id": batch_id, "timeout_ms": 15_000}),
        )
        .await,
    );
    assert_eq!(wait["timed_out"].as_bool(), Some(false));
    assert!(wait["ready"]
        .as_array()
        .map(|items| !items.is_empty())
        .unwrap_or(false));
    wait_for_sessions_terminal(&client, &base_url, &session_ids, Duration::from_secs(10)).await;

    let sessions =
        tool_result_json(&mcp_tool(&client, &base_url, "dsh_sessions", json!({"limit": 50})).await);
    let session_items = sessions["items"].as_array().expect("session items");
    for session_id in &session_ids {
        assert!(
            session_items
                .iter()
                .any(|item| item["session_id"].as_str() == Some(session_id)),
            "dsh_sessions did not include {session_id}"
        );
    }

    let events = session_history(&client, &base_url, &session_ids[0]).await;
    assert!(
        message_deltas(&events).contains("ECHO-ONE"),
        "dsh_history did not return the first task output"
    );

    let tools_result =
        tool_result_json(&mcp_tool(&client, &base_url, "dsh_tools", json!({})).await);
    assert_eq!(tools_result["count"].as_u64(), Some(10));

    let models_result =
        tool_result_json(&mcp_tool(&client, &base_url, "dsh_models", json!({})).await);
    assert_eq!(
        models_result["default_timeout_ms"].as_u64(),
        Some(DEFAULT_TIMEOUT_MS)
    );

    let cancel_spawn = tool_result_json(
        &mcp_tool(
            &client,
            &base_url,
            "dsh_spawn_batch",
            json!({
                "tasks": [{"prompt": "SLEEP:5000 CANCEL-ME", "cwd": cwd.clone()}],
            }),
        )
        .await,
    );
    let cancel_session = cancel_spawn["session_ids"]
        .as_array()
        .and_then(|items| items.first())
        .and_then(Value::as_str)
        .expect("cancel session id")
        .to_string();
    let cancel_result = tool_result_json(
        &mcp_tool(
            &client,
            &base_url,
            "dsh_cancel",
            json!({"session_id": cancel_session.clone(), "reason": "integration-test"}),
        )
        .await,
    );
    assert!(
        matches!(
            cancel_result["status"].as_str(),
            Some("cancelling" | "cancelled")
        ),
        "unexpected dsh_cancel status: {cancel_result}"
    );
    let final_snapshot =
        wait_for_snapshot(&client, &base_url, Duration::from_secs(10), |snapshot| {
            is_terminal_status(session_status(snapshot, &cancel_session).as_deref())
        })
        .await;
    assert_eq!(
        session_status(&final_snapshot, &cancel_session).as_deref(),
        Some("cancelled")
    );

    pool.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn test_same_cwd_write_conflict_detection() {
    let (base_url, _ws_url, pool, tmpdir) = spawn_test_server(4, 128).await;
    let client = reqwest::Client::new();
    let shared_dir = tmpdir.path().join("shared-workspace");
    std::fs::create_dir_all(&shared_dir).expect("create shared workspace");
    let canonical_shared = std::fs::canonicalize(&shared_dir)
        .expect("canonicalize shared workspace")
        .to_string_lossy()
        .into_owned();
    let shared_cwd = shared_dir.to_string_lossy().into_owned();

    let write_client = client.clone();
    let write_base = base_url.clone();
    let write_cwd = shared_cwd.clone();
    let write_task = tokio::spawn(async move {
        let result = mcp_tool(
            &write_client,
            &write_base,
            "dsh_run",
            json!({"prompt": "WRITE_TOOL:400 WRITE-TOKEN", "cwd": write_cwd}),
        )
        .await;
        tool_result_json(&result)
    });
    let sleep_client = client.clone();
    let sleep_base = base_url.clone();
    let sleep_cwd = shared_cwd;
    let sleep_task = tokio::spawn(async move {
        let result = mcp_tool(
            &sleep_client,
            &sleep_base,
            "dsh_run",
            json!({"prompt": "SLEEP:400 SLEEP-TOKEN", "cwd": sleep_cwd}),
        )
        .await;
        tool_result_json(&result)
    });

    let snapshot = wait_for_snapshot(&client, &base_url, Duration::from_secs(8), |snapshot| {
        snapshot
            .get("conflicts")
            .and_then(Value::as_array)
            .map(|conflicts| {
                conflicts.iter().any(|conflict| {
                    conflict["severity"].as_str() == Some("write_risk")
                        && conflict["cwd"].as_str() == Some(canonical_shared.as_str())
                        && conflict["session_ids"]
                            .as_array()
                            .map(|ids| ids.len() >= 2)
                            .unwrap_or(false)
                })
            })
            .unwrap_or(false)
    })
    .await;
    let conflict = snapshot["conflicts"]
        .as_array()
        .and_then(|conflicts| {
            conflicts.iter().find(|conflict| {
                conflict["severity"].as_str() == Some("write_risk")
                    && conflict["cwd"].as_str() == Some(canonical_shared.as_str())
            })
        })
        .expect("write_risk conflict");
    assert_eq!(
        conflict["workspace_key"].as_str(),
        Some(canonical_shared.as_str())
    );

    let write_result = write_task.await.expect("join write task");
    let sleep_result = sleep_task.await.expect("join sleep task");
    assert_eq!(write_result["status"].as_str(), Some("completed"));
    assert_eq!(sleep_result["status"].as_str(), Some("completed"));
    assert!(write_result["output"]
        .as_str()
        .unwrap_or_default()
        .contains("WRITE-TOKEN"));
    assert!(sleep_result["output"]
        .as_str()
        .unwrap_or_default()
        .contains("SLEEP-TOKEN"));

    pool.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn test_spawn_batch_wait_modes_none_any_all() {
    let (base_url, _ws_url, pool, tmpdir) = spawn_test_server(4, 128).await;
    let client = reqwest::Client::new();
    let cwd = test_workspace(&tmpdir);

    let before_invalid = get_snapshot(&client, &base_url).await;
    let invalid = mcp_tool(
        &client,
        &base_url,
        "dsh_spawn_batch",
        json!({
            "wait_mode": "sometimes",
            "tasks": [{"prompt": "ECHO INVALID-MODE", "cwd": cwd.clone()}],
        }),
    )
    .await;
    assert_eq!(invalid["isError"].as_bool(), Some(true));
    assert!(
        invalid["content"][0]["text"]
            .as_str()
            .unwrap_or_default()
            .contains("invalid wait_mode"),
        "invalid wait_mode error was not descriptive: {invalid}"
    );
    let after_invalid = get_snapshot(&client, &base_url).await;
    assert_eq!(
        total_sessions(&after_invalid),
        total_sessions(&before_invalid),
        "an invalid wait_mode must not spawn any session"
    );

    let none = tool_result_json(
        &mcp_tool(
            &client,
            &base_url,
            "dsh_spawn_batch",
            json!({
                "tasks": [
                    {"prompt": "ECHO NONE-0", "cwd": cwd.clone()},
                    {"prompt": "SLEEP:40 NONE-1", "cwd": cwd.clone()},
                ],
            }),
        )
        .await,
    );
    assert!(
        none.get("wait_mode").is_none(),
        "wait_mode=none must stay backward compatible: {none}"
    );
    assert_eq!(none["total"].as_u64(), Some(2));
    assert_eq!(none["session_ids"].as_array().map(Vec::len), Some(2));

    let any = tool_result_json(
        &mcp_tool(
            &client,
            &base_url,
            "dsh_spawn_batch",
            json!({
                "wait_mode": "any",
                "wait_timeout_ms": 20_000,
                "tasks": [
                    {"prompt": "SLEEP:80 ANY-FAST", "cwd": cwd.clone()},
                    {"prompt": "SLEEP:1500 ANY-SLOW", "cwd": cwd.clone()},
                ],
            }),
        )
        .await,
    );
    assert_eq!(any["wait_mode"].as_str(), Some("any"));
    assert_eq!(any["timed_out"].as_bool(), Some(false));
    assert_eq!(any["total"].as_u64(), Some(2));
    assert_eq!(any["session_ids"].as_array().map(Vec::len), Some(2));
    assert!(
        any["ready"]
            .as_array()
            .map(|items| !items.is_empty())
            .unwrap_or(false),
        "wait_mode=any returned no ready sessions: {any}"
    );
    assert!(
        any["completed"].as_u64().unwrap_or(0) >= 1,
        "wait_mode=any did not report a completed session: {any}"
    );

    let tokens = ["ALL-TOKEN-0", "ALL-TOKEN-1", "ALL-TOKEN-2"];
    let all = tool_result_json(
        &mcp_tool(
            &client,
            &base_url,
            "dsh_spawn_batch",
            json!({
                "wait_mode": "all",
                "wait_timeout_ms": 20_000,
                "tasks": [
                    {"prompt": "ECHO ALL-TOKEN-0", "cwd": cwd.clone()},
                    {"prompt": "SLEEP:60 ALL-TOKEN-1", "cwd": cwd.clone()},
                    {"prompt": "SLEEP:120 ALL-TOKEN-2", "cwd": cwd.clone()},
                ],
            }),
        )
        .await,
    );
    assert_eq!(all["wait_mode"].as_str(), Some("all"));
    assert_eq!(all["timed_out"].as_bool(), Some(false));
    assert_eq!(all["total"].as_u64(), Some(3));
    assert_eq!(all["completed"].as_u64(), Some(3));
    assert_eq!(all["failed"].as_u64(), Some(0));
    assert_eq!(all["cancelled"].as_u64(), Some(0));
    assert_eq!(all["running"].as_u64(), Some(0));
    assert_eq!(all["session_ids"].as_array().map(Vec::len), Some(3));
    let results = all["results"].as_array().expect("wait_mode=all results");
    assert_eq!(results.len(), 3);
    for (index, result) in results.iter().enumerate() {
        assert_eq!(result["status"].as_str(), Some("completed"));
        assert_eq!(result["turns"].as_u64(), Some(1));
        assert_eq!(result["tool_calls"].as_u64(), Some(0));
        assert!(result["duration_ms"].as_i64().unwrap_or(-1) >= 0);
        assert!(
            result["output"]
                .as_str()
                .unwrap_or_default()
                .contains(tokens[index]),
            "missing {} in batch result: {result}",
            tokens[index]
        );
        assert!(!result["cwd"].as_str().unwrap_or_default().is_empty());
    }

    pool.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn test_export_control_plane_and_scoped_session_endpoint() {
    let (base_url, _ws_url, pool, tmpdir) = spawn_test_server(4, 128).await;
    let client = reqwest::Client::new();
    let cwd = test_workspace(&tmpdir);
    let exports_path = tmpdir.path().join("exports.json");

    let run = tool_result_json(
        &mcp_tool(
            &client,
            &base_url,
            "dsh_run",
            json!({"prompt": "ECHO-EXPORTED", "cwd": cwd.clone()}),
        )
        .await,
    );
    let session_id = run["session_id"]
        .as_str()
        .expect("exported session id")
        .to_string();

    let denied = client
        .post(format!("{base_url}/mcp/dsh/{session_id}"))
        .json(&json!({"jsonrpc": "2.0", "id": 401, "method": "tools/list"}))
        .send()
        .await
        .expect("POST unexported session endpoint");
    assert_eq!(
        denied.status().as_u16(),
        404,
        "unexported session must return 404"
    );
    let denied_body: Value = denied.json().await.expect("decode 404 body");
    assert_eq!(denied_body["error"]["code"].as_i64(), Some(-32004));
    assert_eq!(
        denied_body["error"]["message"].as_str(),
        Some("session is not exported")
    );

    let export = client
        .post(format!("{base_url}/mcp/dsh/api"))
        .json(&json!({"action": "export", "session_id": session_id}))
        .send()
        .await
        .expect("POST export");
    assert_eq!(export.status().as_u16(), 200);
    let export_body: Value = export.json().await.expect("decode export response");
    assert_eq!(export_body["ok"].as_bool(), Some(true));
    assert_eq!(export_body["action"].as_str(), Some("export"));
    assert_eq!(export_body["exported"].as_bool(), Some(true));
    let expected_endpoint = format!("/mcp/dsh/{session_id}");
    assert_eq!(
        export_body["endpoint"].as_str(),
        Some(expected_endpoint.as_str())
    );

    assert!(exports_path.exists(), "exports.json must be persisted");
    let persisted = std::fs::read_to_string(&exports_path).expect("read exports.json");
    assert!(persisted.contains(&session_id));
    let persisted_json: Value =
        serde_json::from_str(&persisted).expect("exports.json must be valid JSON");
    assert!(persisted_json["exports"]
        .as_array()
        .map(|items| items
            .iter()
            .any(|item| item["session_id"].as_str() == Some(session_id.as_str())))
        .unwrap_or(false));

    let listing = client
        .get(format!("{base_url}/mcp/dsh/api"))
        .send()
        .await
        .expect("GET export api");
    assert_eq!(listing.status().as_u16(), 200);
    let listing_body: Value = listing.json().await.expect("decode export listing");
    assert!(listing_body["exports"]
        .as_array()
        .map(|items| items
            .iter()
            .any(|item| item["endpoint"].as_str() == Some(expected_endpoint.as_str())))
        .unwrap_or(false));
    assert!(listing_body["recent_sessions"]
        .as_array()
        .map(|items| !items.is_empty())
        .unwrap_or(false));

    let scoped_tools = scoped_mcp_json(
        &client,
        &base_url,
        &session_id,
        json!({"jsonrpc": "2.0", "id": 402, "method": "tools/list"}),
    )
    .await;
    let scoped_tools = scoped_tools["result"]["tools"]
        .as_array()
        .expect("scoped tools/list result");
    assert_eq!(scoped_tools.len(), 4);
    let names: Vec<&str> = scoped_tools
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    for expected in ["dsh_run", "dsh_history", "dsh_cancel", "dsh_info"] {
        assert!(
            names.contains(&expected),
            "missing scoped tool {expected}: {names:?}"
        );
    }
    for tool in scoped_tools {
        assert!(
            tool["inputSchema"]["properties"]
                .get("session_id")
                .is_none(),
            "scoped tool must not accept session_id: {tool}"
        );
    }

    let info = tool_result_json(
        &scoped_mcp_tool(&client, &base_url, &session_id, "dsh_info", json!({})).await,
    );
    assert_eq!(info["session_id"].as_str(), Some(session_id.as_str()));
    assert_eq!(info["exported"].as_bool(), Some(true));
    assert_eq!(info["status"].as_str(), Some("completed"));
    assert_eq!(info["turns"].as_u64(), Some(1));
    assert_eq!(info["tool_call_count"].as_u64(), Some(0));
    assert!(!info["cwd"].as_str().unwrap_or_default().is_empty());

    let scoped_run = tool_result_json(
        &scoped_mcp_tool(
            &client,
            &base_url,
            &session_id,
            "dsh_run",
            json!({
                "prompt": "ECHO-SCOPED-BOUND",
                "session_id": "attacker-session",
                "cwd": cwd,
            }),
        )
        .await,
    );
    assert_eq!(scoped_run["session_id"].as_str(), Some(session_id.as_str()));
    assert!(scoped_run["output"]
        .as_str()
        .unwrap_or_default()
        .contains("ECHO-SCOPED-BOUND"));
    assert!(
        pool.session_snapshot("attacker-session").is_none(),
        "scoped dsh_run must ignore an overriding session_id"
    );
    assert!(!pool.exports().is_exported("attacker-session"));

    let history = tool_result_json(
        &scoped_mcp_tool(
            &client,
            &base_url,
            &session_id,
            "dsh_history",
            json!({"limit": 200, "session_id": "attacker-session"}),
        )
        .await,
    );
    assert_eq!(history["session_id"].as_str(), Some(session_id.as_str()));
    let events = history["events"].as_array().expect("scoped history events");
    assert!(message_deltas(events).contains("ECHO-SCOPED-BOUND"));

    let cancel_spawn = tool_result_json(
        &mcp_tool(
            &client,
            &base_url,
            "dsh_spawn_batch",
            json!({
                "tasks": [{
                    "prompt": "SLEEP:5000 CANCEL-SCOPED",
                    "cwd": test_workspace(&tmpdir),
                }],
            }),
        )
        .await,
    );
    let cancel_session_id = cancel_spawn["session_ids"]
        .as_array()
        .and_then(|items| items.first())
        .and_then(Value::as_str)
        .expect("scoped cancel session id")
        .to_string();
    let cancel_export = client
        .post(format!("{base_url}/mcp/dsh/api"))
        .json(&json!({"action": "export", "session_id": cancel_session_id}))
        .send()
        .await
        .expect("POST export for cancel session");
    assert_eq!(cancel_export.status().as_u16(), 200);
    let cancel_result = tool_result_json(
        &scoped_mcp_tool(
            &client,
            &base_url,
            &cancel_session_id,
            "dsh_cancel",
            json!({"reason": "scoped-cancel"}),
        )
        .await,
    );
    assert!(
        matches!(
            cancel_result["status"].as_str(),
            Some("cancelling" | "cancelled")
        ),
        "unexpected scoped dsh_cancel status: {cancel_result}"
    );
    wait_for_snapshot(&client, &base_url, Duration::from_secs(10), |snapshot| {
        is_terminal_status(session_status(snapshot, &cancel_session_id).as_deref())
    })
    .await;

    let invalid_action = client
        .post(format!("{base_url}/mcp/dsh/api"))
        .json(&json!({"action": "drop", "session_id": session_id}))
        .send()
        .await
        .expect("POST invalid export action");
    assert_eq!(invalid_action.status().as_u16(), 400);

    let empty_session = client
        .post(format!("{base_url}/mcp/dsh/api"))
        .json(&json!({"action": "export", "session_id": "   "}))
        .send()
        .await
        .expect("POST empty export session id");
    assert_eq!(empty_session.status().as_u16(), 400);

    let traversal_session = client
        .post(format!("{base_url}/mcp/dsh/api"))
        .json(&json!({"action": "export", "session_id": "../escape"}))
        .send()
        .await
        .expect("POST path traversal export session id");
    assert_eq!(traversal_session.status().as_u16(), 400);

    let revoke = client
        .post(format!("{base_url}/mcp/dsh/api"))
        .json(&json!({"action": "revoke", "session_id": session_id}))
        .send()
        .await
        .expect("POST revoke");
    assert_eq!(revoke.status().as_u16(), 200);
    let revoke_body: Value = revoke.json().await.expect("decode revoke response");
    assert_eq!(revoke_body["ok"].as_bool(), Some(true));
    assert_eq!(revoke_body["action"].as_str(), Some("revoke"));
    assert_eq!(revoke_body["exported"].as_bool(), Some(false));

    let denied_after = client
        .post(format!("{base_url}/mcp/dsh/{session_id}"))
        .json(&json!({"jsonrpc": "2.0", "id": 403, "method": "tools/list"}))
        .send()
        .await
        .expect("POST revoked session endpoint");
    assert_eq!(
        denied_after.status().as_u16(),
        404,
        "revoked session must return 404"
    );

    let persisted_after: Value =
        serde_json::from_str(&std::fs::read_to_string(&exports_path).expect("read exports.json"))
            .expect("exports.json must stay valid JSON");
    assert!(persisted_after["exports"]
        .as_array()
        .map(|items| items
            .iter()
            .all(|item| item["session_id"].as_str() != Some(session_id.as_str())))
        .unwrap_or(false));

    let delete_response = client
        .delete(format!("{base_url}/mcp/dsh/{session_id}"))
        .send()
        .await
        .expect("DELETE scoped session endpoint");
    assert_eq!(delete_response.status().as_u16(), 204);

    pool.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_mcp_token_auth_and_secret_redaction() {
    let token = "nexus-secret-token";
    let (base_url, _ws_url, pool, _tmpdir) =
        spawn_test_server_with(2, 16, Some(token.to_string())).await;
    let client = reqwest::Client::new();
    let tools_request = json!({"jsonrpc": "2.0", "id": 501, "method": "tools/list"});

    let unauth = client
        .post(format!("{base_url}/mcp/dsh"))
        .json(&tools_request)
        .send()
        .await
        .expect("POST unauthenticated MCP request");
    assert_eq!(unauth.status().as_u16(), 401);
    let unauth_body: Value = unauth.json().await.expect("decode 401 body");
    assert_eq!(unauth_body["error"]["code"].as_i64(), Some(-32001));
    assert_eq!(
        unauth_body["error"]["message"].as_str(),
        Some("Unauthorized")
    );
    assert_eq!(unauth_body["id"], Value::Null);

    let wrong = client
        .post(format!("{base_url}/mcp/dsh"))
        .header(header::AUTHORIZATION, "Bearer wrong-token")
        .json(&tools_request)
        .send()
        .await
        .expect("POST wrong-token MCP request");
    assert_eq!(wrong.status().as_u16(), 401);

    let bearer = client
        .post(format!("{base_url}/mcp/dsh"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .json(&tools_request)
        .send()
        .await
        .expect("POST bearer MCP request");
    assert_eq!(bearer.status().as_u16(), 200);
    let bearer_body: Value = bearer.json().await.expect("decode bearer response");
    assert_eq!(
        bearer_body["result"]["tools"].as_array().map(Vec::len),
        Some(10)
    );

    let lowercase = client
        .post(format!("{base_url}/mcp/dsh"))
        .header(header::AUTHORIZATION, format!("bearer {token}"))
        .json(&tools_request)
        .send()
        .await
        .expect("POST lowercase bearer MCP request");
    assert_eq!(lowercase.status().as_u16(), 200);

    let query = client
        .post(format!("{base_url}/mcp/dsh?token={token}"))
        .json(&tools_request)
        .send()
        .await
        .expect("POST query-token MCP request");
    assert_eq!(query.status().as_u16(), 200);

    let bad_query = client
        .post(format!("{base_url}/mcp/dsh?token=wrong"))
        .json(&tools_request)
        .send()
        .await
        .expect("POST wrong query-token MCP request");
    assert_eq!(bad_query.status().as_u16(), 401);

    let api_unauth = client
        .get(format!("{base_url}/mcp/dsh/api"))
        .send()
        .await
        .expect("GET unauthenticated export api");
    assert_eq!(api_unauth.status().as_u16(), 401);
    let api_auth = client
        .get(format!("{base_url}/mcp/dsh/api"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .send()
        .await
        .expect("GET authenticated export api");
    assert_eq!(api_auth.status().as_u16(), 200);

    let status_response = client
        .post(format!("{base_url}/mcp/dsh"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 502,
            "method": "tools/call",
            "params": {"name": "dsh_status", "arguments": {}},
        }))
        .send()
        .await
        .expect("POST dsh_status with token");
    assert_eq!(status_response.status().as_u16(), 200);
    let status_body: Value = status_response.json().await.expect("decode dsh_status");
    let status = tool_result_json(&status_body["result"]);
    assert_eq!(status["auth"].as_str(), Some("token"));
    assert!(!status.to_string().contains(token));

    let unauth_snapshot = client
        .get(format!("{base_url}/api/snapshot"))
        .send()
        .await
        .expect("GET snapshot without token");
    assert_eq!(unauth_snapshot.status().as_u16(), 401);
    let unauth_snapshot_auth = unauth_snapshot
        .headers()
        .get(header::WWW_AUTHENTICATE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(
        unauth_snapshot_auth.starts_with("Bearer"),
        "missing Bearer WWW-Authenticate on snapshot 401: {unauth_snapshot_auth}"
    );

    let unauth_patch = client
        .patch(format!("{base_url}/api/config"))
        .json(&json!({"max_concurrency": 2}))
        .send()
        .await
        .expect("PATCH config without token");
    assert_eq!(unauth_patch.status().as_u16(), 401);
    let unauth_patch_auth = unauth_patch
        .headers()
        .get(header::WWW_AUTHENTICATE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(
        unauth_patch_auth.starts_with("Bearer"),
        "missing Bearer WWW-Authenticate on config 401: {unauth_patch_auth}"
    );

    let snapshot = client
        .get(format!("{base_url}/api/snapshot"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .send()
        .await
        .expect("GET snapshot");
    assert_eq!(snapshot.status().as_u16(), 200);
    let snapshot_text = snapshot.text().await.expect("read snapshot body");
    assert!(
        !snapshot_text.contains(token),
        "snapshot leaked the auth token"
    );
    let snapshot_json: Value = serde_json::from_str(&snapshot_text).expect("decode snapshot");
    assert!(snapshot_json["config"].get("auth_token").is_none());

    let config_patch = client
        .patch(format!("{base_url}/api/config"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .json(&json!({"max_concurrency": 2}))
        .send()
        .await
        .expect("PATCH config");
    assert_eq!(config_patch.status().as_u16(), 200);
    let config_text = config_patch.text().await.expect("read config patch body");
    assert!(
        !config_text.contains(token),
        "config patch leaked the token"
    );

    pool.shutdown_all().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn test_mcp_protocol_negotiation_and_standard_methods() {
    let (base_url, _ws_url, pool, _tmpdir) = spawn_test_server(2, 16).await;
    let client = reqwest::Client::new();

    let cases = [
        ("2025-11-25", "2025-11-25"),
        ("2025-06-18", "2025-06-18"),
        ("2025-03-26", "2025-03-26"),
        ("2024-11-05", "2024-11-05"),
        ("1999-01-01", DEFAULT_PROTOCOL_VERSION),
    ];
    for (requested, expected) in cases {
        let body = post_mcp(
            &client,
            &base_url,
            json!({
                "jsonrpc": "2.0",
                "id": 601,
                "method": "initialize",
                "params": {
                    "protocolVersion": requested,
                    "capabilities": {},
                    "clientInfo": {"name": "integration", "version": "1"},
                },
            }),
        )
        .await;
        assert_eq!(
            body["result"]["protocolVersion"].as_str(),
            Some(expected),
            "protocol negotiation mismatch for {requested}"
        );
    }

    let default_init = post_mcp(
        &client,
        &base_url,
        json!({"jsonrpc": "2.0", "id": 602, "method": "initialize"}),
    )
    .await;
    assert_eq!(
        default_init["result"]["protocolVersion"].as_str(),
        Some(DEFAULT_PROTOCOL_VERSION)
    );

    let ping = post_mcp(
        &client,
        &base_url,
        json!({"jsonrpc": "2.0", "id": 603, "method": "ping"}),
    )
    .await;
    assert_eq!(ping["result"], json!({}));

    let resources = post_mcp(
        &client,
        &base_url,
        json!({"jsonrpc": "2.0", "id": 604, "method": "resources/list"}),
    )
    .await;
    assert!(resources["result"]["resources"]
        .as_array()
        .map(|items| items.is_empty())
        .unwrap_or(false));

    let templates = post_mcp(
        &client,
        &base_url,
        json!({"jsonrpc": "2.0", "id": 605, "method": "resources/templates/list"}),
    )
    .await;
    assert!(templates["result"]["resourceTemplates"]
        .as_array()
        .map(|items| items.is_empty())
        .unwrap_or(false));

    let prompts = post_mcp(
        &client,
        &base_url,
        json!({"jsonrpc": "2.0", "id": 606, "method": "prompts/list"}),
    )
    .await;
    assert!(prompts["result"]["prompts"]
        .as_array()
        .map(|items| items.is_empty())
        .unwrap_or(false));

    let notification = client
        .post(format!("{base_url}/mcp/dsh"))
        .json(&json!({"jsonrpc": "2.0", "method": "notifications/initialized"}))
        .send()
        .await
        .expect("POST initialized notification");
    assert_eq!(notification.status().as_u16(), 202);
    assert!(notification.text().await.unwrap_or_default().is_empty());

    let tools = post_mcp(
        &client,
        &base_url,
        json!({"jsonrpc": "2.0", "id": 607, "method": "tools/list"}),
    )
    .await;
    assert_eq!(tools["result"]["tools"].as_array().map(Vec::len), Some(10));

    let status = tool_result_json(&mcp_tool(&client, &base_url, "dsh_status", json!({})).await);
    assert_eq!(status["auth"].as_str(), Some("loopback-only"));

    pool.shutdown_all().await;
}

#[tokio::test]
async fn failed_runs_expose_sanitized_diagnostics_across_mcp_and_rest() {
    let (base_url, _ws_url, pool, tmpdir) = spawn_test_server(2, 64).await;
    let client = reqwest::Client::new();
    let cwd = test_workspace(&tmpdir);
    let result = mcp_tool(
        &client,
        &base_url,
        "dsh_run",
        json!({
            "prompt": "FAIL:api_key=supersecret Bearer abc123 https://user:pass@example.test/x",
            "cwd": cwd,
            "timeout_ms": 10_000,
        }),
    )
    .await;
    assert_eq!(result["isError"].as_bool(), Some(true));
    let run: Value = serde_json::from_str(
        result["content"]
            .as_array()
            .and_then(|items| items.first())
            .and_then(|item| item.get("text").and_then(Value::as_str))
            .expect("failed run result text"),
    )
    .expect("decode failed run result");
    assert_eq!(run["status"].as_str(), Some("error"));
    assert_eq!(run["error_code"].as_str(), Some("worker_exited"));
    let stderr_tail = run["stderr_tail"].as_str().expect("run result stderr_tail");
    assert!(stderr_tail.contains("[redacted]"));
    assert!(!stderr_tail.contains("supersecret"));
    assert!(!stderr_tail.contains("abc123"));
    assert!(!stderr_tail.contains("user:pass"));
    let session_id = run["session_id"]
        .as_str()
        .expect("failed run session_id")
        .to_string();

    let response = client
        .get(format!("{base_url}/api/sessions?status=error"))
        .send()
        .await
        .expect("GET failed sessions");
    assert_eq!(response.status().as_u16(), 200);
    let body: Value = response.json().await.expect("decode failed sessions");
    let sessions = body["items"].as_array().expect("session items");
    let session = sessions
        .iter()
        .find(|item| item["session_id"].as_str() == Some(session_id.as_str()))
        .expect("failed session in REST response");
    assert_eq!(session["error_code"].as_str(), Some("worker_exited"));
    assert!(session["error_message"]
        .as_str()
        .is_some_and(|message| !message.trim().is_empty()));
    assert!(session["stderr_tail"]
        .as_str()
        .is_some_and(|tail| tail.contains("[redacted]")));

    let snapshot = get_snapshot(&client, &base_url).await;
    let snapshot_session = ["sessions_active", "sessions_queued", "sessions_recent"]
        .iter()
        .filter_map(|key| snapshot[*key].as_array())
        .flatten()
        .find(|item| item["session_id"].as_str() == Some(session_id.as_str()))
        .expect("failed session in snapshot");
    assert_eq!(
        snapshot_session["error_code"].as_str(),
        Some("worker_exited")
    );
    assert!(snapshot_session["stderr_tail"]
        .as_str()
        .is_some_and(|tail| tail.contains("[redacted]")));

    pool.shutdown_all().await;
}
